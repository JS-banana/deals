import { randomUUID } from 'node:crypto';
import { dealSchema } from '@deals/core';
import {
  approveProposal,
  createDb,
  dealColumns,
  deals,
  eq,
  events,
  listEvents,
  pageSnapshots,
  priceObservations,
  products,
  proposals,
  translations,
  updateObservations,
} from '@deals/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { classifyUpdates } from './preview-updates.ts';
import { checkDeal } from './recheck.ts';
import { reviewProposal } from './review-proposal.ts';
import { type Ctx, loadConfig } from './runtime.ts';
import { sourceHash } from './translate.ts';
import { provenUpdate, type RecheckDraft, repeatRequest } from './update-observations.ts';

const quote =
  'You can also choose how often your subscription is renewed: once a month or once a year.';
const wordings = [
  { zh: '订阅按月或按年续订。', en: 'The subscription renews monthly or annually.' },
  {
    zh: '订阅按所选周期每月或每年续订。',
    en: 'The subscription renews monthly or annually, depending on the selected billing period.',
  },
  {
    zh: '订阅可选择每月或每年续订。',
    en: 'Choose whether to renew your subscription monthly or annually.',
  },
];
const slug = `obs-${randomUUID()}`;
const url = `https://${slug}.example/plans`;
const product = {
  slug,
  name: slug,
  website: url,
  logoPath: null,
  category: 'utilities' as const,
  summary: { zh: '工具', en: 'Tool' },
};
const deal = dealSchema.parse({
  plan: { zh: '个人', en: 'Personal' },
  billing: 'year',
  priceAmount: 40,
  originalAmount: 99,
  currency: 'USD',
  discountPercent: null,
  discountAmount: null,
  code: null,
  noCode: false,
  startsOn: null,
  endsOn: null,
  startsAt: null,
  endsAt: null,
  dateZone: null,
  observedLiveOn: null,
  oneTime: false,
  existingUsers: false,
  terms: { zh: '条款', en: 'Terms' },
  renewal: null,
  eligibility: null,
  cardNote: null,
  merchantUrl: url,
  sourceUrl: null,
  verified: false,
  checkedOn: '2026-12-23',
});
function need<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing fixture');
  return value;
}
const draft = (variant = 0): RecheckDraft => ({
  sourceRef: url,
  confidence: 0.97,
  payload: {
    product,
    event: slug,
    deal: { ...deal, renewal: need(wordings[variant]), checkedOn: '2026-12-24' },
  },
  changes: [
    { field: 'renewal', before: null, after: wordings[variant] },
    { field: 'checkedOn', before: deal.checkedOn, after: '2026-12-24' },
  ],
  evidence: [{ field: 'renewal', quote, url }],
  auditInputs: { merchantUrl: url, dropped: 0, notes: [], upstreamText: '' },
  shadowDecision: {
    action: 'manual_review',
    score: 100,
    issues: ['missing existingUsers'],
    summary: 'manual',
  },
});
const snapshot = {
  url,
  contentHash: 'fixture',
  text: `Personal and Team plan options. ${quote}`,
  error: null,
  httpStatus: 200,
};

it('matches the three bilingual #986 diffs with unchanged scoped evidence, not arbitrary paraphrases', () => {
  expect(new Set(wordings.map((_, i) => provenUpdate(draft(i), snapshot))).size).toBe(1);
  const stored = draft();
  stored.confidence = Math.fround(0.97);
  expect(provenUpdate(stored, snapshot)).toBe(provenUpdate(draft(), snapshot));
  const id = provenUpdate(draft(), snapshot);
  expect(id).not.toBe(null);
  for (const text of [
    'Renews for $99',
    'Renews for $129',
    'Renews automatically',
    'Does not renew automatically',
    'Existing users only',
    'New users only',
  ]) {
    const d = draft();
    d.payload.deal.renewal = { zh: '续费', en: text };
    need(d.changes[0]).after = d.payload.deal.renewal;
    expect(provenUpdate(d, snapshot)).not.toBe(id);
  }
  const separate = new Set(
    ['$99', '$129', 'auto renewal', 'no auto renewal', 'new users', 'existing users'].map(
      (term) => {
        const d = draft();
        d.payload.deal.renewal = { zh: term, en: term };
        need(d.changes[0]).after = d.payload.deal.renewal;
        return provenUpdate(d, snapshot);
      },
    ),
  );
  expect(separate.size).toBe(6);
  for (const first of ['Enterprise plan. ', 'Personal plan; no annual subscription. '])
    expect(provenUpdate(draft(), { ...snapshot, text: first + quote })).not.toBe(id);
  expect(provenUpdate(draft(), { ...snapshot, text: 'The renewal evidence is gone.' })).toBe(null);
  expect(provenUpdate(draft(), { ...snapshot, text: `${quote} ${quote}` })).toBe(null);
  expect(provenUpdate(draft(), { ...snapshot, httpStatus: 503 })).toBe(null);
  for (const edit of [
    (d: RecheckDraft) => {
      d.payload.deal.priceAmount = 129;
    },
    (d: RecheckDraft) => {
      d.payload.deal.plan.en = 'Team';
    },
    (d: RecheckDraft) => {
      d.payload.event = 'new-event';
    },
    (d: RecheckDraft) => {
      d.shadowDecision.issues = ['new issue'];
    },
    (d: RecheckDraft) => {
      d.confidence = 0.94;
    },
    (d: RecheckDraft) => {
      d.shadowDecision.summary = 'Additional plan scope warning';
    },
    (d: RecheckDraft) => {
      d.evidence.push({ field: 'terms', quote: 'Personal and Team plan options.', url });
    },
    (d: RecheckDraft) => {
      d.auditInputs.notes = ['new restriction'];
    },
  ]) {
    const d = draft();
    edit(d);
    expect(provenUpdate(d, snapshot)).not.toBe(id);
  }
});

