import { randomUUID } from 'node:crypto';
import { type Deal, dealSchema, type Product } from '@deals/core';
import {
  approveProposal,
  createDb,
  dealColumns,
  eq,
  events,
  fileProposal,
  listDeals,
  pageSnapshots,
  proposals,
} from '@deals/db';
import { describe, expect, it, vi } from 'vitest';
import { missingScopedClaims } from './agent-evidence.ts';
import { withdrawnUpdate } from './close-stale.ts';
import { readBlocks } from './evidence-blocks.ts';
import { extractPage, type Page } from './fetcher.ts';
import { bindPrices, boundField, includesFirstTerm } from './offer-facts.ts';
import { registryPublisher, verifiedOrganization } from './publisher.ts';
import { cadenceQuote, confirmedCadence } from './renewal-choice.ts';
import { resolvePending } from './resolve-pending.ts';
import { type Ctx, loadConfig } from './runtime.ts';
import { visibleDeadline } from './sale-window.ts';
import { sha256 } from './util.ts';
import { missingMerchantEvidence } from './verify.ts';

const url = 'https://brand.example/pricing';
const loc = (zh: string, en = zh) => ({ zh, en });
const product: Product = {
  name: 'Brand',
  slug: 'brand',
  summary: loc('工具', 'Tool'),
  category: 'utilities',
  logoPath: null,
  website: 'https://brand.example',
};
const base = dealSchema.parse({
  plan: loc('Pro · 年付', 'Pro · yearly'),
  terms: loc('限个人', 'Personal'),
  oneTime: false,
  priceAmount: 120,
  originalAmount: 240,
  discountAmount: null,
  discountPercent: 50,
  currency: 'USD',
  billing: 'year',
  code: null,
  noCode: false,
  startsOn: null,
  endsOn: null,
  startsAt: null,
  endsAt: null,
  dateZone: null,
  observedLiveOn: null,
  existingUsers: false,
  eligibility: null,
  renewal: null,
  cardNote: null,
  merchantUrl: url,
  sourceUrl: url,
  checkedOn: '2026-12-01',
  verified: true,
});
function page(html: string): Page {
  const text = extractPage(html, url).text;
  return {
    title: 'Brand Pro',
    url,
    text,
    status: 200,
    error: null,
    icons: [],
    hash: sha256(text),
    structure: readBlocks(html),
  };
}
const panel =
  '<div><h2>Pro</h2><p>50% off</p><p>For one person</p><p>Was $20 per month. Now $10/mo</p><p>$120 billed annually, was $240</p></div>';
