import { randomUUID } from 'node:crypto';
import { calendarDay, dealSchema } from '@deals/core';
import {
  approveProposal,
  createDb,
  deals,
  dealVotes,
  eq,
  events,
  fileProposal,
  inArray,
  listDeals,
  pageSnapshots,
  products,
  proposals,
  rawSignals,
  signalResults,
  sql,
  syncState,
  updateObservations,
} from '@deals/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeStale, staleReason } from '../close-stale.ts';
import { readBlocks } from '../evidence-blocks.ts';
import { extractCandidate, offerKeyFor } from '../extract.ts';
import samples from '../fixtures/deals-36.json' with { type: 'json' };
import { parseSignalRow } from '../import-signals.ts';
import { type Llm, LlmQuotaError } from '../llm.ts';
import { pruneSnapshots } from '../prune.ts';
import { recheck } from '../recheck.ts';
import { refreshBundles } from '../refresh-bundles.ts';
import { reviewPending } from '../review-pending.ts';
import { reviewProposal } from '../review-proposal.ts';
import type { Ctx } from '../runtime.ts';
import { loadConfig } from '../runtime.ts';
import { tierQuote } from '../storefront.ts';
import { triageEval } from '../triage-eval.ts';
import { type Catalog, entryKey, loadCatalog, UPSTREAM_REPO } from '../upstream.ts';
import { sha256 } from '../util.ts';
import { syncSource } from './sync.ts';
import type { SourceConfig } from './types.ts';