it('keeps separate audit scores and summaries without duplicating the same blocked request', () => {
  const first = draft(),
    second = draft(1);
  first.shadowDecision.issues = ['条款变更需人工核对：renewal'];
  second.shadowDecision = { ...first.shadowDecision, score: 89, summary: 'another explanation' };
  second.confidence = 0.86;
  const key = repeatRequest(first, snapshot);
  expect(key).not.toBeNull();
  expect(repeatRequest(second, snapshot)).toBe(key);
  expect(provenUpdate(first, snapshot)).not.toBe(provenUpdate(second, snapshot));
  expect(repeatRequest(second, { ...snapshot, text: `Team. ${snapshot.text}` })).not.toBe(key);
  second.shadowDecision.issues.push('价格不一致');
  expect(repeatRequest(second, snapshot)).toBeNull();
});

const connection = process.env.REVIEW_TEST_DATABASE_URL;
describe.skipIf(!connection)('recheck observation ledger with PostgreSQL', () => {
  let db: ReturnType<typeof createDb>;
  let view: Parameters<typeof checkDeal>[1];
  const privateDate = new Date(Date.now() - 45 * 86400000);
  beforeAll(async () => {
    db = createDb(connection);
    const [p] = await db.insert(products).values(product).returning();
    const [e] = await db
      .insert(events)
      .values({
        slug,
        name: { zh: '活动', en: 'Test' },
        tagline: { zh: '测试', en: 'Test' },
        kind: 'evergreen',
      })
      .returning();
    if (!p || !e) throw new Error('missing fixture references');
    const [row] = await db
      .insert(deals)
      .values({ ...dealColumns(deal), productId: p.id, eventId: e.id, status: 'published' })
      .returning();
    if (!row) throw new Error('missing fixture deal');
    view = {
      ...deal,
      id: row.id,
      rank: 1000,
      status: 'published',
      product: { ...product, id: p.id },
      event: { id: e.id, slug, kind: 'evergreen', name: e.name },
    };
    // A local TM fixture keeps network use at zero; never overwrite somebody else's translation.
    await db
      .insert(translations)
      .values(
        wordings.map((w) => ({
          sourceHash: sourceHash(w.zh),
          sourceText: w.zh,
          targetText: w.en,
          model: slug,
          promptVersion: 'test',
          glossaryVersion: 'test',
          score: 100,
        })),
      )
      .onConflictDoNothing();
  });
  afterAll(async () => {
    try {
      await db.delete(products).where(eq(products.slug, slug));
      await db.delete(events).where(eq(events.slug, slug));
      await db.delete(pageSnapshots).where(eq(pageSnapshots.url, url));
      await db.delete(translations).where(eq(translations.model, slug));
    } finally {
      await db.$client.end();
    }
  });
  it('accepts a compact no-change response without translating or auditing it', async () => {
    const unexpected = vi.fn(async () => {
      throw new Error('unexpected downstream call');
    });
    const ctx: Ctx = {
      job: 'recheck',
      db,
      dryRun: true,
      stats: {},
      config: loadConfig({}),
      log: () => {},
      signal: new AbortController().signal,
      fetcher: {
        raw: unexpected,
        page: async () => ({
          url,
          status: 200,
          title: 'page',
          text: quote,
          error: null,
          hash: 'fresh',
          icons: [],
        }),
      },
      extractLlm: {
        json: async (request) => request.parse({ offerStillValid: true, deal: {}, evidence: [] }),
      },
      translateLlm: { json: unexpected },
      reviewLlm: { json: unexpected },
    };
    await checkDeal(ctx, view, true, await listEvents(db));
    expect(ctx.stats).toMatchObject({ changed: 1, noOfferChange: 1, observations: 1 });
    expect(unexpected).not.toHaveBeenCalled();
  });
  it('preserves the original transition idempotency key for automatic rejection', async () => {
    const pageText = `20% off\n${quote}`;
    const [snap] = await db
      .insert(pageSnapshots)
      .values({ ...snapshot, text: pageText })
      .returning();
    if (!snap) throw new Error('missing snapshot');
    // Use a scalar transition: merged #41 requires manual review for contract rewrites.
    const d = draft();
    const candidate = {
      ...d,
      payload: {
        ...d.payload,
        deal: {
          ...d.payload.deal,
          billing: 'other' as const,
          existingUsers: false,
          priceAmount: null,
          originalAmount: null,
          currency: null,
          discountPercent: 20,
          renewal: null,
        },
      },
      changes: [{ field: 'discountPercent', before: null, after: 20 }],
      evidence: [{ field: 'discountPercent', quote: '20% off', url }],
      dealId: view.id,
      kind: 'update' as const,
      reason: 'test',
      snapshotId: snap.id,
      dedupeKey: `transition:${slug}`,
      confidence: 0.97,
    };
    let calls = 0;
    const unexpected = async () => {
      throw new Error('unexpected IO in review fixture');
    };
    const ctx: Ctx = {
      db,
      extractLlm: { json: unexpected },
      translateLlm: { json: unexpected },
      fetcher: { page: unexpected, raw: unexpected },
      dryRun: false,
      job: 'recheck',
      stats: {},
      config: loadConfig({ AUTO_REJECT_ENABLED: 'true' }),
      log: () => {},
      signal: new AbortController().signal,
      reviewLlm: {
        json: async (r) =>
          r.parse({
            verdict: 'reject',
            score: 10,
            dims: { accuracy: 10, billingAndTerms: 10, relevance: 10, copyQuality: 10 },
            issues: [],
            summary: `Reject assessment ${++calls}`,
          }),
      },
    };
    const first = await reviewProposal(ctx, candidate, pageText, 'recheck-update');
    const second = await reviewProposal(ctx, candidate, pageText, 'recheck-update');
    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(calls).toBe(2);
    const [row] = await db
      .select()
      .from(proposals)
      .where(eq(proposals.dedupeKey, candidate.dedupeKey));
    expect(row?.status).toBe('rejected');
    if (row) await db.delete(proposals).where(eq(proposals.id, row.id));
    const held = { ...candidate, dedupeKey: `held:${slug}` };
    ctx.config = loadConfig({});
    ctx.reviewLlm = {
      json: async (r) =>
        r.parse({
          verdict: 'approve',
          score: 98,
          dims: { accuracy: 98, billingAndTerms: 98, relevance: 98, copyQuality: 98 },
          issues: [],
          summary: 'Approve',
        }),
    };
    expect(await reviewProposal(ctx, held, pageText, 'recheck-update')).toBe(true);
    expect(await reviewProposal(ctx, held, pageText, 'recheck-update')).toBe(false);
    const [shadow] = await db
      .select()
      .from(proposals)
      .where(eq(proposals.dedupeKey, held.dedupeKey));
    expect(shadow).toMatchObject({ status: 'pending', shadowDecision: { action: 'auto_approve' } });
    if (shadow) await db.delete(proposals).where(eq(proposals.id, shadow.id));
  });
  it('three concurrently audited merchant observations produce one pending decision, failures and conflicts stay separate', async () => {
    const audits = vi.fn();
    const check = async (i: number, failed = false) => {
      const text = `${'x'.repeat(350)}\n${snapshot.text}\n${'y'.repeat(350)}\nFooter ${i}`;
      const ctx: Ctx = {
        db,
        dryRun: false,
        job: 'recheck',
        stats: {},
        log: () => {},
        signal: new AbortController().signal,
        config: loadConfig({}),
        fetcher: {
          raw: async () => {
            throw new Error('unexpected raw');
          },
          page: async () => ({
            url,
            status: failed ? 503 : 200,
            title: 'Test',
            text,
            hash: failed ? null : `hash-${i}`,
            error: failed ? 'network' : null,
            icons: [],
          }),
        },
        extractLlm: {
          json: async (r) =>
            r.parse({
              offerStillValid: true,
              confidence: 0.97,
              deal: { renewal: need(wordings[i % 3]).zh },
              evidence: [{ field: 'renewal', quote }],
            }),
        },
        translateLlm: {
          json: async () => {
            throw new Error('translation should use memory');
          },
        },
        reviewLlm: {
          json: async (r) => {
            audits();
            return r.parse({
              verdict: 'review',
              score: 100,
              dims: { accuracy: 100, billingAndTerms: 100, relevance: 100, copyQuality: 100 },
              issues: [],
              summary: 'review',
            });
          },
        },
      };
      await checkDeal(ctx, view, true, await listEvents(db));
      return ctx.stats;
    };
    const stats = await Promise.all([check(0), check(1), check(2)]);
    const queue = () => db.select().from(proposals).where(eq(proposals.dealId, view.id));
    const [original] = await queue();
    expect(await queue()).toHaveLength(1);
    if (!original) throw new Error('missing canonical draft');
    expect(original.status).toBe('pending');
    expect(audits).toHaveBeenCalledTimes(3);
    expect(stats.filter((s) => s.repeatUpdateObservations === 1)).toHaveLength(2);
    const [snap] = await db
      .select()
      .from(pageSnapshots)
      .where(eq(pageSnapshots.id, need(original.snapshotId ?? undefined)));
    if (!snap) throw new Error('missing fixture snapshot');
    const entry = { p: original, snapshot: snap };
    const target = { deal, product, event: slug, published: true };
    const next = { ...original, id: original.id + 1 };
    expect(
      classifyUpdates([entry, { p: next, snapshot: snap }], target, new Date()).equivalent,
    ).toHaveLength(1);
    const altered = { ...next, confidence: 0.91 };
    const partial = classifyUpdates([entry, { p: altered, snapshot: snap }], target, new Date());
    expect(partial.matchingFieldFacts).toHaveLength(1);
    expect(partial.equivalent).toHaveLength(0);
    const receipts = () =>
      db.select().from(updateObservations).where(eq(updateObservations.proposalId, original.id));
    expect(await receipts()).toHaveLength(2);
    expect(
      new Set([original.snapshotId, ...(await receipts()).map((o) => o.snapshotId)]).size,
    ).toBe(3);
    expect(
      await db.select().from(priceObservations).where(eq(priceObservations.dealId, view.id)),
    ).toHaveLength(3);
    const exact = await check(0);
    expect(exact.repeatUpdateObservations).toBe(1);
    expect(await receipts()).toHaveLength(3);
    await check(7, true);
    expect(audits).toHaveBeenCalledTimes(4);
    expect(await queue()).toHaveLength(1);
    // A price edit between capture and persistence invalidates reuse even if the reviewer agrees.
    await db.update(deals).set({ priceAmount: 79 }).where(eq(deals.id, view.id));
    await check(4);
    expect(await queue()).toHaveLength(2);
    expect(await receipts()).toHaveLength(3);
    // An overlapping published change must not be overwritten by approval of the stale original.
    await db
      .update(deals)
      .set({ renewal: { zh: '不得自动续订', en: 'No auto-renewal' } })
      .where(eq(deals.id, view.id));
    expect((await approveProposal(db, original.id)).conflict).toBeTruthy();
    expect((await db.select().from(deals).where(eq(deals.id, view.id)))[0]?.renewal?.en).toBe(
      'No auto-renewal',
    );
    await db.update(deals).set({ priceAmount: 40, renewal: null }).where(eq(deals.id, view.id));
    expect((await approveProposal(db, original.id)).conflict).toBe(null);
    const countAfterApproval = (await receipts()).length;
    await check(5);
    expect(await receipts()).toHaveLength(countAfterApproval);
    expect((await queue()).find((p) => p.id === original.id)?.status).toBe('approved');
    // Keep another newer snapshot for the URL so the receipt must be what protects its body.
    await db
      .update(pageSnapshots)
      .set({ fetchedAt: privateDate })
      .where(eq(pageSnapshots.url, url));
    await db.insert(pageSnapshots).values({ url, text: 'latest' });
    const { pruneSnapshots } = await import('./prune.ts');
    const rollback = new Error('rollback prune');
    await expect(
      db.transaction(async (tx) => {
        await pruneSnapshots(tx);
        for (const o of await receipts())
          expect(
            (await tx.select().from(pageSnapshots).where(eq(pageSnapshots.id, o.snapshotId)))[0]
              ?.text,
          ).toContain(quote);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
});