const annual = page(panel);
describe('merchant-independent price attribution', () => {
  it('checks both annual totals and distinguishes monthly equivalents', () => {
    const binding = bindPrices(base, annual, 'Pro');
    expect(binding?.kind).toBe('annual');
    if (!binding) throw Error('binding');
    const claim = { quote: binding.quote, url, field: 'priceAmount' };
    expect(boundField(base, claim, annual.text, binding)).toBe(true);
    expect(boundField(base, claim, `${annual.text} expired`, binding)).toBe(false);
    expect(boundField({ ...base, priceAmount: 10 }, claim, annual.text, binding)).toBe(false);
    expect(boundField(base, { ...claim, url: 'https://other.example' }, annual.text, binding)).toBe(
      false,
    );
    expect(
      bindPrices({ ...base, priceAmount: 10, originalAmount: 20 }, annual, 'Pro'),
    ).toBeUndefined();
  });
  it.each([
    ['cross-card', panel.replace('</h2>', '</h2></div><div>')],
    ['wrong tier', panel.replace('Pro', 'Pro Max')],
    ['conflicting monthly rate', panel.replace('$10/mo', '$15/mo')],
    ['duplicate title', panel + panel],
    ['unrelated currency', `${panel}<div>CAD</div>`],
    ['cross heading', panel.replace('For one person', '<h3>For one person</h3>')],
    ['struck sale', panel.replace('$120', '<s>$120</s>')],
    ['digits across tags', panel.replace('$120', '<b>$12</b>0')],
  ])('refuses %s', (_, html) => expect(bindPrices(base, page(html), 'Pro')).toBeUndefined());
  it('uses only a complete named monthly rate pair', () => {
    const html = '<div><p>Pro</p><p>$120/mo</p><p>was $240 a month</p></div>';
    expect(bindPrices({ ...base, billing: 'month' }, page(html), 'Pro')?.kind).toBe('monthly');
    expect(bindPrices(base, page(html), 'Pro')).toBeUndefined();
    expect(
      bindPrices({ ...base, billing: 'month' }, page(html.replace('$120/mo', '$120/yr')), 'Pro'),
    ).toBeUndefined();
  });
  it('requires the first-term price, struck list, coupon and renewal to be scoped to one block', () => {
    const d: Deal = { ...base, billing: 'first_year', code: 'YEAR', discountAmount: 120 };
    const html =
      '<p>Prices in USD</p><article><span>YEAR</span><h2>Pro</h2><p>Service</p><div><strong>$120</strong> <span>/1st year</span> <span>Save $120</span></div><p>Standard annual <del>$240</del> · Renews at $240/yr</p></article>';
    const captured = page(html),
      binding = bindPrices(d, captured, 'Pro');
    expect(binding?.kind).toBe('intro');
    if (!binding) throw Error('binding');
    const evidence = ['priceAmount', 'originalAmount', 'discountAmount', 'billing'].map(
      (field) => ({ url, field, quote: binding.quote }),
    );
    expect(missingMerchantEvidence(d, [], evidence, captured, binding)).toEqual([
      'discountPercent',
      'code',
    ]);
    for (const bad of [
      html.replace('YEAR', 'OTHER'),
      html.replace('240/yr', '300/yr'),
      html.replace('Save $120', 'Save $50'),
      html.replace('USD', 'AUD'),
      html.replace('<strong>', '<s>').replace('</strong>', '</s>'),
      html.replace('</article>', '<div>Now $80</div></article>'),
    ]) {
      expect(bindPrices(d, page(bad), 'Pro')).toBeUndefined();
    }
  });
  it('ties the struck one-time pair to both device label and buy action', () => {
    const html =
      '<p>Family $120 for three computers. Prices in USD.</p><div><h2>Family · 3 Macs</h2><p><s>$240</s><b>$120</b>pay once</p><p>Save 50%</p><div>Buy Family</div></div>';
    const d: Deal = { ...base, billing: 'one_time', oneTime: true, plan: loc('Family · 3 Macs') };
    expect(bindPrices(d, page(html), 'Family · 3 Macs')?.kind).toBe('once');
    expect(
      bindPrices(d, page(html.replace('Buy Family', 'Buy Team')), 'Family · 3 Macs'),
    ).toBeUndefined();
  });
  it('scopes a common discount only to explicitly enumerated payment terms', () => {
    const d: Deal = { ...base, priceAmount: null, originalAmount: null, billing: 'first_year' };
    const q = 'Holiday Sale: 50% off your first month, first year or Lifetime. Ends December 31.';
    expect(includesFirstTerm(d, q)).toBe(true);
    for (const bad of [
      q.replace('50%', '25%'),
      q.replace('first year', 'second year'),
      `${q} Not for Pro.`,
      q.replace('Lifetime', 'Lifetime except Pro'),
    ])
      expect(includesFirstTerm(d, bad)).toBe(false);
  });
});

it('accepts an independent registry record, never a self-asserted link or lookalike', async () => {
  const badge =
    '<details class="js-dropdown-details"><summary title="Label: Verified">Verified</summary><p>We have verified that the organization <strong>Brand</strong> controls the domain:</p><ul><li><svg class="octicon-verified"></svg>brand.example</li></ul></details>';
  expect(verifiedOrganization(badge, 'brand', 'brand.example')).toBeTruthy();
  for (const bad of [
    badge.replace('brand.example', 'brand.example.invalid'),
    badge + badge,
    `<article>${badge}</article>`,
  ])
    expect(verifiedOrganization(bad, 'brand', 'brand.example')).toBeUndefined();
  const cask = {
    token: 'brand',
    tap: 'homebrew/cask',
    name: ['Brand'],
    homepage: product.website,
    disabled: false,
  };
  for (const item of [
    cask,
    { ...cask, name: ['Different'] },
    { ...cask, homepage: 'https://example.org' },
    { ...cask, tap: 'other/tap' },
    { ...cask, disabled: true },
  ]) {
    const result = await registryPublisher(
      product,
      annual,
      {
        raw: async (u) => ({
          url: u,
          status: 200,
          truncated: false,
          contentType: 'application/json',
          body: Buffer.from(JSON.stringify(item)),
        }),
      },
      new AbortController().signal,
    );
    expect(result?.method).toBe(item === cask ? 'cask' : undefined);
  }
});