const databaseUrl = process.env.REVIEW_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)('source pipeline with PostgreSQL', () => {
  const prefix = `offer-test-${randomUUID()}`;
  const host = `${prefix}.example`;
  const benefit = '新客户可获 300 美元赠金';
  const github = {
    id: `${prefix}-github`,
    type: 'github',
    enabled: true,
    target: 'owner/list',
    quota: 15,
  } as const;
  const rss = {
    id: `${prefix}-rss`,
    type: 'rss',
    enabled: true,
    target: `https://${host}/feed`,
    quota: 15,
  } as const;
  let db: ReturnType<typeof createDb>;
  let ctx: Ctx;
  const llm: Llm = {
    async json(request) {
      if (request.system.startsWith('Classify')) {
        const rows = JSON.parse(request.user) as Array<{ id: number; candidateUrls: string[] }>;
        return request.parse({
          results: rows.map((r) => ({
            id: r.id,
            isDeal: true,
            productName: prefix,
            offerType: 'free_credit',
            merchantUrl: r.candidateUrls[0],
          })),
        });
      }
      const discount = request.user.includes('/subscription');
      return request.parse({
        product: { category: 'developer', summary: '软件' },
        deal: {
          plan: discount ? '专业年付' : '开发者额度',
          billing: 'other',
          terms: '请见商家页',
          offerType: discount ? 'discount' : 'free_credit',
          discountPercent: discount ? 30 : null,
          benefitSummary: discount ? null : benefit,
        },
        evidence: [
          discount
            ? { field: 'discountPercent', quote: '30% off' }
            : { field: 'benefitSummary', quote: benefit },
        ],
        confidence: 0.97,
      });
    },
  };
  beforeAll(async () => {
    db = createDb(databaseUrl);
    await db.insert(events).values({
      slug: prefix,
      name: { zh: '测试', en: 'test' },
      tagline: { zh: '测试', en: 'test' },
      kind: 'evergreen',
    });
    const feed =
      '<rss><channel>' +
      ['announcement', 'subscription']
        .map(
          (k) =>
            `<item><guid>${k}</guid><link>https://${host}/${k}</link><title>${prefix} ${k}</title><description>${k}</description></item>`,
        )
        .join('') +
      '</channel></rss>';
    ctx = {
      job: 'test',
      db,
      dryRun: false,
      config: loadConfig({}),
      signal: new AbortController().signal,
      stats: {},
      log: () => {},
      extractLlm: llm,
      translateLlm: {
        json: async () => {
          throw new Error('offline');
        },
      },
      reviewLlm: {
        json: async (request) =>
          request.parse({
            verdict: 'approve',
            score: 95,
            dims: { accuracy: 95, billingAndTerms: 95, relevance: 95, copyQuality: 95 },
            issues: [],
            summary: 'approved',
          }),
      },
      fetcher: {
        raw: async (url) => ({
          url,
          status: 200,
          truncated: false,
          contentType: 'text/plain',
          body: new TextEncoder().encode(
            url.includes('api.github.com')
              ? 'a'.repeat(40)
              : url.includes('raw.githubusercontent')
                ? `- [${prefix}](https://${host}/claim) - development credits`
                : feed,
          ),
        }),
        page: async (url) => ({
          url,
          status: 200,
          title: 'Merchant',
          text: `${benefit}\n30% off`,
          error: null,
          hash: prefix,
          icons: [],
        }),
      },
    };
  });
  afterAll(async () => {
    const ids = [github.id, rss.id];
    try {
      await db.delete(proposals).where(sql`payload->'product'->>'slug' = ${prefix}`);
      await db.delete(products).where(eq(products.slug, prefix));
      await db.delete(pageSnapshots).where(sql`url like ${`https://${host}/%`}`);
      await db.delete(rawSignals).where(inArray(rawSignals.sourceId, ids));
      await db.delete(syncState).where(
        inArray(
          syncState.key,
          ids.map((id) => `source:${id}`),
        ),
      );
      await db.delete(events).where(eq(events.slug, prefix));
    } finally {
      await db.$client.end();
    }
  });
  async function run(source: SourceConfig, dryRun = false) {
    const catalog = await loadCatalog(ctx);
    catalog.events = catalog.events.filter((e) => e.slug === prefix);
    await syncSource({ ...ctx, dryRun }, source, catalog);
  }
  const filed = () =>
    db.select().from(proposals).where(sql`payload->'product'->>'slug' = ${prefix}`);

  it('replays the six #36 pairs in both orders with a perfect reviewer', async () => {
    const rollback = new Error('rollback six cases');
    const source = {
      id: 'agent-collected',
      type: 'user_tip',
      enabled: true,
      target: '',
      quota: 1,
    } as const;
    vi.setSystemTime(new Date(samples.asOf));
    try {
      await expect(
        db.transaction(async (tx) => {
          await tx.execute(sql`lock table raw_signals in share row exclusive mode`);
          await tx.delete(rawSignals).where(eq(rawSignals.sourceId, source.id));
          const isolated = Object.assign(tx, { $client: db.$client });
          const catalog = await loadCatalog({ ...ctx, db: isolated });
          catalog.events = catalog.events.filter((e) => e.slug === prefix);
          catalog.products = [];
          for (const sample of samples.cases) {
            const { product, campaign, expected, name, claims, plan } = sample;
            for (const reversed of [false, true]) {
              const urls = [product.url, campaign.url];
              const [row] = await tx
                .insert(rawSignals)
                .values(
                  parseSignalRow(
                    JSON.stringify({
                      source: 'fixture',
                      sourceUrl: `https://discovery.example/${encodeURIComponent(name)}`,
                      title: name,
                      quote: sample.role,
                      merchantUrls: reversed ? urls.reverse() : urls,
                      campaignUrl: expected.sameOrigin ? campaign.url : undefined,
                    }),
                  ),
                )
                .returning();
              if (!row) throw new Error('missing sample');
              const captured: string[] = [];
              const audited: string[] = [];
              await syncSource(
                {
                  ...ctx,
                  db: isolated,
                  stats: {},
                  config: loadConfig({
                    AGENT_AUTONOMOUS_REVIEW: 'true',
                    AUTO_APPROVE_CREATE: 'true',
                    AUTO_REJECT_ENABLED: 'true',
                  }),
                  fetcher: {
                    ...ctx.fetcher,
                    page: async (url) => {
                      captured.push(url);
                      const doc = url === product.url ? product : campaign;
                      return {
                        ...(await ctx.fetcher.page(url)),
                        text: doc.text,
                        hash: sha256(doc.text),
                      };
                    },
                  },
                  extractLlm: {
                    json: async (r) =>
                      r.parse(
                        r.system.startsWith('Classify')
                          ? {
                              results: [
                                {
                                  id: 0,
                                  isDeal: true,
                                  productName: name,
                                  offerType: 'discount',
                                  merchantUrl:
                                    reversed && expected.sameOrigin ? campaign.url : product.url,
                                },
                              ],
                            }
                          : {
                              product: { category: 'developer', summary: '软件' },
                              deal: {
                                plan,
                                merchantPlan: plan,
                                terms: '见活动原文',
                                billing: 'other',
                                currency: sample.currency,
                                ...Object.fromEntries(
                                  Object.entries(claims).map(([k, v]) => [
                                    k,
                                    typeof v === 'object' ? v.zh : v,
                                  ]),
                                ),
                              },
                              evidence: Object.entries(sample.quotes).map(([field, quote]) => ({
                                field,
                                quote,
                              })),
                              confidence: 1,
                            },
                      ),
                  },
                  reviewLlm: {
                    json: async (r) => {
                      audited.push(r.user);
                      return r.parse({
                        verdict: 'approve',
                        score: 100,
                        dims: {
                          accuracy: 100,
                          billingAndTerms: 100,
                          relevance: 100,
                          copyQuality: 100,
                        },
                        checks: { sku: 'match', terms: 'match', identity: 'match' },
                        issues: [],
                        summary: 'fixture',
                      });
                    },
                  },
                },
                source,
                catalog,
              );
              const [receipt] = await tx
                .select()
                .from(signalResults)
                .where(eq(signalResults.signalId, row.id));
              expect(receipt?.outcome, name).toBe('needs_evidence');
              expect(receipt?.details.route).toBe(
                expected.sameOrigin ? 'compared' : 'different-origin',
              );
              if (expected.sameOrigin) {
                expect(receipt?.reason).toBe('agent-related-hold');
                const ref = receipt?.details.agentHold?.auditInputs.related;
                expect(ref).toMatchObject({
                  url: campaign.url,
                  hash: sha256(campaign.text),
                  snapshotId: receipt?.relatedSnapshotId,
                });
                expect([...(receipt?.details.gaps ?? [])].sort()).toEqual(
                  [...expected.gaps].sort(),
                );
                expect([...(ref?.located ?? [])].sort()).toEqual([...expected.located].sort());
                expect([...(ref?.supported ?? [])].sort()).toEqual([...expected.supported].sort());
                expect(audited).toHaveLength(1);
                expect(JSON.parse(audited[0] ?? '{}')).toMatchObject({
                  PAGE: product,
                  RELATED: campaign,
                });
              } else {
                // Without the campaign the course has no provable discount or sale price.
                const invalid = name === 'Tech Contracts Academy';
                expect(receipt?.reason).toBe(invalid ? 'unverifiable' : 'agent-cross-origin');
                expect(audited).toHaveLength(invalid ? 0 : 1);
                expect(audited.join('')).not.toContain(campaign.url);
              }
              expect(captured).toEqual(
                expected.sameOrigin ? [product.url, campaign.url] : [product.url],
              );
              expect(receipt?.details.selectedIndex).toBe(reversed ? 1 : 0);
              expect(receipt?.proposalId).toBeNull();
              expect(receipt?.snapshotId).toBeTypeOf('number');
              expect(!!receipt?.relatedSnapshotId).toBe(expected.sameOrigin);
            }
          }
          throw rollback;
        }),
      ).rejects.toThrow(rollback);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['publish', 'proposal', 'proposals', 'approved'],
    ['reject', 'proposal', 'proposals', 'rejected'],
    ['shadow', 'proposal', 'proposals', 'pending'],
    ['legacy', 'proposal', 'proposals', 'pending'],
    ['unknown', 'needs_evidence', 'agent-scope-unconfirmed', null],
    ['missing-checks', 'needs_evidence', 'agent-scope-unconfirmed', null],
    ['review', 'needs_evidence', 'agent-audit-hold', null],
    ['other-tier', 'needs_evidence', 'agent-evidence-incomplete', null],
    ['monthly-as-once', 'needs_evidence', 'agent-evidence-incomplete', null],
    ['monthly-quoted', 'needs_evidence', 'agent-evidence-incomplete', null],
    ['monthly-separate', 'needs_evidence', 'agent-evidence-incomplete', null],
    ['untrusted', 'needs_evidence', 'agent-evidence-incomplete', null],
    ['related', 'needs_evidence', 'agent-related-hold', null],
    ['related-retry', 'needs_evidence', 'agent-related-hold', null],
    ['cross', 'needs_evidence', 'agent-cross-origin', null],
    ['outage', 'failed', 'agent-audit-unavailable', null],
    ['quota', 'retry', 'llm-quota-exhausted', null],
  ] as const)('agent review with no live services: %s', async (mode, outcome, reason, status) => {
    const rollback = new Error('rollback autonomous agent');
    await expect(
      db.transaction(async (tx) => {
        const source = {
          id: 'agent-collected',
          type: 'user_tip',
          enabled: true,
          target: '',
          quota: 1,
        } as const;
        await tx.execute(sql`lock table raw_signals in share row exclusive mode`);
        await tx.delete(rawSignals).where(eq(rawSignals.sourceId, source.id));
        const site = `https://${host}`;
        const selected = `${site}/plans`;
        const other = mode === 'cross' ? 'https://unrelated.example/sale' : `${site}/sale`;
        const pair = mode === 'cross' || mode === 'related' || mode === 'related-retry';
        const [product] = await tx
          .insert(products)
          .values({
            slug: prefix,
            name: prefix,
            website: mode === 'untrusted' ? 'https://unrelated.example' : site,
            category: 'developer',
            summary: { zh: '工具', en: 'Tool' },
          })
          .returning();
        const [row] = await tx
          .insert(rawSignals)
          .values(
            parseSignalRow(
              JSON.stringify({
                source: 'test',
                sourceUrl: 'https://discovery.example/news',
                title: prefix,
                quote: 'Pro 25% off',
                merchantUrls: pair ? [selected, other] : [selected],
              }),
            ),
          )
          .returning();
        if (!product || !row) throw new Error('missing agent fixtures');
        const calls: string[] = [];
        const prompts: string[] = [];
        const monthly = mode.startsWith('monthly-');
        const split = mode === 'monthly-separate';
        const priceLine = monthly && !split ? 'now USD 75/month' : 'now USD 75';
        const html = `<article><h2>Pro</h2><p>Pro 25% off</p>${monthly ? '<p>Pay once</p>' : ''}${mode === 'other-tier' ? '</article><article><h2>Team</h2>' : ''}<p>${priceLine}</p>${split ? '<p>per month</p>' : ''}</article>`;
        const c: Ctx = {
          ...ctx,
          db: Object.assign(tx, { $client: db.$client }),
          stats: {},
          config: loadConfig({
            AGENT_AUTONOMOUS_REVIEW: String(mode !== 'legacy'),
            AUTO_APPROVE_CREATE: String(mode !== 'shadow'),
            AUTO_REJECT_ENABLED: 'true',
          }),
          fetcher: {
            ...ctx.fetcher,
            page: async (url) => {
              calls.push(url);
              if (mode === 'related-retry' && url === other && calls.length === 2) {
                return {
                  ...(await ctx.fetcher.page(url)),
                  status: 503,
                  error: 'http-503',
                  text: '',
                  hash: null,
                };
              }
              return {
                ...(await ctx.fetcher.page(url)),
                text:
                  url === selected
                    ? [
                        prefix,
                        'Pro',
                        'Pro 25% off',
                        ...(monthly ? ['Pay once'] : []),
                        ...(mode === 'other-tier' ? ['Team'] : []),
                        priceLine,
                        ...(split ? ['per month'] : []),
                      ].join('\n')
                    : 'Pro 25% off',
                structure: readBlocks(url === selected ? html : '<p>Pro 25% off</p>'),
              };
            },
          },
          extractLlm: {
            json: async (r) =>
              r.system.startsWith('Classify')
                ? llm.json(r)
                : r.parse({
                    product: { category: 'developer', summary: '工具' },
                    deal: {
                      plan: 'Pro',
                      merchantPlan: 'Pro',
                      terms: 'Pro 享受 25% 折扣',
                      billing: monthly ? 'one_time' : 'other',
                      oneTime: monthly,
                      priceAmount: 75,
                      currency: 'USD',
                      discountPercent: 25,
                    },
                    evidence: [
                      { field: 'discountPercent', quote: 'Pro 25% off' },
                      { field: 'terms', quote: 'Pro 25% off' },
                      ...(monthly
                        ? [
                            { field: 'billing', quote: 'Pay once' },
                            { field: 'oneTime', quote: 'Pay once' },
                          ]
                        : []),
                      ...(pair || mode === 'other-tier' || mode === 'monthly-quoted' || split
                        ? [{ field: 'priceAmount', quote: priceLine }]
                        : []),
                    ],
                    confidence: 0.99,
                  }),
          },
          reviewLlm: {
            json: async (r) => {
              prompts.push(r.system);
              if (mode === 'outage') throw new Error('offline');
              if (mode === 'quota') throw new LlmQuotaError();
              return r.parse({
                verdict: mode === 'reject' ? 'reject' : mode === 'review' ? 'review' : 'approve',
                score: mode === 'reject' ? 20 : 100,
                dims: { accuracy: 100, billingAndTerms: 100, relevance: 100, copyQuality: 100 },
                issues: [],
                summary: 'fixture',
                checks:
                  mode === 'missing-checks'
                    ? undefined
                    : {
                        sku: 'match',
                        terms: mode === 'unknown' ? 'unknown' : 'match',
                        identity: 'match',
                      },
              });
            },
          },
        };
        const catalog = await loadCatalog(c);
        catalog.events = catalog.events.filter((e) => e.slug === prefix);
        const sync = () => syncSource(c, source, catalog);
        if (mode === 'quota') await expect(sync()).rejects.toBeInstanceOf(LlmQuotaError);
        else {
          await sync();
          if (mode === 'outage') {
            await sync();
            await sync();
          }
          // Closed or exhausted rows must not call either service again.
          await sync();
        }
        const receipts = await tx
          .select()
          .from(signalResults)
          .where(eq(signalResults.signalId, row.id))
          .orderBy(signalResults.id);
        expect(receipts.map((r) => r.outcome)).toEqual(
          mode === 'outage'
            ? ['retry', 'retry', 'failed']
            : mode === 'related-retry'
              ? ['retry', outcome]
              : [outcome],
        );
        const last = receipts.at(-1);
        expect(last?.reason).toBe(reason);
        expect(prompts).toHaveLength(mode === 'outage' ? 3 : 1);
        expect(prompts[0]?.includes('"checks"')).toBe(mode !== 'legacy');
        expect(calls).toEqual(
          mode === 'related-retry'
            ? [selected, other, selected, other]
            : mode === 'related'
              ? [selected, other]
              : Array(prompts.length).fill(selected),
        );
        const saved = await tx
          .select()
          .from(proposals)
          .where(sql`payload->'product'->>'slug' = ${prefix}`);
        expect(saved.map((p) => p.status)).toEqual(status ? [status] : []);
        const published = await tx.select().from(deals).where(eq(deals.productId, product.id));
        expect(published).toHaveLength(mode === 'publish' ? 1 : 0);
        if (status) expect(last?.proposalId).toBe(saved[0]?.id);
        else {
          expect(last?.proposalId).toBeNull();
          if (mode !== 'quota')
            expect(last?.details.agentHold).toMatchObject({
              reason,
              auditInputs: { autonomous: true },
              decision: { action: 'manual_review' },
              payload: { deal: { priceAmount: 75 } },
            });
        }
        if (mode === 'related') {
          expect(last?.details.agentHold?.auditInputs.related?.snapshotId).toBe(
            last?.relatedSnapshotId,
          );
          expect(last?.relatedSnapshotId).toBeTypeOf('number');
        }
        if (mode === 'publish' || mode === 'shadow') {
          expect(last?.details.recoveredFields).toEqual(['priceAmount']);
          expect(saved[0]?.evidence).toContainEqual({
            field: 'priceAmount',
            quote: 'now USD 75',
            url: selected,
          });
          expect(saved[0]?.shadowDecision).toMatchObject({
            action: 'auto_approve',
            verified: true,
            checks: { terms: 'match' },
          });
          if (mode === 'publish') expect(published[0]?.verified).toBe(true);
        }
        const [signal] = await tx.select().from(rawSignals).where(eq(rawSignals.id, row.id));
        expect(signal?.attempts).toBe(mode === 'outage' ? 3 : mode === 'related-retry' ? 1 : 0);
        expect(!!signal?.processedAt).toBe(mode !== 'outage' && mode !== 'quota');
        if (mode === 'related') {
          // New evidence can resolve the exact same offer. An unchanged submission cannot.
          const revised = parseSignalRow(
            JSON.stringify({
              source: 'test',
              sourceUrl: row.signal.sourceUrl,
              title: prefix,
              quote: 'Pro now USD 75, 25% off',
              merchantUrls: [selected],
            }),
          );
          expect(revised.signalKey).toBe(row.signalKey);
          expect(revised.fingerprint).not.toBe(row.fingerprint);
          await tx.insert(rawSignals).values(revised);
          await sync();
          expect(c.stats.autoApproved).toBe(1);
          expect(c.stats.pendingReview).toBeUndefined();
          expect(
            await tx.insert(rawSignals).values(revised).onConflictDoNothing().returning(),
          ).toHaveLength(0);
          expect(await tx.select().from(deals).where(eq(deals.productId, product.id))).toHaveLength(
            1,
          );
        }
        throw rollback;
      }),
    ).rejects.toThrow(rollback);
  });

  it('previews both submitted pages without promoting alternate quotes or changing the queue', async () => {
    const rollback = new Error('rollback route preview');
    const selected = `https://${host}/pricing`;
    const other = `https://${host}/winter`;
    const source = {
      id: 'agent-collected',
      type: 'user_tip',
      enabled: true,
      target: '',
      quota: 4,
    } as const;
    const capture = vi.fn(async (url: string, _opts?: { onlyOrigin?: string }) => {
      const selectedPage = url === selected;
      const text = selectedPage ? 'Pro now $99' : 'Use code WINTER26 for a holiday discount.';
      return {
        ...(await ctx.fetcher.page(url)),
        text,
        structure: readBlocks(
          selectedPage ? '<article><h2>Pro</h2><p>$99</p></article>' : '<p>WINTER26</p>',
        ),
      };
    });
    await expect(
      db.transaction(async (tx) => {
        // Other suites import agent-collected rows concurrently. Isolate this fixed queue until rollback.
        await tx.execute(sql`lock table raw_signals in share row exclusive mode`);
        await tx.delete(rawSignals).where(eq(rawSignals.sourceId, source.id));
        const log = vi.fn();
        const testCtx: Ctx = {
          ...ctx,
          db: Object.assign(tx, { $client: db.$client }),
          dryRun: true,
          stats: {},
          log,
          fetcher: {
            ...ctx.fetcher,
            page: capture,
          },
          extractLlm: {
            json: async (r) =>
              r.parse(
                r.system.startsWith('Classify')
                  ? {
                      results: JSON.parse(r.user).map(({ id }: { id: number }) => ({
                        id,
                        isDeal: true,
                        productName: prefix,
                        offerType: 'discount',
                        merchantUrl: selected,
                      })),
                    }
                  : {
                      product: { summary: '工具', category: 'developer' },
                      deal: {
                        plan: 'Pro',
                        merchantPlan: 'Pro',
                        billing: 'other',
                        terms: '输入 WINTER26',
                        priceAmount: 99,
                        currency: 'USD',
                        code: 'WINTER26',
                      },
                      evidence: [
                        { field: 'priceAmount', quote: '$99' },
                        { field: 'code', quote: 'WINTER26' },
                      ],
                      confidence: 0.99,
                    },
              ),
          },
        };
        const inputs = [
          [selected, other],
          [other, selected],
          [selected, 'https://different.example/sale'],
          [selected],
        ];
        for (const [i, merchantUrls] of inputs.entries()) {
          await tx.insert(rawSignals).values(
            parseSignalRow(
              JSON.stringify({
                source: 'test',
                sourceUrl: `https://discovery.example/${i}`,
                merchantUrls,
                title: prefix,
                quote: 'WINTER26',
              }),
            ),
          );
        }
        const catalog = await loadCatalog(testCtx);
        catalog.events = catalog.events.filter((e) => e.slug === prefix);
        await syncSource(testCtx, source, catalog);
        expect(testCtx.stats).toMatchObject({
          'routePreview:compared': 2,
          'routePreview:different-origin': 1,
          'shadow:manual_review': 4,
        });
        expect(capture.mock.calls.map(([url]) => url)).toEqual([
          selected,
          other,
          selected,
          other,
          selected,
          selected,
        ]);
        for (const [, opts] of capture.mock.calls.slice(0, 4))
          expect(opts).toEqual({ onlyOrigin: `https://${host}` });
        const previews = log.mock.calls
          .map(([line]) => String(line).split('route-preview ')[1])
          .filter(Boolean);
        expect(previews.join()).not.toMatch(/WINTER26|https:|\$99/);
        for (const index of [0, 1])
          expect(JSON.parse(previews[index] ?? '{}')).toMatchObject({
            selectedIndex: index,
            alternateOnly: ['code'],
            documents: [
              {
                role: 'selected',
                fields: [
                  ['priceAmount', 'sku_block'],
                  ['code', 'not_located'],
                ],
              },
              {
                role: 'alternate',
                fields: [
                  ['priceAmount', 'not_located'],
                  ['code', 'page_only'],
                ],
              },
            ],
          });
        const queue = await tx.select().from(rawSignals).where(eq(rawSignals.sourceId, source.id));
        expect(queue.every((row) => !row.processedAt && !row.attempts)).toBe(true);
        expect(
          await tx.select().from(pageSnapshots).where(eq(pageSnapshots.url, selected)),
        ).toHaveLength(0);
        await syncSource({ ...testCtx, dryRun: false, limit: 1 }, source, catalog);
        expect(capture).toHaveBeenCalledTimes(8);
        const [draft] = await tx
          .select()
          .from(proposals)
          .where(eq(proposals.sourceRef, 'https://discovery.example/0'));
        expect(draft?.evidence.find((e) => e.field === 'code')?.url).toBe(other);
        expect(draft?.auditInputs?.related).toMatchObject({
          url: other,
          located: ['code'],
          supported: ['code'],
        });
        expect(draft?.shadowDecision?.action).toBe('manual_review');
        const [receipt] = await tx
          .select()
          .from(signalResults)
          .where(eq(signalResults.proposalId, draft?.id ?? -1));
        expect(receipt).toMatchObject({
          snapshotId: draft?.snapshotId,
          relatedSnapshotId: draft?.auditInputs?.related?.snapshotId,
          outcome: 'proposal',
        });
        const noReview = vi.fn(async () => {
          throw new Error('duplicate review');
        });
        await syncSource(
          { ...testCtx, reviewLlm: { json: noReview }, dryRun: false, limit: 1 },
          source,
          catalog,
        );
        expect(noReview).not.toHaveBeenCalled();
        const linked = await tx
          .select()
          .from(signalResults)
          .where(eq(signalResults.proposalId, draft?.id ?? -1))
          .orderBy(signalResults.id);
        expect(linked[1]).toMatchObject({
          reason: 'proposal-revision-needed',
          outcome: 'needs_evidence',
        });
        expect(linked[1]?.relatedSnapshotId).not.toBe(linked[0]?.relatedSnapshotId);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('rechecks an explicit product campaign once on insufficient evidence, never on a hard exclusion or another SKU', async () => {
    const product = 'Acme Editor';
    const url = `https://${host}/product`;
    const campaign = `https://${host}/sale`;
    const quote = 'Buy Acme Editor for 25% off with WINTER26';
    const catalog = await loadCatalog(ctx);
    const run = async (reason: string, line: string, recover: boolean) => {
      const attempts: string[] = [];
      const log = vi.fn();
      const stats: Record<string, number> = {};
      const result = await extractCandidate(
        {
          ...ctx,
          dryRun: true,
          stats,
          log,
          fetcher: {
            ...ctx.fetcher,
            page: async (link) => ({
              ...(await ctx.fetcher.page(link)),
              text: link === url ? 'Acme Editor Standard edition' : line,
            }),
          },
          extractLlm: {
            json: async (request) => {
              attempts.push(request.reasoningEffort ?? '');
              if (attempts.length === 1 || !recover)
                return request.parse({ skip: { reason }, evidence: [] });
              expect(request.user).toContain(quote);
              return request.parse({
                product: { category: 'developer', summary: '编辑器。' },
                deal: {
                  plan: product,
                  billing: 'other',
                  discountPercent: 25,
                  code: 'WINTER26',
                  terms: '适用于新购。',
                },
                confidence: 0.95,
                evidence: ['discountPercent', 'code'].map((field) => ({ field, quote })),
              });
            },
          },
        },
        {
          entry: {
            name: product,
            description: 'Editor discount',
            key: 'sample',
            section: 'agent:sample',
            line: 0,
            url,
            offer: quote,
            raw: quote,
          },
          trace: {
            signalId: null,
            stage: 'fetch',
            details: {},
            snapshotId: null,
            relatedSnapshotId: null,
            proposalId: null,
          },
          related: { url: campaign, role: 'campaign' },
          trustedHosts: [host],
          catalog,
          sourceUrl: campaign,
        },
      );
      return { attempts, result, stats };
    };
    expect(await run('insufficient-evidence', quote, true)).toMatchObject({
      attempts: ['medium', 'high'],
      result: { status: 'proposal' },
      stats: { 'shadow:manual_review': 1, campaignRecheck: 1 },
    });
    expect(await run('insufficient-evidence', quote, false)).toMatchObject({
      attempts: ['medium', 'high'],
      result: { status: 'skip' },
    });
    for (const reason of ['ended', 'unsafe', 'out-of-scope'])
      expect((await run(reason, quote, true)).attempts).toEqual(['medium']);
    expect((await run('insufficient-evidence', 'Other product 25% off', true)).attempts).toEqual([
      'medium',
    ]);
  });

  it('records recoveries, failed fetch retries, soft holds and explicit exclusions separately', async () => {
    const rollback = new Error('rollback intake');
    await expect(
      db.transaction(async (tx) => {
        const source = {
          id: 'agent-collected',
          type: 'user_tip' as const,
          enabled: true,
          quota: 10,
          target: '',
        };
        await tx.execute(sql`lock table raw_signals in share row exclusive mode`);
        await tx.delete(rawSignals).where(eq(rawSignals.sourceId, source.id));
        const items = ['coupon', 'absent', 'rate', 'unsafe', 'blocked'];
        for (const title of items) {
          await tx.insert(rawSignals).values(
            parseSignalRow(
              JSON.stringify({
                title,
                source: 'fixture',
                sourceUrl: `https://leads.example/${title}`,
                quote: '60% off game assets until January 10',
                merchantUrls: [`https://${host}/${title}`],
              }),
            ),
          );
        }
        const testCtx: Ctx = {
          ...ctx,
          db: Object.assign(tx, { $client: db.$client }),
          stats: {},
          fetcher: {
            ...ctx.fetcher,
            page: async (url) => {
              const page = await ctx.fetcher.page(url);
              if (url.endsWith('rate') || url.endsWith('blocked')) {
                const status = url.endsWith('rate') ? 429 : 403;
                return { ...page, text: '', status, error: `http-${status}`, hash: null };
              }
              return { ...page, text: 'Pro 60% off' };
            },
          },
          triageLlm: {
            json: async (r) => {
              expect(r.reasoningEffort).toBe('low');
              return r.parse({
                results: JSON.parse(r.user).map(
                  ({
                    id,
                    title,
                    candidateUrls,
                  }: {
                    id: number;
                    title: string;
                    candidateUrls: string[];
                  }) => ({
                    id,
                    isDeal: !['coupon', 'unsafe'].includes(title),
                    productName: `${prefix}-${title}`,
                    offerType: 'discount',
                    merchantUrl: candidateUrls[0],
                    reason: title === 'unsafe' ? 'unsafe' : 'no-offer',
                  }),
                ),
              });
            },
          },
          extractLlm: {
            json: async (r) => {
              if (r.system.startsWith('Find verbatim')) {
                expect(r.reasoningEffort).toBe('high');
                return r.parse({ evidence: [{ field: 'discountPercent', quote: 'Pro 60% off' }] });
              }
              expect(r.reasoningEffort).toBe('medium');
              return r.parse({
                product: { category: 'design', summary: '游戏素材。' },
                deal: { plan: 'Pro', terms: '素材包优惠', billing: 'other', discountPercent: 60 },
                evidence: r.user.includes('/absent')
                  ? []
                  : [{ field: 'discountPercent', quote: 'Pro 60% off' }],
                confidence: 0.95,
              });
            },
          },
          reviewLlm: {
            json: async (r) => {
              if (!r.system.startsWith('Classify')) return ctx.reviewLlm.json(r);
              expect(r.reasoningEffort).toBe('medium');
              return r.parse({
                results: [
                  {
                    id: 0,
                    isDeal: true,
                    productName: `${prefix}-coupon`,
                    offerType: 'discount',
                    merchantUrl: `https://${host}/coupon`,
                  },
                ],
              });
            },
          },
        };
        const catalog = await loadCatalog(testCtx);
        catalog.events = catalog.events.filter((e) => e.slug === prefix);
        // A failed follow-up batch leaves only its own leads queued. Successful
        // first-pass decisions still reach their normal fetch/review paths.
        await syncSource(
          {
            ...testCtx,
            secondLookLlm: {
              json: async () => {
                throw new Error('offline');
              },
            },
          },
          source,
          catalog,
        );
        const [held] = await tx
          .select()
          .from(rawSignals)
          .where(sql`source_id=${source.id} and signal->>'title'='coupon'`);
        expect(held).toMatchObject({ attempts: 0, processedAt: null });
        for (let i = 1; i < 4; i++) await syncSource(testCtx, source, catalog);
        const results = await tx.select().from(signalResults).orderBy(signalResults.id);
        const rows = await tx.select().from(rawSignals).where(eq(rawSignals.sourceId, source.id));
        const outcomes = (title: string) =>
          results.filter((r) => rows.find((x) => x.id === r.signalId)?.signal.title === title);
        expect(outcomes('rate').map((r) => r.outcome)).toEqual(['retry', 'retry', 'failed']);
        expect(outcomes('blocked')).toMatchObject([
          { stage: 'fetch', outcome: 'needs_evidence', reason: 'http-403' },
        ]);
        expect(outcomes('unsafe')).toMatchObject([
          { outcome: 'excluded', reason: 'unsafe', snapshotId: null },
        ]);
        expect(outcomes('coupon')).toMatchObject([
          { stage: 'triage', outcome: 'retry', reason: 'triage-unavailable' },
          {
            stage: 'review',
            outcome: 'proposal',
            details: { recovered: true, triageReason: 'no-offer' },
          },
        ]);
        expect(outcomes('absent')).toMatchObject([
          { outcome: 'proposal', details: { recovered: true } },
        ]);
        expect(testCtx.stats).toMatchObject({ secondLook: 1, evidenceRecovered: 1, exhausted: 1 });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('logs classifier outages without consuming attempts and replays reviewed signals without writes', async () => {
    const rollback = new Error('rollback classifier');
    await expect(
      db.transaction(async (tx) => {
        const source = {
          id: 'agent-collected',
          type: 'user_tip' as const,
          enabled: true,
          quota: 2,
          target: '',
        };
        await tx.execute(sql`lock table raw_signals in share row exclusive mode`);
        await tx.delete(rawSignals).where(eq(rawSignals.sourceId, source.id));
        const input = parseSignalRow(
          JSON.stringify({
            title: prefix,
            quote: benefit,
            source: 'fixture',
            sourceUrl: `https://leads.example/${prefix}`,
            merchantUrls: [`https://${host}/claim`],
          }),
        );
        const [lead] = await tx.insert(rawSignals).values(input).returning();
        if (!lead) throw new Error('missing lead');
        const offline: Llm = {
          json: async () => {
            throw new Error('no quota');
          },
        };
        const runner = {
          ...ctx,
          db: Object.assign(tx, { $client: db.$client }),
          stats: {} as Record<string, number>,
          triageLlm: offline,
        };
        const catalog = await loadCatalog(runner);
        catalog.events = catalog.events.filter((e) => e.slug === prefix);
        await expect(
          syncSource({ ...runner, extractLlm: offline }, source, catalog),
        ).rejects.toThrow('no quota');
        const [waiting] = await tx.select().from(rawSignals).where(eq(rawSignals.id, lead.id));
        expect(waiting).toMatchObject({ attempts: 0, processedAt: null });

        // Even the last per-signal attempt must survive a billing outage, including
        // one that starts between successful triage and the merchant extraction.
        await tx.update(rawSignals).set({ attempts: 2 }).where(eq(rawSignals.id, lead.id));
        const exhausted: Llm = {
          json: async () => {
            throw new LlmQuotaError();
          },
        };
        await expect(
          syncSource({ ...runner, triageLlm: exhausted }, source, catalog),
        ).rejects.toThrow(LlmQuotaError);
        await expect(
          syncSource({ ...runner, triageLlm: llm, extractLlm: exhausted }, source, catalog),
        ).rejects.toThrow(LlmQuotaError);
        const [preserved] = await tx.select().from(rawSignals).where(eq(rawSignals.id, lead.id));
        expect(preserved).toMatchObject({ attempts: 2, processedAt: null });
        await syncSource(
          {
            ...runner,
            extractLlm: {
              json: async (r) => {
                if (r.system.startsWith('Classify'))
                  return r.parse({
                    results: [
                      {
                        id: 0,
                        isDeal: true,
                        productName: [prefix, 'intake'].join(' '),
                        offerType: 'free_credit',
                        merchantUrl: input.signal.candidateUrls[0],
                      },
                    ],
                  });
                return llm.json(r);
              },
            },
          },
          source,
          catalog,
        );
        expect(runner.stats.triageFallback).toBe(2);
        const checks = await tx
          .select()
          .from(signalResults)
          .where(eq(signalResults.signalId, lead.id))
          .orderBy(signalResults.id);
        expect(checks).toMatchObject([
          { stage: 'triage', outcome: 'retry', reason: 'triage-unavailable' },
          { stage: 'triage', outcome: 'retry', reason: 'llm-quota-exhausted' },
          {
            stage: 'extract',
            outcome: 'retry',
            reason: 'llm-quota-exhausted',
            snapshotId: expect.any(Number),
          },
          { outcome: 'proposal' },
        ]);
        const id = checks.at(-1)?.proposalId;
        if (!id) throw new Error('missing intake proposal');
        expect((await approveProposal(runner.db, id)).conflict).toBeNull();
        const stats = {};
        await triageEval({ ...runner, dryRun: true, stats, triageLlm: llm });
        expect(stats).toMatchObject({
          sampled: 1,
          approved: 1,
          approvedFirst: 1,
          approvedFinal: 1,
        });
        expect(
          await tx.select().from(signalResults).where(eq(signalResults.signalId, lead.id)),
        ).toHaveLength(checks.length);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  describe('legacy GitHub cursor migration', () => {
    const source = { ...github, id: 'github-bfcm' };
    const legacyKey = 'upstream:awesome-bfcm';
    const sourceKey = `source:${source.id}`;
    const head = 'a'.repeat(40);

    async function withLegacyState(
      value: { sha: string; processed?: string[] },
      test: (testCtx: Ctx, catalog: Catalog) => Promise<void>,
    ) {
      const rollback = new Error('rollback legacy cursor fixture');
      await expect(
        db.transaction(async (tx) => {
          // The source ID is fixed. Roll back both fixture writes and any existing state we clear.
          await tx.delete(rawSignals).where(eq(rawSignals.sourceId, source.id));
          await tx.delete(syncState).where(inArray(syncState.key, [legacyKey, sourceKey]));
          await tx.insert(syncState).values({ key: legacyKey, value });
          const testCtx: Ctx = {
            ...ctx,
            db: Object.assign(tx, { $client: db.$client }),
            stats: {},
          };
          const catalog = await loadCatalog(testCtx);
          catalog.events = catalog.events.filter((event) => event.slug === prefix);
          await test(testCtx, catalog);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    }

    it('persists the legacy cursor without fetching the README when HEAD matches', async () => {
      const legacy = { sha: head };
      await withLegacyState(legacy, async (testCtx, catalog) => {
        const raw = vi.fn(testCtx.fetcher.raw);
        testCtx.fetcher = { ...testCtx.fetcher, raw };

        await syncSource(testCtx, source, catalog);

        expect(raw).toHaveBeenCalledExactlyOnceWith(
          `https://api.github.com/repos/${source.target}/commits/HEAD`,
          expect.anything(),
        );
        expect(testCtx.stats[`queued:${source.id}`]).toBe(0);
        expect(
          await testCtx.db.select().from(rawSignals).where(eq(rawSignals.sourceId, source.id)),
        ).toHaveLength(0);
        const states = await testCtx.db
          .select({ key: syncState.key, value: syncState.value })
          .from(syncState)
          .where(inArray(syncState.key, [legacyKey, sourceKey]));
        expect(states).toEqual(
          expect.arrayContaining([
            { key: sourceKey, value: head },
            { key: legacyKey, value: legacy },
          ]),
        );
      });
    });

    it('marks legacy entries processed and sends only new entries to extraction', async () => {
      const oldName = `${prefix}-legacy`;
      const oldUrl = `https://${host}/legacy`;
      const newUrl = `https://${host}/claim`;
      await withLegacyState(
        { sha: 'b'.repeat(40), processed: [entryKey(oldName, oldUrl)] },
        async (testCtx, catalog) => {
          const page = vi.fn(testCtx.fetcher.page);
          testCtx.fetcher = {
            page,
            raw: async (url, options) => {
              const result = await ctx.fetcher.raw(url, options);
              return url.includes('raw.githubusercontent')
                ? {
                    ...result,
                    body: Buffer.from(
                      `- [${oldName}](${oldUrl}) - legacy offer\n- [${prefix}](${newUrl}) - development credits`,
                    ),
                  }
                : result;
            },
          };
          const readSignals = () =>
            testCtx.db.select().from(rawSignals).where(eq(rawSignals.sourceId, source.id));

          const preview: Ctx = { ...testCtx, dryRun: true, stats: {} };
          await syncSource(preview, source, catalog);
          expect(preview.stats[`queued:${source.id}`]).toBe(1);
          expect(page).toHaveBeenCalledExactlyOnceWith(newUrl, {});
          expect(await readSignals()).toHaveLength(0);
          page.mockClear();

          await syncSource(testCtx, source, catalog);

          expect(testCtx.stats[`queued:${source.id}`]).toBe(1);
          expect(testCtx.stats.proposals).toBe(1);
          expect(page).toHaveBeenCalledExactlyOnceWith(newUrl, {});
          const signals = await readSignals();
          expect(signals).toHaveLength(2);
          expect(signals.find((row) => row.signal.title === oldName)?.processedAt).toBeInstanceOf(
            Date,
          );
          expect(signals.find((row) => row.signal.title === prefix)?.processedAt).toBeInstanceOf(
            Date,
          );
        },
      );
    });
  });

  it('replays two feeds, merges a repost and publishes two different offers without losing their evidence', async () => {
    await run(github, true);
    expect(await filed()).toHaveLength(0);
    expect(
      await db.select().from(rawSignals).where(eq(rawSignals.sourceId, github.id)),
    ).toHaveLength(0);
    await run(github);
    await run(rss);
    const proposalsBefore = await filed();
    expect(proposalsBefore).toHaveLength(2);
    expect(proposalsBefore.map((p) => p.payload?.deal.offerType).sort()).toEqual([
      'discount',
      'free_credit',
    ]);
    expect(proposalsBefore.every((p) => p.status === 'pending' && p.snapshotId != null)).toBe(true);
    expect(
      (
        await db
          .select()
          .from(rawSignals)
          .where(inArray(rawSignals.sourceId, [github.id, rss.id]))
      ).filter((r) => r.processedAt),
    ).toHaveLength(3);
    // A failed automatic approval rolls back the insert. Retrying the same dedupe key is safe.
    const credit = proposalsBefore.find((p) => p.payload?.deal.offerType === 'free_credit');
    if (!credit?.payload || !credit.snapshotId || !credit.auditInputs)
      throw new Error('missing credit fixture');
    const grantDeal = credit.payload.deal;
    const grantKey = (zh: string) => offerKeyFor({ ...grantDeal, benefitSummary: { zh, en: '' } });
    expect(grantKey('获赠 300 美元 API 赠金')).toBe(grantKey('领取 USD 300 试用金'));
    expect(grantKey('获赠 300 美元 API 赠金')).not.toBe(grantKey('获赠 30 美元 API 赠金'));
    const retry = {
      kind: 'create' as const,
      snapshotId: credit.snapshotId,
      changes: [],
      evidence: credit.evidence,
      confidence: 0.97,
      reason: 'transaction retry fixture',
      sourceRef: credit.sourceRef ?? '',
      dedupeKey: `${prefix}-retry`,
      payload: { ...credit.payload, event: `missing-${prefix}` },
      auditInputs: { ...credit.auditInputs, notes: [] },
    };
    const live = { ...ctx, config: { ...ctx.config, auto: { ...ctx.config.auto, create: true } } };
    await expect(reviewProposal(live, retry, benefit)).rejects.toThrow('未知活动');
    expect(await filed()).toHaveLength(2);
    // The retried candidate belongs to a different (explicitly named) grant.
    retry.payload = {
      ...credit.payload,
      deal: { ...credit.payload.deal, offerKey: 'retry-grant' },
    };
    await expect(reviewProposal(live, retry, benefit)).resolves.toBe(true);
    expect(await reviewProposal(live, retry, benefit)).toBe(false);
    const [retried] = await db
      .select()
      .from(proposals)
      .where(eq(proposals.dedupeKey, retry.dedupeKey));
    expect(retried).toMatchObject({ status: 'approved', reviewedBy: 'ai' });
    if (!retried?.dealId) throw new Error('missing published retry');
    await db.delete(deals).where(eq(deals.id, retried.dealId));
    for (const proposal of proposalsBefore)
      expect((await approveProposal(db, proposal.id)).conflict).toBeNull();
    await run(github);
    await run(rss);
    expect(await filed()).toHaveLength(2);
    expect(await listDeals(db, { productSlug: prefix })).toHaveLength(2);
    const url = `https://${host}/claim`;
    const old = new Date(Date.now() - 40 * 86400000);
    // Keep all pruning inside a rollback, even on a shared test database.
    let checked = false;
    await expect(
      db.transaction(async (tx) => {
        await tx.update(pageSnapshots).set({ fetchedAt: old }).where(eq(pageSnapshots.url, url));
        const captures = await tx
          .insert(pageSnapshots)
          .values(
            ['first', 'latest'].map((text) => ({ url, text, fetchedAt: old, contentHash: text })),
          )
          .returning();
        await pruneSnapshots(tx);
        const rows = await tx.select().from(pageSnapshots).where(eq(pageSnapshots.url, url));
        expect(rows.find((r) => r.id === captures[0]?.id)).toMatchObject({
          text: null,
          contentHash: 'first',
        });
        expect(rows.find((r) => r.id === captures[1]?.id)?.text).toBe('latest');
        expect(
          rows.find(
            (r) =>
              r.id ===
              proposalsBefore.find((p) => p.payload?.deal.offerType === 'free_credit')?.snapshotId,
          )?.text,
        ).toContain(benefit);
        checked = true;
        throw new Error('rollback fixture');
      }),
    ).rejects.toThrow('rollback fixture');
    expect(checked).toBe(true);

    // One new invalid vote puts this offer ahead of the rest of the catalog.
    const [grant] = (await listDeals(db, { productSlug: prefix })).filter(
      (d) => d.offerType === 'free_credit',
    );
    if (!grant) throw new Error('missing grant');
    await db.insert(dealVotes).values({ voterHash: 'a', valid: false, dealId: grant.id });
    let requested: string | undefined;
    const foreign = 'https://unconfirmed.example/archived';
    const checkCtx: Ctx = {
      ...ctx,
      limit: 1,
      config: { ...ctx.config, auto: { ...ctx.config.auto, update: true } },
      fetcher: {
        ...ctx.fetcher,
        page: async (url) => {
          requested = url;
          return {
            ...(await ctx.fetcher.page(url)),
            url: foreign,
            hash: 'end-on-another-site',
            text: `${benefit} Offer has ended.`,
          };
        },
      },
      extractLlm: {
        json: async (r) =>
          r.parse({
            offerStillValid: false,
            confidence: 1,
            evidence: [
              { field: 'benefitSummary', quote: benefit },
              { field: 'observedEndedAt', quote: 'Offer has ended.' },
            ],
          }),
      },
    };
    await recheck(checkCtx);
    expect(requested).toBe(grant.merchantUrl);
    expect((await filed()).find((p) => p.kind === 'update')).toMatchObject({
      status: 'pending',
      shadowDecision: { action: 'manual_review' },
      auditInputs: { notes: ['复查跳转至未经确认的商家域名'] },
    });
    expect(
      (await listDeals(db, { productSlug: prefix })).find((d) => d.id === grant.id)
        ?.observedEndedAt,
    ).toBeNull();
  });

  it.each([
    { status: 200, error: null, text: 'Course description and syllabus' },
    { status: 200, error: 'empty-text', text: 'Loading' },
    { status: 403, error: 'http-403', text: '' },
    { status: 429, error: 'http-429', text: '' },
  ])('bypasses triage and publishes curated course evidence with $status $error', async (page) => {
    const source = { ...github, id: `${prefix}-curated`, curated: true, event: `${prefix}-season` };
    const title = `${prefix}-course`;
    const url = `https://${host}/course`;
    const quote = '50% off with code LEARN50';
    const extract: Llm['json'] = async (request) => {
      // Fail the row if any LLM triage request was made.
      expect(request.system).toContain('Include all valid curated Black Friday deals');
      expect(request.user).toContain(quote);
      return request.parse({
        product: { category: 'developer', summary: '学习开发工具的课程' },
        deal: {
          plan: '课程',
          billing: 'other',
          terms: '使用优惠码 LEARN50。',
          discountPercent: 50,
          code: 'LEARN50',
        },
        evidence: ['discountPercent', 'code'].map((field) => ({ field, quote })),
        confidence: 0.94,
      });
    };
    const extractLlm = { json: extract };
    const extraction = vi.spyOn(extractLlm, 'json');
    const rollback = new Error('rollback curated fixture');
    await expect(
      db.transaction(async (tx) => {
        const testCtx: Ctx = {
          ...ctx,
          db: Object.assign(tx, { $client: db.$client }),
          stats: {},
          config: { ...ctx.config, auto: { ...ctx.config.auto, create: true } },
          extractLlm,
          fetcher: {
            raw: async (requested, opts) => {
              const response = await ctx.fetcher.raw(requested, opts);
              return requested.includes('raw.githubusercontent')
                ? { ...response, body: Buffer.from(`- [${title}](${url}) - ${quote}`) }
                : response;
            },
            page: async (requested) => ({ ...(await ctx.fetcher.page(requested)), ...page }),
          },
        };
        await tx.insert(events).values({
          slug: source.event,
          kind: 'seasonal',
          name: { zh: '测试季节', en: 'Test season' },
          tagline: { zh: '测试', en: 'Test' },
          startsOn: '2020-11-01',
          endsOn: '2020-11-30',
        });
        const catalog = await loadCatalog(testCtx, source.event);
        expect(catalog.targetEvent).toBe(source.event);
        await syncSource(testCtx, source, catalog);
        expect(extraction).toHaveBeenCalledTimes(1);
        expect(testCtx.stats).toMatchObject({ autoApproved: 1, 'shadow:auto_approve': 1 });
        const [proposal] = await tx
          .select()
          .from(proposals)
          .where(sql`payload->'product'->>'slug' = ${title}`);
        expect(proposal).toMatchObject({
          status: 'approved',
          reviewedBy: 'ai',
          snapshotId: expect.any(Number),
          auditInputs: { sourceTrust: 'curated', dropped: 0, notes: [] },
          shadowDecision: { action: 'auto_approve', verified: false },
          evidence: [
            { field: 'discountPercent', quote, url: expect.stringContaining('github.com') },
            { field: 'code', quote, url: expect.stringContaining('github.com') },
          ],
        });
        expect(await listDeals(testCtx.db, { productSlug: title })).toMatchObject([
          { verified: false, event: { slug: source.event } },
        ]);
        if (page.error) {
          expect(
            (await tx.select().from(pageSnapshots).where(eq(pageSnapshots.url, url)))[0],
          ).toMatchObject({
            text: null,
            error: page.error,
          });
        }
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it.each([
    { curated: true, dropped: 1, expected: 0.84 },
    { curated: false, dropped: 1, expected: 0.74 },
    { curated: true, dropped: 5, expected: 0.34 },
  ])(
    'scores a curated=$curated extraction with $dropped dropped quotes',
    async ({ curated, dropped, expected }) => {
      const rollback = new Error('rollback extraction confidence fixture');
      await expect(
        db.transaction(async (tx) => {
          const url = `https://confidence.${host}/black-friday`;
          const evidence = [
            { field: 'priceAmount', quote: 'Buy once for $19' },
            ...[
              'Black Friday offer',
              'Download today',
              'Pro license',
              'Online checkout',
              'Instant access',
            ].map((quote) => ({ field: 'terms', quote })),
          ];
          const raw = evidence.map((e) => e.quote).join('. ');
          const testCtx: Ctx = {
            ...ctx,
            db: Object.assign(tx, { $client: db.$client }),
            fetcher: {
              ...ctx.fetcher,
              page: async (url) => ({ ...(await ctx.fetcher.page(url)), text: raw }),
            },
            extractLlm: {
              json: async (request) =>
                request.parse({
                  product: { category: 'developer', summary: '开发工具' },
                  deal: {
                    plan: '专业版',
                    billing: 'other',
                    terms: '在线购买',
                    priceAmount: 19,
                    currency: 'USD',
                  },
                  evidence: [
                    ...evidence,
                    ...Array.from({ length: dropped }, (_, i) => ({
                      field: 'terms',
                      quote: `Invented quote ${i}`,
                    })),
                  ],
                  confidence: 0.84,
                }),
            },
          };
          const catalog = await loadCatalog(testCtx);
          catalog.events = catalog.events.filter((event) => event.slug === prefix);
          const name = `${prefix}-confidence`;
          const outcome = await extractCandidate(testCtx, {
            curated,
            catalog,
            entry: {
              key: entryKey(name, url),
              name,
              url,
              raw,
              description: '',
              offer: raw,
              section: 'Developer',
              line: 1,
            },
          });
          expect(outcome).toEqual({ status: 'proposal', filed: true });
          const [proposal] = await tx
            .select()
            .from(proposals)
            .where(sql`payload->'product'->>'slug' = ${name}`);
          expect(proposal?.confidence).toBe(expected);
          expect(proposal?.auditInputs?.dropped).toBe(dropped);
          expect(proposal?.auditInputs?.dropPenaltyWaived ?? false).toBe(curated && dropped === 1);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    },
  );

  it.each([
    {
      scenario: 'licence changes',
      terms: '允许商业使用 Pro 版',
      pageText: '25% off Pro licence: Commercial use is allowed.',
      quote: 'Commercial use is allowed.',
      files: true,
    },
    {
      scenario: 'verbatim evidence contradicts the proposed licence',
      terms: '允许商业使用 Pro 版',
      pageText: '25% off Pro licence: Personal use only.',
      quote: 'Personal use only.',
      files: true,
    },
    {
      scenario: 'spacing only',
      terms: '仅限个人使用  Pro 版',
      pageText: 'Pro licence: Personal use only.',
      quote: 'Personal use only.',
      files: false,
    },
    {
      scenario: 'quote absent from page',
      terms: '允许商业使用 Pro 版',
      pageText: 'Pro licence: Personal use only.',
      quote: 'Commercial use is allowed.',
      files: false,
    },
    {
      scenario: 'fetch failed',
      terms: '允许商业使用 Pro 版',
      pageText: null,
      quote: 'Commercial use is allowed.',
      files: false,
    },
  ])('rechecks contract terms: $scenario', async ({ terms, quote, files, pageText }) => {
    const rollback = new Error('rollback contract fixture');
    await expect(
      db.transaction(async (tx) => {
        const [event] = await tx.select().from(events).where(eq(events.slug, prefix));
        const merchantUrl = `https://${host}/licence`;
        const [product] = await tx
          .insert(products)
          .values({
            slug: `${prefix}-licence`,
            name: 'Contract fixture',
            category: 'developer',
            website: merchantUrl,
            summary: { zh: '开发工具', en: 'Developer tool' },
          })
          .returning();
        if (!product || !event) throw new Error('missing contract fixture');
        const published = { zh: '仅限个人使用 Pro 版', en: 'Personal use only on Pro.' };
        const [original] = await tx
          .insert(deals)
          .values({
            productId: product.id,
            eventId: event.id,
            status: 'published',
            plan: { zh: 'Pro 版', en: 'Pro' },
            discountPercent: 25,
            terms: published,
            merchantUrl,
            checkedOn: calendarDay(new Date()),
          })
          .returning();
        if (!original) throw new Error('missing published offer');
        await tx
          .insert(dealVotes)
          .values({ voterHash: 'contract-test', valid: false, dealId: original.id });
        const page = vi.fn(async (url: string) => ({
          ...(await ctx.fetcher.page(url)),
          ...(pageText === null
            ? { text: '', status: 503, error: 'http-503', hash: null }
            : { text: pageText }),
        }));
        const reviewLlm = { ...ctx.reviewLlm };
        const audit = vi.spyOn(reviewLlm, 'json');
        const testCtx: Ctx = {
          ...ctx,
          db: Object.assign(tx, { $client: db.$client }),
          stats: {},
          limit: 1,
          fetcher: { ...ctx.fetcher, page },
          config: loadConfig({ AUTO_APPROVE_UPDATE: 'true', AUTO_REJECT_ENABLED: 'true' }),
          reviewLlm,
          extractLlm: {
            json: async (r) =>
              r.parse({
                offerStillValid: true,
                deal: { terms },
                evidence: [
                  { field: 'terms', quote },
                  ...(pageText?.includes('25% off')
                    ? [{ field: 'discountPercent', quote: '25% off' }]
                    : []),
                ],
                confidence: 0.99,
              }),
          },
        };
        await recheck(testCtx);
        expect(page).toHaveBeenCalledWith(merchantUrl);
        expect(testCtx.stats.errors ?? 0).toBe(0);
        expect(audit).toHaveBeenCalledTimes(files ? 1 : 0);
        const filed = await tx.select().from(proposals).where(eq(proposals.dealId, original.id));
        expect(filed).toHaveLength(files ? 1 : 0);
        if (files) {
          expect(audit.mock.calls[0]?.[0].user).toContain(quote);
          expect(filed[0]).toMatchObject({
            kind: 'update',
            status: 'pending',
            snapshotId: expect.any(Number),
            changes: [{ field: 'terms', before: published, after: { zh: terms, en: '' } }],
            shadowDecision: { action: 'manual_review', issues: ['条款变更需人工核对：terms'] },
            evidence: [
              { field: 'terms', quote, url: merchantUrl },
              { field: 'discountPercent', quote: '25% off', url: merchantUrl },
            ],
          });
          const snapshotId = filed[0]?.snapshotId;
          if (!snapshotId) throw new Error('missing merchant snapshot');
          const [snap] = await tx
            .select()
            .from(pageSnapshots)
            .where(eq(pageSnapshots.id, snapshotId));
          expect(snap?.text).toBe(pageText);
        }
        const [stillPublished] = await tx.select().from(deals).where(eq(deals.id, original.id));
        expect(stillPublished?.terms).toEqual(published);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('watches the last ended offer on its official source page and renews its rank in the same event', async () => {
    const rollback = new Error('rollback renewal fixture');
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(918273)`);
        const seasonal = `${prefix}-renewal`;
        await tx.insert(events).values({
          slug: seasonal,
          name: { zh: '测试活动', en: 'Test event' },
          tagline: { zh: '测试', en: 'Test' },
          kind: 'seasonal',
        });
        const name = `${prefix}-pinned`;
        const merchantUrl = `https://${host}/expired`;
        const sourceUrl = `https://gemini.${prefix}.example/subscriptions?hl=en`;
        const endsOn = (offset: number) => calendarDay(new Date(Date.now() + offset * 86_400_000));
        const historical = dealSchema.parse({
          plan: { zh: '专业版', en: '' },
          priceAmount: null,
          originalAmount: null,
          currency: null,
          billing: 'other',
          discountPercent: 30,
          discountAmount: null,
          code: null,
          noCode: false,
          startsOn: null,
          endsOn: endsOn(-2),
          startsAt: null,
          endsAt: null,
          dateZone: null,
          observedLiveOn: null,
          oneTime: false,
          existingUsers: false,
          terms: { zh: '专业版折扣。', en: '' },
          renewal: null,
          eligibility: null,
          cardNote: null,
          merchantUrl,
          sourceUrl,
          verified: false,
          checkedOn: endsOn(-3),
        });
        historical.offerKey = offerKeyFor(historical);
        for (const [key, date, source] of [
          [historical.offerKey, historical.endsOn, sourceUrl],
          ['older-offer', endsOn(-3), null],
        ] as const) {
          const id = await fileProposal(tx, {
            kind: 'create',
            payload: {
              product: {
                slug: name,
                name,
                category: 'developer',
                website: `https://${host}`,
                logoPath: null,
                summary: { zh: '开发工具', en: '' },
              },
              event: seasonal,
              deal: { ...historical, offerKey: key, endsOn: date, sourceUrl: source },
            },
            dedupeKey: `${name}:${key}`,
            reason: 'renewal fixture',
          });
          if (id === null) throw new Error('missing renewal fixture');
          const { dealId } = await approveProposal(tx, id);
          if (!dealId) throw new Error('missing historical deal');
          if (key === 'older-offer')
            await tx.update(deals).set({ rank: 0 }).where(eq(deals.id, dealId));
        }

        const extract: Llm['json'] = async (request) => {
          expect(request.user).toContain('PREVIOUS OFFER');
          expect(request.user).toContain(historical.endsOn);
          return request.parse({
            product: { category: 'developer', summary: '开发工具' },
            deal: {
              plan: historical.plan.zh,
              billing: historical.billing,
              terms: '页面显示活动价。',
              endsOn: endsOn(2),
              discountPercent: 30,
            },
            evidence: [
              { field: 'discountPercent', quote: '30% off' },
              { field: 'endsOn', quote: `Ends ${endsOn(2)}` },
            ],
            confidence: 0.95,
          });
        };
        const extractLlm = { json: extract };
        const extraction = vi.spyOn(extractLlm, 'json');
        const page = vi.fn(async (url: string) => ({
          ...(await ctx.fetcher.page(url)),
          ...(url === sourceUrl
            ? { text: `30% off\nEnds ${endsOn(2)}` }
            : { text: '', error: 'empty-text' }),
        }));
        const testCtx: Ctx = {
          ...ctx,
          db: Object.assign(tx, { $client: db.$client }),
          stats: {},
          config: { ...ctx.config, auto: { ...ctx.config.auto, create: true } },
          extractLlm,
          fetcher: { ...ctx.fetcher, page },
        };
        await recheck(testCtx);
        expect(page).toHaveBeenCalledWith(sourceUrl);
        expect(extraction).toHaveBeenCalledTimes(1);
        expect(testCtx.stats).toMatchObject({
          renewalChecked: 1,
          renewalProposals: 1,
          autoApproved: 1,
        });
        const current = await listDeals(testCtx.db, { productSlug: name, eventSlug: seasonal });
        expect(current).toHaveLength(3);
        const renewal = current.find((deal) => deal.endsOn === endsOn(2));
        expect(renewal).toMatchObject({ rank: 0, verified: true, sourceUrl });
        expect(renewal?.offerKey).toContain('-renewal-');
        expect(
          current.some(
            (deal) => deal.offerKey === historical.offerKey && deal.endsOn === historical.endsOn,
          ),
        ).toBe(true);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('falls back to product.website when watchRenewal merchantUrl and sourceUrl return empty-text', async () => {
    const rollback = new Error('rollback renewal fallback fixture');
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(918273)`);
        const seasonal = `${prefix}-renewal-fallback`;
        await tx.insert(events).values({
          slug: seasonal,
          name: { zh: '测试活动', en: 'Test event' },
          tagline: { zh: '测试', en: 'Test' },
          kind: 'seasonal',
        });
        const name = `${prefix}-fallback`;
        const website = `https://${host}/plans`;
        const merchantUrl = `https://${host}/login-redirect`;
        const sourceUrl = `https://gemini.${prefix}.example/unavailable`;
        const endsOn = (offset: number) => calendarDay(new Date(Date.now() + offset * 86_400_000));
        const historical = dealSchema.parse({
          plan: { zh: '高级版', en: '' },
          priceAmount: null,
          originalAmount: null,
          currency: null,
          billing: 'other',
          discountPercent: 40,
          discountAmount: null,
          code: null,
          noCode: false,
          startsOn: null,
          endsOn: endsOn(-2),
          startsAt: null,
          endsAt: null,
          dateZone: null,
          observedLiveOn: null,
          oneTime: false,
          existingUsers: false,
          terms: { zh: '高级版折扣。', en: '' },
          renewal: null,
          eligibility: null,
          cardNote: null,
          merchantUrl,
          sourceUrl,
          verified: false,
          checkedOn: endsOn(-3),
        });
        historical.offerKey = offerKeyFor(historical);
        const id = await fileProposal(tx, {
          kind: 'create',
          payload: {
            product: {
              slug: name,
              name,
              category: 'developer',
              website,
              logoPath: null,
              summary: { zh: '开发工具', en: '' },
            },
            event: seasonal,
            deal: historical,
          },
          dedupeKey: `${name}:${historical.offerKey}`,
          reason: 'renewal fallback fixture',
        });
        if (id === null) throw new Error('missing fallback fixture');
        const { dealId } = await approveProposal(tx, id);
        if (!dealId) throw new Error('missing fallback deal');
        await tx.update(deals).set({ rank: 0 }).where(eq(deals.id, dealId));

        const extract: Llm['json'] = async (request) =>
          request.parse({
            product: { category: 'developer', summary: '开发工具' },
            deal: {
              plan: historical.plan.zh,
              billing: historical.billing,
              terms: '页面显示官网活动价。',
              endsOn: endsOn(3),
              discountPercent: 40,
            },
            evidence: [
              { field: 'discountPercent', quote: '40% off' },
              { field: 'endsOn', quote: `Ends ${endsOn(3)}` },
            ],
            confidence: 0.95,
          });
        const page = vi.fn(async (url: string) => ({
          ...(await ctx.fetcher.page(url)),
          ...(url === website
            ? { text: `40% off\nEnds ${endsOn(3)}` }
            : { text: '', error: 'empty-text' }),
        }));
        const testCtx: Ctx = {
          ...ctx,
          db: Object.assign(tx, { $client: db.$client }),
          stats: {},
          config: { ...ctx.config, auto: { ...ctx.config.auto, create: true } },
          extractLlm: { json: extract },
          fetcher: { ...ctx.fetcher, page },
        };
        await recheck(testCtx);
        expect(page.mock.calls.map((c) => c[0]).slice(-3)).toEqual([
          sourceUrl,
          merchantUrl,
          website,
        ]);
        expect(testCtx.stats).toMatchObject({
          renewalChecked: 1,
          renewalProposals: 1,
          autoApproved: 1,
        });
        const current = await listDeals(testCtx.db, { productSlug: name, eventSlug: seasonal });
        expect(current.find((d) => d.endsOn === endsOn(3))).toMatchObject({
          rank: 0,
          verified: true,
          merchantUrl: website,
        });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('closes only selected obsolete proposals with both the switch and a fresh check', async () => {
    const rollback = new Error('rollback stale');
    await expect(
      db.transaction(async (tx) => {
        const url = 'https://example.com/expired';
        const deal = dealSchema.parse({
          plan: { zh: '优惠', en: 'Offer' },
          billing: 'year',
          priceAmount: 15,
          originalAmount: null,
          currency: 'USD',
          discountPercent: null,
          discountAmount: null,
          code: null,
          noCode: false,
          startsOn: null,
          endsOn: '2020-02-02',
          startsAt: null,
          endsAt: null,
          dateZone: 'Asia/Shanghai',
          observedLiveOn: null,
          oneTime: false,
          existingUsers: false,
          terms: { zh: '条款', en: 'Terms' },
          renewal: null,
          eligibility: null,
          cardNote: null,
          merchantUrl: url,
          sourceUrl: url,
          verified: false,
          checkedOn: '2020-01-01',
        });
        const id = await fileProposal(tx, {
          kind: 'create',
          reason: 'expired',
          dedupeKey: `${prefix}:stale`,
          shadowDecision: { action: 'manual_review', summary: 'uncertain', issues: [], score: 70 },
          payload: {
            event: prefix,
            deal,
            product: {
              slug: prefix,
              name: prefix,
              category: 'developer',
              website: null,
              logoPath: null,
              summary: { zh: '工具', en: 'Tool' },
            },
          },
        });
        if (!id) throw new Error('missing fixture');
        const read = async () => (await tx.select().from(proposals).where(eq(proposals.id, id)))[0];
        const p = await read();
        if (!p) throw new Error('missing proposal');
        const cutoff = new Date('2020-02-03T16:00:00Z');
        expect(staleReason(p, undefined, undefined, new Date(+cutoff - 1))).toBeUndefined();
        expect(staleReason(p, undefined, undefined, cutoff)).toBe('expired-create');
        const update = { ...p, kind: 'update' as const, dealId: 123 };
        expect(staleReason(update, deal, undefined, cutoff)).toBe('expired-update');
        expect(
          staleReason(
            { ...update, changes: [{ field: 'endsOn', before: null, after: deal.endsOn }] },
            deal,
            undefined,
            cutoff,
          ),
        ).toBeUndefined();
        if (!p.payload) throw new Error('missing payload');
        const older = { ...deal, endsOn: '2020-02-01' };
        const change = { field: 'endsOn', before: older.endsOn, after: deal.endsOn };
        const extension = { ...update, changes: [change] };
        expect(staleReason(extension, older, undefined, new Date(+cutoff - 1))).toBeUndefined();
        expect(staleReason(extension, older, undefined, cutoff)).toBe('expired-update');
        expect(
          staleReason(extension, { ...older, priceAmount: 16 }, undefined, cutoff),
        ).toBeUndefined();
        expect(
          staleReason({ ...extension, changes: [change, change] }, older, undefined, cutoff),
        ).toBeUndefined();
        expect(
          staleReason({ ...extension, reviewNote: 'hold' }, older, undefined, cutoff),
        ).toBeUndefined();
        const instant = '2020-02-01T10:00:00Z';
        const masked = {
          ...extension,
          payload: { ...p.payload, deal: { ...deal, endsAt: instant, endsOn: '2020-02-05' } },
          changes: [{ ...change, after: '2020-02-05' }],
        };
        expect(
          staleReason(masked, { ...older, endsAt: instant }, undefined, cutoff),
        ).toBeUndefined();
        const open = {
          ...update,
          payload: { ...p.payload, deal: { ...deal, endsOn: null, observedEndedAt: instant } },
          changes: [
            { field: 'endsOn', before: older.endsOn, after: null },
            { field: 'observedEndedAt', before: null, after: instant },
          ],
        };
        expect(staleReason(open, older, undefined, cutoff)).toBeUndefined();
        const active = { ...deal, endsOn: null };
        expect(staleReason(update, active, undefined, cutoff)).toBeUndefined();
        const flag = { ...update, kind: 'flag' as const, payload: null };
        const newer = { ...flag, id: id + 1 };
        expect(staleReason(flag, active, newer, cutoff)).toBe('duplicate-flag');
        expect(
          staleReason(flag, active, { ...newer, reason: 'different' }, cutoff),
        ).toBeUndefined();
        expect(staleReason(newer, active, flag, cutoff)).toBeUndefined();
        const c: Ctx = {
          ...ctx,
          db: Object.assign(tx, { $client: db.$client }),
          ids: [id],
          stats: {},
        };
        await expect(closeStale(c)).rejects.toThrow('AUTO_REJECT_ENABLED');
        await closeStale({ ...c, dryRun: true });
        expect(await read()).toEqual(p);
        await closeStale({ ...c, config: loadConfig({ AUTO_REJECT_ENABLED: 'true' }) });
        expect(await read()).toMatchObject({
          status: 'rejected',
          reviewedBy: 'ai',
          payload: p.payload,
          shadowDecision: { previousDecision: p.shadowDecision },
        });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it.each([
    { sale: 'Holiday Sale: 30% off Pro with code HOLIDAY26', creates: true },
    { sale: '20% off Pro with code HOLIDAY26\n30% off Team', creates: false },
    { sale: '30% off Team with code HOLIDAY26\nRegular Pro', creates: false },
    { sale: '30% off Pro without a coupon', creates: false },
  ])(
    'keeps an undated campaign separate from the historical coupon: $sale',
    async ({ sale, creates }) => {
      const rollback = new Error('rollback undated campaign');
      await expect(
        db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(918273)`);
          const day = (n: number) => calendarDay(new Date(Date.now() + n * 86400000));
          const [past, current] = await tx
            .insert(events)
            .values(
              ['past', 'live'].map((name, i) => ({
                slug: `${prefix}-${name}`,
                kind: 'seasonal' as const,
                name: { zh: name, en: name },
                tagline: { zh: name, en: name },
                startsOn: day(i ? -3 : -30),
                endsOn: day(i ? 10 : -5),
                featured: i === 1,
              })),
            )
            .returning();
          const [product] = await tx
            .insert(products)
            .values({
              name: prefix,
              slug: `${prefix}-switch`,
              website: `https://${host}`,
              category: 'developer',
              summary: { zh: '工具', en: 'Tool' },
            })
            .returning();
          if (!past || !current || !product) throw new Error('missing season fixture');
          const merchantUrl = `https://${host}/pricing`;
          const [old] = await tx
            .insert(deals)
            .values({
              productId: product.id,
              eventId: past.id,
              status: 'published',
              merchantUrl,
              plan: { zh: 'Pro 版', en: 'Pro' },
              checkedOn: day(-12),
              discountPercent: 40,
              code: 'BFCM26',
              terms: { zh: '使用 BFCM26', en: '' },
            })
            .returning();
          if (!old) throw new Error('missing published deal');
          // Keep the fixture first in both capped runs, even with other published offers in the test DB.
          await tx.insert(dealVotes).values({
            voterHash: 'campaign-switch',
            valid: false,
            dealId: old.id,
            createdAt: new Date(Date.now() + 60000),
          });
          const [coupon, other] = sale.split('\n');
          const testCtx: Ctx = {
            ...ctx,
            db: Object.assign(tx, { $client: db.$client }),
            stats: {},
            limit: 1,
            config: loadConfig({
              AUTO_APPROVE_CREATE: 'true',
              AUTO_APPROVE_UPDATE: 'true',
              AUTO_REJECT_ENABLED: 'true',
            }),
            fetcher: {
              ...ctx.fetcher,
              page: async (url) => ({
                ...(await ctx.fetcher.page(url)),
                text: sale,
                hash: randomUUID(),
              }),
            },
            extractLlm: {
              json: async (r) =>
                r.parse(
                  r.system.startsWith('You re-check')
                    ? {
                        offerStillValid: true,
                        deal: { discountPercent: 30, howToClaim: '输入 HOLIDAY26' },
                        evidence: [
                          { field: 'discountPercent', quote: sale },
                          { field: 'howToClaim', quote: sale },
                        ],
                        confidence: 0.95,
                      }
                    : {
                        product: { summary: '工具', category: 'developer' },
                        deal: {
                          plan: 'Pro 版',
                          merchantPlan: 'Pro',
                          billing: 'other',
                          terms: '使用 HOLIDAY26',
                          discountPercent: 30,
                          code: 'HOLIDAY26',
                        },
                        evidence: [
                          { field: 'discountPercent', quote: coupon },
                          { field: 'code', quote: 'HOLIDAY26' },
                          ...(other ? [{ field: 'discountPercent', quote: other }] : []),
                        ],
                        confidence: 0.95,
                      },
                ),
            },
          };
          await recheck({ ...testCtx, dryRun: true });
          expect(testCtx.stats['shadow:manual_review'] ?? 0).toBe(creates ? 1 : 0);
          expect(
            await tx.select().from(proposals).where(eq(proposals.sourceRef, merchantUrl)),
          ).toHaveLength(0);
          await recheck(testCtx);
          await recheck(testCtx);
          expect(testCtx.stats.errors ?? 0).toBe(0);
          const drafts = await tx
            .select()
            .from(proposals)
            .where(eq(proposals.sourceRef, merchantUrl));
          expect(drafts.filter((p) => p.kind === 'update')).toHaveLength(0);
          expect(drafts.filter((p) => p.kind === 'flag')).toHaveLength(1);
          expect(drafts.filter((p) => p.kind === 'create')).toMatchObject(
            creates
              ? [
                  {
                    status: 'pending',
                    snapshotId: expect.any(Number),
                    shadowDecision: { action: 'manual_review' },
                    payload: {
                      event: current.slug,
                      deal: {
                        endsOn: null,
                        code: 'HOLIDAY26',
                        discountPercent: 30,
                        verified: false,
                      },
                    },
                  },
                ]
              : [],
          );
          if (creates) expect(testCtx.stats.duplicates).toBe(1);
          // Separate campaign drafts must not create repeated-update receipts.
          expect(
            await tx
              .select()
              .from(updateObservations)
              .where(
                inArray(
                  updateObservations.proposalId,
                  drafts.map((p) => p.id),
                ),
              ),
          ).toHaveLength(0);
          const live = await listDeals(testCtx.db, { productSlug: product.slug });
          expect(live).toMatchObject([
            {
              id: old.id,
              event: { slug: past.slug },
              code: 'BFCM26',
              discountPercent: 40,
              endsOn: null,
              observedEndedAt: null,
            },
          ]);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    },
  );

  it('rebuilds the new season from the merchant without changing the expired offer', async () => {
    const rollback = new Error('rollback campaign');
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(918273)`);
        const day = (n: number) => calendarDay(new Date(Date.now() + n * 86400000));
        const event = `${prefix}-past`,
          next = `${prefix}-current`;
        for (const slug of [event, next])
          await tx.insert(events).values({
            slug,
            kind: 'seasonal',
            name: { zh: slug, en: slug },
            tagline: { zh: '测试', en: 'Test' },
            featured: slug === next,
            startsOn: day(slug === next ? -3 : -30),
            endsOn: day(slug === next ? 10 : -5),
          });
        const url = `https://${host}/season`;
        const product = {
          name: prefix,
          slug: `${prefix}-seasonal-product`,
          website: `https://${host}`,
          category: 'developer' as const,
          summary: { zh: '工具', en: 'Tool' },
          logoPath: null,
        };
        const deal = dealSchema.parse({
          plan: { zh: 'Pro 首购', en: '' },
          billing: 'other',
          discountPercent: 20,
          priceAmount: null,
          originalAmount: null,
          currency: null,
          discountAmount: null,
          code: 'PAST',
          noCode: false,
          startsAt: null,
          endsAt: null,
          startsOn: null,
          endsOn: day(-7),
          dateZone: null,
          observedLiveOn: null,
          oneTime: false,
          existingUsers: false,
          terms: { zh: '旧码 PAST', en: '' },
          renewal: null,
          eligibility: null,
          cardNote: null,
          merchantUrl: url,
          sourceUrl: url,
          verified: false,
          checkedOn: day(-9),
        });
        const create = await fileProposal(tx, {
          kind: 'create',
          payload: { product, event, deal },
          reason: 'past',
          dedupeKey: `${prefix}:past`,
        });
        if (!create) throw new Error('fixture');
        const { dealId } = await approveProposal(tx, create);
        const [snap] = await tx
          .insert(pageSnapshots)
          .values({ url, text: 'past', httpStatus: 200 })
          .returning();
        if (!dealId || !snap) throw new Error('fixture');
        const pending = await fileProposal(tx, {
          kind: 'update',
          dealId,
          sourceRef: url,
          snapshotId: snap.id,
          payload: { product, event, deal: { ...deal, endsOn: day(5) } },
          changes: [{ field: 'endsOn', before: deal.endsOn, after: day(5) }],
          auditInputs: { merchantUrl: url, upstreamText: '', notes: [], dropped: 0 },
          shadowDecision: { action: 'manual_review', issues: [], summary: 'old code', score: 65 },
          dedupeKey: `${prefix}:pending`,
          reason: 'extension',
        });
        if (!pending) throw new Error('fixture');
        const c: Ctx = {
          ...ctx,
          db: Object.assign(tx, { $client: db.$client }),
          ids: [pending],
          job: 'refresh-renewals',
          stats: {},
          config: loadConfig({ AUTO_APPROVE_CREATE: 'true', AUTO_REJECT_ENABLED: 'true' }),
          extractLlm: {
            json: async (request) =>
              request.parse({
                product: { summary: '工具', category: 'developer' },
                deal: {
                  plan: 'Pro 首购',
                  billing: 'other',
                  terms: '限 Pro',
                  discountPercent: 30,
                  endsOn: day(5),
                },
                evidence: [
                  { field: 'endsOn', quote: `Ends ${day(5)}` },
                  { field: 'discountPercent', quote: '30% off' },
                ],
                confidence: 0.95,
              }),
          },
          fetcher: {
            ...ctx.fetcher,
            page: async (u) => ({
              ...(await ctx.fetcher.page(u)),
              text: `Pro 30% off\nEnds ${day(5)}`,
            }),
          },
        };
        await expect(
          refreshBundles({ ...c, config: loadConfig({ AUTO_APPROVE_CREATE: 'true' }) }),
        ).rejects.toThrow('AUTO_REJECT_ENABLED');
        await refreshBundles({ ...c, dryRun: true });
        expect(c.stats['shadow:auto_approve']).toBe(1);
        await refreshBundles(c);
        await refreshBundles(c);
        const results = await listDeals(c.db, { productSlug: product.slug });
        expect(results).toHaveLength(2);
        expect(results.find((d) => d.id === dealId)).toMatchObject({
          code: 'PAST',
          endsOn: day(-7),
        });
        expect(results.find((d) => d.event.slug === next)).toMatchObject({
          verified: true,
          code: null,
          discountPercent: 30,
          endsOn: day(5),
        });
        expect(
          (await tx.select().from(proposals).where(eq(proposals.id, pending)))[0],
        ).toMatchObject({ status: 'rejected', snapshotId: snap.id });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('rechecks maker pricing and requires a clean independent audit before replacing a pending submission', async () => {
    const rollback = new Error('rollback maker revision');
    await expect(
      db.transaction(async (tx) => {
        const url = 'https://slashtype.co/deal/winter';
        const sourceRef = 'https://github.com/JS-banana/deals/issues/123';
        const label = 'Personal Lifetime';
        const headline = 'Winter deal: Slashtype for life, $24 once';
        const summary =
          '40% off with the code SNOW, through January 31, 2099. Mac or Windows PC. Pay once ($24 instead of $40) and use as many snippets as you like on up to 5 computers. No subscription.';
        const cta = 'Get Personal Lifetime for $24 (code applied)';
        const terms =
          'Download the notarized Mac app above and start with a free library (20 snippets on 1 Mac, no credit card). Upgrade with code SNOW whenever you want unlimited snippets or sync across up to 5 computers.';
        const data = {
          deal: {
            venue: 'winter',
            code: 'SNOW',
            couponId: 'slashtype-partner-lifetime-2099',
            amountOffCents: 1600,
            currency: 'usd',
            endsAt: '2099-02-01T07:59:59Z',
            endsLabel: 'January 31, 2099',
            headline,
            summary,
          },
          lifetime: { amount: 4000, currency: 'usd' },
          isActive: true,
          starterPrice: { amount: 9900, interval: 'year' },
        };
        const element = (children: unknown) => ['$', 'div', null, { children }];
        const props = element([element([null, ['$', '$L1', null, data]])]);
        const script = `<script>self.__next_f.push(${JSON.stringify([1, `18:${JSON.stringify(props)}\n`])})</script>`;
        const html = `<link rel="canonical" href="${url}"><h1>${headline}</h1><p>${summary}</p>
      <div><span>$24 $40 once, for life (up to 5 Macs or PCs) Code SNOW</span><div><button>${cta}</button></div><p>Team $99 per year</p></div><p>${terms}</p>${script}`;
        const [original] = await tx
          .insert(pageSnapshots)
          .values({ url, text: cta, httpStatus: 200 })
          .returning();
        if (!original) throw new Error('fixture');
        const deal = dealSchema.parse({
          offerType: 'lifetime',
          plan: { zh: 'Personal Lifetime 买断 · 最多 5 台电脑', en: '' },
          terms: { zh: '原稿', en: '' },
          code: 'SNOW',
          oneTime: true,
          billing: 'one_time',
          merchantUrl: url,
          sourceUrl: sourceRef,
          verified: false,
          checkedOn: calendarDay(new Date()),
          endsOn: '2099-01-31',
          existingUsers: true,
          discountPercent: 40,
          priceAmount: null,
          originalAmount: null,
          discountAmount: null,
          currency: null,
          noCode: false,
          startsOn: null,
          startsAt: null,
          endsAt: null,
          dateZone: null,
          observedLiveOn: null,
          renewal: null,
          eligibility: null,
          cardNote: null,
        });
        deal.offerKey = offerKeyFor(deal, label);
        const payload = {
          event: prefix,
          deal,
          product: {
            name: 'Slashtype',
            slug: 'slashtype',
            website: 'https://slashtype.co',
            category: 'productivity' as const,
            logoPath: null,
            summary: { zh: '工具', en: '' },
          },
        };
        const id = await fileProposal(tx, {
          kind: 'create',
          payload,
          sourceRef,
          snapshotId: original.id,
          confidence: 0.76,
          reason: 'test',
          dedupeKey: `${prefix}-maker`,
          auditInputs: {
            notes: ['商家域名尚未经独立确认'],
            merchantPlan: label,
            merchantUrl: url,
            upstreamText: 'submission',
            dropped: 0,
          },
          shadowDecision: {
            action: 'manual_review',
            score: 99,
            summary: 'needs evidence',
            issues: [],
          },
          evidence: [{ url, field: 'plan', quote: cta }],
        });
        if (!id) throw new Error('fixture');
        let body = html;
        let calls = 0;
        let identity = 'unknown';
        const c: Ctx = {
          ...ctx,
          db: Object.assign(tx, { $client: db.$client }),
          stats: {},
          job: 'revise-pending',
          ids: [id],
          config: loadConfig({
            AUTO_APPROVE_CREATE: 'true',
            AUTO_REJECT_ENABLED: 'true',
            AGENT_AUTONOMOUS_REVIEW: 'true',
          }),
          fetcher: {
            ...ctx.fetcher,
            raw: async (target, options) => {
              expect(options.onlyOrigin).toBe('https://slashtype.co');
              return {
                url: target,
                body: Buffer.from(body),
                status: 200,
                contentType: 'text/html',
                truncated: false,
              };
            },
          },
          reviewLlm: {
            json: async (req) => {
              calls++;
              expect(req.system).toContain('"checks"');
              return req.parse({
                verdict: 'approve',
                score: 99,
                dims: { accuracy: 99, billingAndTerms: 99, relevance: 99, copyQuality: 99 },
                issues: [],
                summary: 'checked',
                checks: { identity, terms: 'match', sku: 'match' },
              });
            },
          },
        };
        await refreshBundles({ ...c, config: { ...c.config, agentAutonomousReview: false } });
        expect(c.stats.unsupported).toBe(1);
        for (const invalid of [
          html.replace('isActive\\":true', 'isActive\\":false'),
          html.replace('1600', '2000'),
          html.replace('usd', 'cad'),
          html.replace('Code SNOW', 'Code OTHER'),
          html.replace('Upgrade with code SNOW', 'Upgrade with code TEAM'),
          html.replace('a free library', 'a paid library'),
          html.replace('Upgrade with code', 'Do not upgrade with code'),
          html.replace('$24 $40', '$24 $99'),
          html.replace('<button>', '<button disabled>'),
          html.replace('2099-02-01', '2098-02-01'),
          html.replace(url, 'https://example.org/'),
          html.replace('Mac or Windows PC', 'another product'),
          html + script,
        ]) {
          expect(invalid).not.toBe(html);
          body = invalid;
          await refreshBundles({ ...c, dryRun: true });
        }
        expect(c.stats.unmatched).toBe(13);
        expect(calls).toBe(0);
        body = html;
        await refreshBundles(c);
        expect(c.stats['shadow:manual_review']).toBe(1);
        identity = 'match';
        await refreshBundles({ ...c, dryRun: true });
        expect(c.stats['shadow:auto_approve']).toBe(1);
        expect(await listDeals(c.db, { productSlug: 'slashtype' })).toHaveLength(0);
        await refreshBundles(c);
        await refreshBundles(c);
        expect(calls).toBe(3);
        expect(c.stats.autoApproved).toBe(1);
        const results = await listDeals(c.db, { productSlug: 'slashtype' });
        expect(results).toHaveLength(1);
        expect(results[0]).toMatchObject({
          priceAmount: 24,
          originalAmount: 40,
          code: 'SNOW',
          verified: true,
          existingUsers: true,
          eligibility: { zh: '免费版用户可使用优惠码升级。' },
          sourceUrl: sourceRef,
          endsAt: '2099-02-01T07:59:59.000Z',
        });
        const [old] = await tx.select().from(proposals).where(eq(proposals.id, id));
        const [revision] = await tx
          .select()
          .from(proposals)
          .where(eq(proposals.dedupeKey, `revision:${id}`));
        expect(old).toMatchObject({
          status: 'rejected',
          reviewedBy: 'ai',
          payload,
          snapshotId: original.id,
          shadowDecision: { previousDecision: { action: 'manual_review' } },
        });
        expect(revision).toMatchObject({
          status: 'approved',
          reviewedBy: 'ai',
          sourceRef,
          dealId: results[0]?.id,
          auditInputs: { autonomous: true },
          shadowDecision: { verified: true, checks: { identity: 'match' } },
        });
        expect(revision?.snapshotId).not.toBe(original.id);
        expect(revision?.evidence.find((e) => e.field === 'endsAt')?.quote).toContain(
          'Slashtype Flight:',
        );
        throw rollback;
      }),
    ).rejects.toThrow(rollback);
  });

  it('verifies a deadline extension against a fresh price pair and never uses the create switch', async () => {
    const rollback = new Error('rollback deadline');
    await expect(
      db.transaction(async (tx) => {
        const url = `https://${host}/lifetime`;
        const day = (offset: number) => calendarDay(new Date(Date.now() + offset * 86400000));
        const endsOn = day(14);
        const original = dealSchema.parse({
          offerType: 'lifetime',
          offerKey: 'single',
          plan: { zh: '买断', en: 'One-time' },
          billing: 'one_time',
          priceAmount: 15.2,
          originalAmount: 19,
          currency: 'USD',
          discountPercent: 20,
          discountAmount: null,
          code: null,
          noCode: false,
          startsOn: null,
          endsOn: day(2),
          startsAt: null,
          endsAt: null,
          dateZone: null,
          observedLiveOn: day(-3),
          oneTime: true,
          existingUsers: false,
          terms: { zh: '一次付款', en: 'Pay once' },
          renewal: { zh: '免费更新', en: 'Free updates' },
          eligibility: null,
          cardNote: null,
          merchantUrl: url,
          sourceUrl: url,
          verified: false,
          checkedOn: day(-3),
        });
        const product = {
          slug: `${prefix}-deadline`,
          name: prefix,
          category: 'utilities' as const,
          website: url,
          logoPath: null,
          summary: { zh: '软件', en: 'App' },
        };
        const create = await fileProposal(tx, {
          kind: 'create',
          payload: { product, event: prefix, deal: original },
          reason: 'initial',
          dedupeKey: `${prefix}-deadline-create`,
        });
        if (!create) throw new Error('no create');
        const { dealId } = await approveProposal(tx, create);
        if (!dealId) throw new Error('no deal');
        const [snap] = await tx
          .insert(pageSnapshots)
          .values({ url, text: 'old', httpStatus: 200 })
          .returning();
        if (!snap) throw new Error('no snapshot');
        const quote = `20% discount through ${endsOn}`;
        const id = await fileProposal(tx, {
          kind: 'update',
          dealId,
          sourceRef: url,
          snapshotId: snap.id,
          confidence: 0.9,
          payload: { product, event: prefix, deal: { ...original, endsOn } },
          changes: [{ field: 'endsOn', before: original.endsOn, after: endsOn }],
          evidence: ['discountPercent', 'endsOn'].map((field) => ({ field, url, quote })),
          auditInputs: { merchantUrl: url, upstreamText: '', notes: [], dropped: 0 },
          shadowDecision: {
            action: 'manual_review',
            score: 92,
            summary: 'needs price',
            issues: [],
          },
          reason: 'extend',
          dedupeKey: `${prefix}-deadline-update`,
        });
        if (!id) throw new Error('no proposal');
        const oneTimePrice = 'HTML <s> | Sale price: $15.20 | Original price: $19 | once';
        const page = {
          ...(await ctx.fetcher.page(url)),
          oneTimePrice,
          text: [oneTimePrice, quote, 'Pay once, free updates, no renewal'].join('\n'),
        };
        const c: Ctx = {
          ...ctx,
          db: Object.assign(tx, { $client: db.$client }),
          job: 'refresh-deadlines',
          ids: [id],
          stats: {},
          config: loadConfig({ AUTO_APPROVE_UPDATE: 'true' }),
          fetcher: { ...ctx.fetcher, page: async () => page },
        };
        const read = async () => (await tx.select().from(proposals).where(eq(proposals.id, id)))[0];
        const before = await read();
        await refreshBundles({ ...c, dryRun: true });
        expect(c.stats['shadow:auto_approve']).toBe(1);
        await refreshBundles({ ...c, config: loadConfig({ AUTO_APPROVE_CREATE: 'true' }) });
        for (const bad of [
          { url: 'https://other.example/' },
          { text: page.text.replace(quote, 'Expired') },
          {
            oneTimePrice: oneTimePrice.replace('15.20', '16.20'),
            text: page.text.replace('15.20', '16.20'),
          },
        ]) {
          await refreshBundles({
            ...c,
            fetcher: { ...c.fetcher, page: async () => ({ ...page, ...bad }) },
          });
        }
        expect(await read()).toEqual(before);
        await refreshBundles(c);
        expect(await read()).toMatchObject({
          status: 'approved',
          reviewedBy: 'ai',
          snapshotId: snap.id,
          shadowDecision: { supplement: { previousDecision: before?.shadowDecision } },
          approvedPayload: { deal: { endsOn, verified: true } },
        });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('refreshes only an exact pending tier and keeps both snapshots through pruning', async () => {
    const rollback = new Error('rollback refreshed bundle');
    await expect(
      db.transaction(async (tx) => {
        const url = `https://www.humblebundle.com/books/${prefix}`;
        const startDate = '2020-01-01T00:00:00.000Z';
        const endDate = '2099-01-01T00:00:00.000Z';
        const tier = { title: prefix, amount: 5, items: ['Book A', 'Book B'], startDate, endDate };
        const text = [
          tierQuote(tier),
          `bundlePage: startDate=${startDate} endDate=${endDate}`,
          '2 items for $5.00',
        ].join('\n');
        const page = {
          text,
          tier,
          url,
          status: 200,
          title: prefix,
          error: null,
          hash: prefix,
          icons: [],
        };
        const deal = dealSchema.parse({
          plan: { zh: '2 项内容', en: '2 items' },
          terms: { zh: '入门档', en: 'Entry tier' },
          offerType: 'bundle',
          benefitSummary: { zh: '支付 $5 可获得 2 项内容：Book A 和 Book B。', en: '' },
          priceAmount: 5,
          originalAmount: null,
          currency: 'USD',
          billing: 'other',
          discountPercent: null,
          discountAmount: null,
          code: null,
          noCode: false,
          startsOn: '2020-01-01',
          endsOn: '2099-01-01',
          startsAt: startDate,
          endsAt: endDate,
          dateZone: null,
          observedLiveOn: null,
          oneTime: false,
          existingUsers: false,
          renewal: null,
          eligibility: null,
          cardNote: null,
          merchantUrl: url,
          sourceUrl: url,
          verified: false,
          checkedOn: calendarDay(new Date()),
        });
        const [snapshot] = await tx
          .insert(pageSnapshots)
          .values({ url, httpStatus: 200, text: 'original' })
          .returning();
        if (!snapshot) throw new Error('missing snapshot');
        const id = await fileProposal(tx, {
          kind: 'create',
          snapshotId: snapshot.id,
          sourceRef: url,
          dedupeKey: `${prefix}:refresh`,
          payload: {
            event: prefix,
            product: {
              slug: `${prefix}-books`,
              name: prefix,
              category: 'developer',
              summary: { zh: '技术书', en: 'Books' },
              logoPath: null,
              website: null,
            },
            deal,
          },
          reason: 'refresh fixture',
          confidence: 0.75,
          evidence: [],
          auditInputs: {
            merchantUrl: url,
            upstreamText: '',
            notes: ['商家域名尚未经独立确认'],
            dropped: 0,
          },
          shadowDecision: { action: 'manual_review', issues: [], summary: 'previous', score: 80 },
        });
        if (!id) throw new Error('missing test proposal');
        const c: Ctx = {
          ...ctx,
          ids: [id],
          stats: {},
          db: Object.assign(tx, { $client: db.$client }),
          config: { ...ctx.config, auto: { ...ctx.config.auto, create: true } },
          fetcher: { ...ctx.fetcher, page: async () => page },
        };
        const read = async () => (await tx.select().from(proposals).where(eq(proposals.id, id)))[0];
        const before = await read();
        await refreshBundles({ ...c, dryRun: true });
        expect(c.stats['shadow:auto_approve']).toBe(1);
        await refreshBundles({ ...c, config: loadConfig({}) });
        await refreshBundles({
          ...c,
          fetcher: {
            ...c.fetcher,
            page: async () => ({
              ...page,
              text: text.replace('2 items for $5.00', '2 items for $50.00'),
            }),
          },
        });
        expect(await read()).toEqual(before);
        await refreshBundles(c);
        expect(c.stats.autoApproved).toBe(1);
        const approved = await read();
        expect(approved).toMatchObject({
          status: 'approved',
          reviewedBy: 'ai',
          snapshotId: snapshot.id,
          evidence: [],
          shadowDecision: {
            verified: true,
            supplement: { previousDecision: before?.shadowDecision, confidence: 0.9 },
          },
        });
        if (!before?.payload || !before.auditInputs) throw new Error('fixture missing');
        const { payload, auditInputs } = before;
        const revisionSource = async (offerKey: string) => {
          const original = await fileProposal(tx, {
            kind: 'create',
            snapshotId: snapshot.id,
            sourceRef: url,
            dedupeKey: `${prefix}:revise:${offerKey}`,
            payload: {
              ...payload,
              deal: { ...deal, offerKey, benefitSummary: { zh: '两本书', en: '' } },
            },
            reason: 'needs a full list',
            confidence: 0.75,
            auditInputs: { ...auditInputs, upstreamText: '该档完整清单：Book A；Book B' },
            shadowDecision: before.shadowDecision,
          });
          if (!original) throw new Error('missing original');
          return original;
        };
        const source = await revisionSource('new-tier');
        const revise: Ctx = {
          ...c,
          job: 'revise-pending',
          ids: [source],
          stats: {},
          config: { ...c.config, auto: { ...c.config.auto, reject: true } },
        };
        const getRevision = async (id: number) =>
          (
            await tx
              .select()
              .from(proposals)
              .where(eq(proposals.dedupeKey, `revision:${id}`))
          )[0];
        await expect(refreshBundles({ ...revise, config: c.config })).rejects.toThrow(
          'AUTO_REJECT_ENABLED',
        );
        await refreshBundles({ ...revise, dryRun: true });
        expect(revise.stats['shadow:auto_approve']).toBe(1);
        await refreshBundles({
          ...revise,
          fetcher: {
            ...c.fetcher,
            page: async () => ({ ...page, tier: { ...tier, items: ['Changed', 'Book B'] } }),
          },
        });
        expect(await getRevision(source)).toBeUndefined();
        await refreshBundles(revise);
        expect(await getRevision(source)).toMatchObject({
          status: 'approved',
          reviewedBy: 'ai',
          reviewEdited: false,
          payload: {
            deal: { benefitSummary: { zh: '支付 $5 可获得 2 项内容：Book A、Book B。' } },
          },
          approvedPayload: { deal: { verified: true } },
        });
        const original = async (id: number) =>
          (await tx.select().from(proposals).where(eq(proposals.id, id)))[0];
        expect(await original(source)).toMatchObject({
          status: 'rejected',
          snapshotId: snapshot.id,
          payload: { deal: { benefitSummary: { zh: '两本书' } } },
          shadowDecision: { previousDecision: before.shadowDecision },
        });
        const conflict = await revisionSource(deal.offerKey);
        await refreshBundles({ ...revise, ids: [conflict] });
        expect(revise.stats.errors).toBe(1);
        expect(await getRevision(conflict)).toBeUndefined();
        expect((await original(conflict))?.status).toBe('pending');
        const second = approved?.shadowDecision?.supplement?.snapshotId;
        if (!second) throw new Error('missing supplemental snapshot');
        await tx
          .update(pageSnapshots)
          .set({ fetchedAt: new Date(0) })
          .where(inArray(pageSnapshots.id, [snapshot.id, second]));
        await tx.insert(pageSnapshots).values({ url, httpStatus: 200, text: 'newer' });
        await pruneSnapshots(tx);
        expect(
          (
            await tx
              .select()
              .from(pageSnapshots)
              .where(inArray(pageSnapshots.id, [snapshot.id, second]))
          ).map((r) => r.text),
        ).toEqual(expect.arrayContaining(['original', text]));
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it.each([
    { scenario: 'removes the legacy merchant note', dropped: 0, confidence: 0.45, expected: 0.8 },
    {
      scenario: 'restores the penalty for two dropped quotes',
      dropped: 2,
      confidence: 0.72,
      expected: 0.92,
    },
    { scenario: 'restores a low score only once', dropped: 1, confidence: 0.4, expected: 0.5 },
    {
      scenario: 'preserves an already waived penalty',
      dropped: 2,
      confidence: 0.72,
      expected: 0.72,
      waived: true,
    },
  ])('re-audits a pending curated proposal and $scenario', async (scenario) => {
    const { dropped, confidence, expected, waived } = scenario;
    const rollback = new Error('rollback reviewPending fixture');
    await expect(
      db.transaction(async (tx) => {
        const slug = `${prefix}-legacy-curated`;
        const merchantUrl = `https://legacy.${host}/deal`;
        const sourceRef = `https://github.com/${UPSTREAM_REPO}/blob/abc/README.md#L42`;
        const evidence = (
          [
            ['discountPercent', '50% off'],
            ['code', 'Use code LEGACY50'],
            ['product.name', slug],
            ['product.summary', 'Developer productivity tools'],
            ['plan', 'Professional plan'],
            ['terms', 'Black Friday offer'],
            ['howToClaim', 'Enter the coupon at checkout'],
            ['eligibility', 'Available worldwide'],
          ] as const
        )
          .slice(0, dropped ? 8 : 2)
          .map(([field, quote]) => ({ field, quote, url: sourceRef }));
        const deal = dealSchema.parse({
          plan: { zh: '专业版', en: 'Pro' },
          priceAmount: null,
          originalAmount: null,
          currency: null,
          billing: 'other',
          discountPercent: 50,
          discountAmount: null,
          code: 'LEGACY50',
          noCode: false,
          startsOn: null,
          endsOn: null,
          startsAt: null,
          endsAt: null,
          dateZone: null,
          observedLiveOn: null,
          oneTime: false,
          existingUsers: false,
          terms: { zh: '使用优惠码 LEGACY50。', en: 'Use code LEGACY50.' },
          renewal: null,
          eligibility: null,
          cardNote: null,
          merchantUrl,
          sourceUrl: sourceRef,
          verified: false,
          checkedOn: calendarDay(new Date()),
        });
        deal.offerKey = offerKeyFor(deal);
        const [snapshot] = await tx
          .insert(pageSnapshots)
          .values({ url: merchantUrl, httpStatus: 403, error: 'http-403', text: null })
          .returning({ id: pageSnapshots.id });
        const id = await fileProposal(tx, {
          kind: 'create',
          snapshotId: snapshot?.id ?? null,
          payload: {
            product: {
              slug,
              name: slug,
              category: 'developer',
              website: `https://legacy.${host}`,
              logoPath: null,
              summary: { zh: '开发效率工具', en: 'Dev productivity tool' },
            },
            event: prefix,
            deal,
          },
          evidence,
          confidence,
          auditInputs: {
            merchantUrl,
            upstreamText: evidence.map((e) => e.quote).join('\n'),
            dropped,
            notes: dropped ? [] : ['商家域名尚未经独立确认'],
            ...(dropped ? { sourceTrust: 'curated' as const } : {}),
            ...(waived ? { dropPenaltyWaived: true } : {}),
          },
          reason: 'legacy curated fixture',
          sourceRef,
          dedupeKey: `${slug}:create`,
        });
        if (id === null) throw new Error('missing legacy proposal fixture');

        const testCtx: Ctx = {
          ...ctx,
          db: Object.assign(tx, { $client: db.$client }),
          stats: {},
        };
        const readProposal = async () =>
          (await tx.select().from(proposals).where(eq(proposals.id, id)))[0];
        if (!dropped) {
          // An unmarked proposal filed after sourceTrust shipped is not upgraded by its link alone.
          await reviewPending(testCtx);
          expect((await readProposal())?.auditInputs).not.toHaveProperty('sourceTrust');
          await tx
            .update(proposals)
            .set({ createdAt: new Date('2026-11-20T00:00:00Z') })
            .where(eq(proposals.id, id));
        }
        await reviewPending(testCtx);
        expect(await readProposal()).toMatchObject({
          status: 'pending',
          confidence: expected,
          auditInputs: { sourceTrust: 'curated', dropped, notes: [] },
        });

        await reviewPending({
          ...testCtx,
          config: { ...ctx.config, auto: { ...ctx.config.auto, create: true } },
        });
        const updated = await readProposal();
        expect(updated?.confidence).toBe(expected);
        const published = await listDeals(testCtx.db, { productSlug: slug });
        if (expected >= 0.8) {
          expect(updated).toMatchObject({
            status: 'approved',
            reviewedBy: 'ai',
            shadowDecision: { action: 'auto_approve', verified: false, issues: [] },
          });
          expect(published).toMatchObject([{ verified: false }]);
        } else {
          expect(updated).toMatchObject({
            status: 'pending',
            shadowDecision: { action: 'manual_review' },
          });
          expect(published).toHaveLength(0);
        }
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
});