const renewal = loc('订阅按月或按年续订。', 'The subscription renews monthly or annually.');
const observation = `Brand Pro includes a personal seat. ${cadenceQuote}`;
const patch = { field: 'renewal', before: null, after: renewal };
it('does not turn free-form terms, a prior contract or another product into an optional cadence', () => {
  const payload = { deal: { ...base, renewal }, product, event: 'current' };
  const check = (line: string, change: typeof patch = patch) =>
    confirmedCadence(payload, [change], [{ field: 'renewal', quote: cadenceQuote, url }], line);
  expect(check(observation)).toBe(true);
  for (const bad of [
    observation + observation,
    observation.replace('Pro', 'Team'),
    observation.replace('Pro', 'Prohibited'),
    `${observation} Except Pro.`,
    `${observation} Costs $99.`,
  ])
    expect(check(bad)).toBe(false);
  expect(check(observation, { ...patch, after: loc('每年自动续订。') })).toBe(false);
});

describe('same-page campaign scope', () => {
  const d: Deal = {
    ...base,
    billing: 'first_year',
    discountAmount: 120,
    code: 'SAVE12',
    renewal: loc('续费价格为每年 $240。', ''),
    startsOn: '2026-12-01',
    endsOn: '2026-12-31',
    eligibility: loc('仅限新订单', ''),
  };
  const offer = 'SAVE12 ($120 off annual) applies to the first billing term of new orders only.';
  const conditions = 'Each purchase uses the matching code (NEW30, SAVE12) for new orders in USD.';
  const limit = 'Limited to one use per customer per code and cannot apply to renewals.';
  const dates = 'The promotion runs December 1 through December 31, 2026.';
  const card =
    '<section><article><span>SAVE12</span><h2>Pro</h2><p>Includes ten seats</p><div><strong>$120</strong> <span>/1st year</span> <span>Save $120</span></div><p>Standard annual <del>$240</del> · Renews at $240/yr</p></article>';
  const source = `${card}<p>${offer}</p></section><section><p>${dates} It includes Pro at $120/1st yr.</p><p>${conditions} ${limit}</p></section>`;
  const gaps = (html: string) => {
    const capture = page(html);
    const binding = bindPrices(d, capture, 'Pro');
    const cite = (field: string, quote: string) => ({ field, quote, url });
    const evidence = [
      ...['priceAmount', 'originalAmount', 'discountAmount'].map((field) =>
        cite(field, binding?.quote ?? 'none'),
      ),
      cite('code', 'SAVE12 Pro'),
      cite('billing', offer),
      cite('eligibility', offer),
      cite('eligibility', limit),
      cite('renewal', 'Standard annual $240 · Renews at $240/yr'),
      cite('terms', 'Includes ten seats'),
      cite('terms', conditions),
      cite('terms', limit),
      cite('startsOn', dates),
      cite('endsOn', dates),
    ];
    return missingScopedClaims(d, evidence, 'Pro', 'Brand', capture, undefined, binding);
  };
  it('follows a code across two sections of the same capture while preserving the original dates', () => {
    expect(gaps(source)).toEqual(['discountPercent']);
  });
  it.each([
    ['different coupon', source.replace('NEW30, SAVE12', 'NEW30, TEAM'), 'terms'],
    ['other offer section', source.replace(offer, `</section><section>${offer}`), 'billing'],
    [
      'separate calendar',
      source.replace(
        'It includes Pro at $120/1st yr.</p>',
        'It includes Pro at $120/1st yr.</p></section><section>',
      ),
      'endsOn',
    ],
    ['two calendars', source.replace(dates, `${dates}</p><p>${dates}`), 'startsOn'],
    ['duplicate coupon', `${source}<article><h3>Team</h3><span>SAVE12</span></article>`, 'code'],
    ['foreign currency', source.replace('in USD', 'in CAD'), 'priceAmount'],
    ['wrong amount', source.replace('$120/1st yr', '$220/1st yr'), 'endsOn'],
    ['unrelated contract', source.replace('Renews at $240', 'Renews at $120'), 'renewal'],
  ])('does not apply %s', (_, html, field) => expect(gaps(html)).toContain(field));
});

const connection = process.env.REVIEW_TEST_DATABASE_URL;
it('uses the active promotion to disambiguate a visible date, without borrowing the banner clock', () => {
  const banner = 'Winter Sale: 50% off your first month or first year. Ends December 31.';
  const window =
    '<div data-sale-start="2026-12-15T00:00:00Z" data-sale-end="2027-01-01T00:00:00Z"></div>';
  const script =
    '<script>const startsAt = 1797984000000;const endsAt = 1798804800000; if(now >= startsAt && now < endsAt) document.documentElement.dataset.sale = "";</script>';
  const candidate = { ...base, priceAmount: null, originalAmount: null };
  const check = (html: string, line = banner, now = '2026-12-28') =>
    visibleDeadline(candidate, [line], readBlocks(html).calendar, new Date(now));
  for (const html of [window, script]) {
    expect(check(html)?.endsOn).toBe('2026-12-31');
    expect(check(html, banner.replace('31', '20'))).toBeUndefined();
    expect(check(html, banner, '2027-01-03')).toBeUndefined();
    expect(check(html, banner.replace('50%', '60%'))).toBeUndefined();
  }
  expect(check(window + script)).toBeUndefined();
  expect(check('<footer>© 2026</footer>')).toBeUndefined();
});
it('retires updates only against the exact withdrawn baseline with a later approved flag', () => {
  const target = {
    ...dealColumns(base),
    id: 1,
    productId: 1,
    eventId: 1,
    rank: 1000,
    status: 'hidden' as const,
    createdAt: new Date(1),
    updatedAt: new Date(3),
  };
  const payload = { product, event: 'winter', deal: base };
  const row: typeof proposals.$inferSelect = {
    id: 1,
    dealId: 1,
    kind: 'update',
    status: 'pending',
    createdAt: new Date(1),
    reviewedAt: null,
    reviewedBy: null,
    reviewNote: null,
    reviewEdited: null,
    approvedPayload: null,
    payload: { ...payload, deal: { ...base, renewal } },
    changes: [patch],
    sourceRef: url,
    snapshotId: 1,
    reason: 'test',
    auditInputs: null,
    confidence: 0.98,
    evidence: [],
    dedupeKey: 'update:1',
    shadowDecision: { action: 'manual_review', score: 93, summary: 'check', issues: [] },
  };
  const flag: typeof proposals.$inferSelect = {
    ...row,
    id: 3,
    kind: 'flag',
    status: 'approved',
    createdAt: new Date(2),
    reviewedAt: new Date(4),
    snapshotId: 2,
    payload,
    approvedPayload: payload,
    changes: [{ field: 'status', before: 'published', after: 'hidden' }],
  };
  expect(withdrawnUpdate(row, target, flag)).toBe(true);
  expect(withdrawnUpdate(row, { ...target, status: 'published' }, flag)).toBe(false);
  expect(withdrawnUpdate(row, { ...target, updatedAt: new Date(6) }, flag)).toBe(false);
  expect(withdrawnUpdate(row, target, { ...flag, status: 'pending' })).toBe(false);
  expect(withdrawnUpdate(row, target, { ...flag, id: 1 })).toBe(false);
  expect(withdrawnUpdate({ ...row, changes: [{ ...patch, before: renewal }] }, target, flag)).toBe(
    false,
  );
  expect(withdrawnUpdate({ ...row, reviewNote: 'hold' }, target, flag)).toBe(false);
});
it.skipIf(!connection)(
  'rechecks a typed claim once, preserves the original versions, and leaves unrelated drafts untouched',
  async () => {
    const db = createDb(connection);
    const rollback = new Error('rollback batch');
    try {
      await expect(
        db.transaction(async (tx) => {
          const slug = `review-${randomUUID()}`,
            site = `https://${slug}.example`;
          const prod = { ...product, slug, website: site };
          const original = {
            ...base,
            merchantUrl: site,
            sourceUrl: site,
            priceAmount: null,
            originalAmount: null,
            currency: null,
            billing: 'other' as const,
          };
          const title = 'Brand Pro',
            promo = 'Pro 50% off',
            text = [title, observation, promo].join('\n');
          const snap = await tx
            .insert(pageSnapshots)
            .values({ url: site, finalUrl: site, text, httpStatus: 200, contentHash: sha256(text) })
            .returning();
          await tx
            .insert(events)
            .values({ slug, kind: 'evergreen', name: loc('活动'), tagline: loc('活动') });
          const seed = await fileProposal(tx, {
            kind: 'create',
            payload: { deal: original, product: prod, event: slug },
            dedupeKey: slug,
            reason: 'fixture',
          });
          if (!seed) throw Error('seed');
          const dealId = (await approveProposal(tx, seed)).dealId;
          const ids: number[] = [];
          for (const [i, value] of [
            renewal,
            loc('订阅可选择按月或按年续订。', 'The subscription can renew monthly or annually.'),
            loc('自动续费 $99'),
          ].entries()) {
            const id = await fileProposal(tx, {
              kind: 'update',
              dealId,
              sourceRef: site,
              snapshotId: snap[0]?.id,
              confidence: 0.96,
              reason: 'fixture',
              dedupeKey: `update:${slug}${i}`,
              payload: { event: slug, product: prod, deal: { ...original, renewal: value } },
              changes: [{ ...patch, after: value }],
              auditInputs: { merchantUrl: site, upstreamText: '', dropped: 0, notes: [] },
              evidence: [
                ['renewal', cadenceQuote],
                ['terms', observation],
                ['plan', title],
                ['discountPercent', promo],
              ].map(([field, quote]) => ({ field: field ?? '', quote: quote ?? '', url: site })),
              shadowDecision: {
                action: 'manual_review',
                issues: ['条款变更需人工核对：renewal'],
                score: 93,
                summary: 'hold',
              },
            });
            if (id) ids.push(id);
          }
          const calls = vi.fn();
          const c: Ctx = {
            db: Object.assign(tx, { $client: db.$client }),
            job: 'resolve-pending',
            ids,
            stats: {},
            signal: new AbortController().signal,
            dryRun: true,
            log: () => {},
            config: loadConfig({ AUTO_REJECT_ENABLED: 'true', AUTO_APPROVE_UPDATE: 'true' }),
            extractLlm: {
              json: async () => {
                throw Error('unexpected');
              },
            },
            translateLlm: {
              json: async () => {
                throw Error('unexpected');
              },
            },
            reviewLlm: {
              json: async (req) => {
                calls();
                return req.parse({
                  verdict: 'approve',
                  score: 95,
                  issues: [],
                  summary: 'checked',
                  checks: { sku: 'match', terms: 'match', identity: 'match' },
                  dims: { accuracy: 95, billingAndTerms: 95, relevance: 95, copyQuality: 95 },
                });
              },
            },
            fetcher: {
              raw: async () => {
                throw Error('unexpected');
              },
              page: async () => ({
                ...annual,
                title,
                url: site,
                text,
                hash: sha256(text),
                structure: readBlocks('<h1>Brand Pro</h1>'),
              }),
            },
          };
          await resolvePending(c);
          expect(c.stats).toMatchObject({
            linkedCandidates: 1,
            'shadow:auto_approve': 1,
            contract: 1,
          });
          const get = async () => (await listDeals(c.db, { productSlug: slug }))[0];
          expect((await get())?.renewal).toBeNull();
          await expect(resolvePending({ ...c, dryRun: false, ids: undefined })).rejects.toThrow(
            'requires IDs',
          );
          await resolvePending({ ...c, dryRun: false, stats: {} });
          expect(calls).toHaveBeenCalledTimes(2);
          expect((await get())?.renewal?.zh).toBe('订阅可选择按月或按年续订。');
          if (!dealId) throw Error('deal');
          const status = await tx
            .select()
            .from(proposals)
            .where(eq(proposals.dealId, dealId))
            .orderBy(proposals.id);
          expect(status.map((r) => r.status)).toEqual([
            'approved',
            'rejected',
            'rejected',
            'pending',
            'approved',
          ]);
          expect(status[1]?.shadowDecision?.previousDecision?.action).toBe('manual_review');
          expect(status.at(-1)?.reviewedBy).toBe('ai');
          await resolvePending({ ...c, dryRun: false, stats: {} });
          expect(calls).toHaveBeenCalledTimes(2);
          throw rollback;
        }),
      ).rejects.toThrow(rollback);
    } finally {
      await db.$client.end();
    }
  },
);
