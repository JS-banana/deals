import { createDb, type Db, eq, products } from '@deals/db';
import { describe, expect, it, vi } from 'vitest';
import { verifyIdentity } from './agent-identity.ts';
import { matchOffers, type OfferRecord } from './agent-offer-match.ts';
import { parseAgentProposal, submissionFingerprint } from './agent-proposal-input.ts';
import { readCatalog, reviewAgentBatch, reviewAgentProposal } from './agent-proposals.ts';
import type { AuditResult } from './audit.ts';
import { offerKeyFor } from './extract.ts';
import type { Fetcher } from './fetcher.ts';
import type { Llm } from './llm.ts';
import { loadConfig } from './runtime.ts';
import { sha256 } from './util.ts';

type Catalog = Awaited<ReturnType<typeof readCatalog>>;
const url = 'https://example.com/pricing';
const now = new Date('2026-12-23T08:00:00Z');
const body = {
  version: 1,
  submissionId: 'fixture-1',
  source: 'official',
  sourceUrl: 'https://example.com/sale',
  product: { name: 'Example', category: 'developer', summary: '开发辅助工具。' },
  merchantUrl: url,
  merchantPlan: 'Pro',
  deal: {
    offerType: 'discount',
    plan: 'Pro · 年付',
    priceAmount: 20,
    originalAmount: 40,
    currency: 'USD',
    billing: 'year',
    discountPercent: 50,
    terms: '一年授权。',
    endsOn: null,
  },
  evidence: [
    { field: 'name', quote: 'Example developer tools' },
    { field: 'merchantPlan', quote: 'Pro now USD 20' },
    { field: 'priceAmount', quote: 'Pro now USD 20' },
    { field: 'originalAmount', quote: 'Pro regular USD 40' },
    { field: 'discountPercent', quote: 'Pro 50% off' },
    { field: 'billing', quote: 'Pro annual subscription' },
    { field: 'terms', quote: 'Pro annual subscription' },
  ],
};
const pageText =
  'Example developer tools\nPro now USD 20\nPro regular USD 40\nPro 50% off\nPro annual subscription\nTeam now USD 30\nTeam regular USD 60\nTeam 50% off\nTeam annual subscription';
const fixture = (overrides: Record<string, unknown> = {}) =>
  parseAgentProposal(JSON.stringify({ ...body, ...overrides }));
const event = {
  id: 1,
  kind: 'evergreen' as const,
  slug: 'evergreen',
  name: { zh: '长期活动', en: '' },
  tagline: { zh: '活动', en: '' },
  startsOn: null,
  endsOn: null,
  keyDates: [],
  featured: false,
};
const known = {
  name: 'Example',
  slug: 'example',
  category: 'developer' as const,
  website: 'https://example.com/',
  summary: { zh: '开发工具。', en: '' },
  logoPath: null,
  hosts: new Set(['example.com']),
};
const catalog = (offers: OfferRecord[] = []): Catalog => ({
  products: [known],
  events: [event],
  offers,
});
const review: AuditResult = {
  verdict: 'approve',
  score: 100,
  dims: { accuracy: 100, billingAndTerms: 100, relevance: 100, copyQuality: 100 },
  issues: [],
  summary: '通过',
};

function context(text = pageText, final = url) {
  const fetcher = {
    raw: vi.fn<Fetcher['raw']>().mockRejectedValue(new Error('unexpected raw request')),
    page: vi.fn<Fetcher['page']>().mockResolvedValue({
      url: final,
      status: 200,
      title: 'Example',
      text,
      hash: sha256(text),
      icons: [],
      error: null,
    }),
  };
  // There is no extract LLM. This one mock represents only independent audit.
  const reviewLlm: Llm = { json: async (request) => request.parse(review) };
  const model = vi.spyOn(reviewLlm, 'json');
  return {
    fetcher,
    reviewLlm,
    model,
    // Even a true production auto policy must never invoke a transaction from this path.
    policy: loadConfig({
      AUTO_APPROVE_CREATE: 'true',
      AUTO_APPROVE_UPDATE: 'true',
      AUTO_REJECT_ENABLED: 'true',
    }).auto,
    signal: new AbortController().signal,
    log: vi.fn(),
  };
}

async function evaluated(ctx = context(), row = fixture(), cat = catalog()) {
  const result = await reviewAgentProposal(ctx, row, cat, now);
  if (!('candidate' in result) || !result.candidate) throw new Error(JSON.stringify(result));
  return result;
}

describe('Agent proposal input V1', () => {
  it.each([
    { version: 2 },
    { trustedHosts: ['example.com'] },
    { curated: true },
    { event: 'bfcm' },
    { product: { ...body.product, slug: 'other' } },
    { deal: { ...body.deal, verified: true } },
    { deal: { ...body.deal, offerKey: 'pass' } },
    { deal: { ...body.deal, checkedOn: '2020-01-01' } },
    { deal: { ...body.deal, observedEndedAt: '2020-01-01T00:00:00Z' } },
    { deal: { ...body.deal, confidence: 1 } },
    { merchantUrl: 'http://example.com' },
    { merchantUrl: 'https://127.0.0.1/' },
    { merchantUrl: 'https://[::1]/' },
    { merchantUrl: 'https://example.com:444/' },
    { merchantUrl: 'https://u:p@example.com/' },
    { evidence: [{ field: 'priceAmount', quote: 'a\0b', url }] },
  ])('rejects authority or malformed input: %j', (overrides) => {
    expect(() => fixture(overrides)).toThrow();
  });

  it('normalizes defaults and fingerprints without trusting submissionId', () => {
    expect(submissionFingerprint(fixture())).toBe(
      submissionFingerprint(fixture({ submissionId: 'other' })),
    );
    expect(fixture().deal.estimatedValue).toBeNull();
    expect(fixture().deal.noCode).toBe(false);
    expect(fixture({ merchantUrl: `${url}?utm_source=example&plan=pro` }).merchantUrl).toBe(
      `${url}?plan=pro`,
    );
  });
});

describe('read-only structured review', () => {
  it('independently validates a complete known product using just one review model call', async () => {
    const ctx = context();
    const r = await evaluated(ctx);
    expect(r).toMatchObject({
      status: 'reviewed',
      disposition: 'new_candidate',
      identity: { status: 'catalog' },
      gaps: [],
      candidate: {
        payload: { event: 'evergreen', deal: { verified: false, checkedOn: '2026-12-23' } },
      },
      decision: { action: 'auto_approve', score: 100, verified: true },
    });
    expect(ctx.model).toHaveBeenCalledTimes(1);
    expect(ctx.fetcher.page).toHaveBeenCalledExactlyOnceWith(url);
  });

  it('does not allow an unrelated redirect or a self-nominated publisher to confer trust', async () => {
    const ctx = context(pageText, 'https://unknown.example/pricing');
    const r = await evaluated(
      ctx,
      fixture({
        identity: [
          { authorityUrl: 'https://unknown.example/about', linkUrl: 'https://unknown.example/' },
        ],
      }),
    );
    expect(r.identity.status).toBe('unconfirmed');
    expect(r.identity.proofs[0]?.status).toBe('unsupported');
    expect(r).toMatchObject({ decision: { action: 'manual_review' } });
    expect(ctx.fetcher.raw).not.toHaveBeenCalled();
  });

  it('rejects an expired or unavailable offer before the model', async () => {
    const ctx = context();
    expect(
      await reviewAgentProposal(
        ctx,
        fixture({ deal: { ...body.deal, endsOn: '2026-12-01' } }),
        catalog(),
        now,
      ),
    ).toEqual({ status: 'expired' });
    expect(ctx.fetcher.page).not.toHaveBeenCalled();
    ctx.fetcher.page.mockResolvedValueOnce({
      url,
      status: 403,
      title: null,
      text: '',
      hash: null,
      icons: [],
      error: 'http-403',
    });
    expect(await reviewAgentProposal(ctx, fixture(), catalog(), now)).toMatchObject({
      status: 'merchant_unavailable',
    });
    expect(ctx.model).not.toHaveBeenCalled();
  });

  it('does not strip the fabricated value and then approve a different offer', async () => {
    const ctx = context();
    const r = await evaluated(ctx, fixture({ deal: { ...body.deal, discountPercent: 99 } }));
    expect(r).toMatchObject({
      status: 'invalid_evidence',
      candidate: { payload: { deal: { discountPercent: 99 } } },
    });
    expect(ctx.model).not.toHaveBeenCalled();
  });

  it('blocks fabricated quotes even when a reviewer says 100', async () => {
    const ctx = context();
    const r = await evaluated(
      ctx,
      fixture({
        evidence: [...body.evidence, { field: 'terms', quote: 'Unlimited free seats forever' }],
      }),
    );
    expect(r.candidate.auditInputs.dropped).toBe(1);
    expect(r).toMatchObject({ decision: { action: 'manual_review' } });
  });

  it('blocks the wrong tier from the same pricing URL and cross-card fragments', async () => {
    const row = fixture({
      deal: { ...body.deal, priceAmount: 30, originalAmount: 60 },
      evidence: body.evidence.map((e) =>
        e.field === 'priceAmount'
          ? { ...e, quote: 'Pro now USD 20 ... Team now USD 30' }
          : e.field === 'originalAmount'
            ? { ...e, quote: 'Team regular USD 60' }
            : e,
      ),
    });
    const r = await evaluated(context(), row);
    expect(r.candidate.auditInputs.notes.join()).toContain('缺少同一方案');
    expect(r).toMatchObject({ decision: { action: 'manual_review' } });
  });

  it('cannot combine a label-only decoy and a different tier numeric quote to satisfy a field', async () => {
    const row = fixture({
      deal: { ...body.deal, priceAmount: 30, originalAmount: 60 },
      evidence: [
        ...body.evidence.filter((e) => e.field !== 'priceAmount' && e.field !== 'originalAmount'),
        { field: 'priceAmount', quote: 'Pro annual subscription' },
        { field: 'priceAmount', quote: 'Team now USD 30' },
        { field: 'originalAmount', quote: 'Pro annual subscription' },
        { field: 'originalAmount', quote: 'Team regular USD 60' },
      ],
    });
    const r = await evaluated(context(), row);
    expect(r.candidate.auditInputs.notes).toContain('缺少同一方案的字段引文：priceAmount');
    expect(r.candidate.auditInputs.notes).toContain('缺少同一方案的字段引文：originalAmount');
    expect(r).toMatchObject({ decision: { action: 'manual_review' } });
  });

  it('cannot bind a tier label and a different card by a delimiter on the same line', async () => {
    const text =
      pageText +
      '\nPro annual subscription | Team now USD 30\nPro annual subscription | Team regular USD 60';
    const row = fixture({
      deal: { ...body.deal, priceAmount: 30, originalAmount: 60 },
      evidence: [
        ...body.evidence.filter((e) => e.field !== 'priceAmount' && e.field !== 'originalAmount'),
        { field: 'priceAmount', quote: 'Pro annual subscription | Team now USD 30' },
        { field: 'originalAmount', quote: 'Pro annual subscription | Team regular USD 60' },
      ],
    });
    const r = await evaluated(context(text), row);
    expect(r.candidate.auditInputs.notes).toContain('缺少同一方案的字段引文：priceAmount');
    expect(r.candidate.auditInputs.notes).toContain('缺少同一方案的字段引文：originalAmount');
    expect(r).toMatchObject({ decision: { action: 'manual_review' } });
  });

  it('holds shortened source clauses that hide adjacent context', async () => {
    const text = pageText.replace(
      'Pro now USD 20',
      'Pro now USD 20 with a different trade-in restriction',
    );
    const r = await evaluated(context(text));
    expect(r.candidate.auditInputs.notes).toContain('缺少同一方案的字段引文：priceAmount');
    expect(r).toMatchObject({ decision: { action: 'manual_review' } });
  });

  it('rejects a different tier coupon or deadline even if copied verbatim', async () => {
    const text =
      pageText +
      '\nPro offer ends December 25, 2026\nTeam code TEAMONLY\nTeam offer ends January 15, 2027';
    const row = fixture({
      deal: { ...body.deal, code: 'TEAMONLY', endsOn: '2027-01-15' },
      evidence: [
        ...body.evidence,
        { field: 'code', quote: 'Team code TEAMONLY' },
        { field: 'endsOn', quote: 'Team offer ends January 15, 2027' },
      ],
    });
    const r = await evaluated(context(text), row);
    expect(r.candidate.auditInputs.notes).toContain('缺少同一方案的字段引文：code');
    expect(r.candidate.auditInputs.notes).toContain('缺少同一方案的字段引文：endsOn');
    expect(r).toMatchObject({ decision: { action: 'manual_review' } });
  });

  it('requires named product scope rather than inheriting an unrelated percentage for unnamed plans', async () => {
    const row = fixture({
      merchantPlan: null,
      deal: {
        ...body.deal,
        billing: 'other',
        priceAmount: null,
        originalAmount: null,
        currency: null,
        discountPercent: 50,
      },
    });
    const r = await evaluated(context(), row);
    expect(r.candidate.auditInputs.notes).toContain('缺少同一方案的字段引文：discountPercent');
    expect(r).toMatchObject({ decision: { action: 'manual_review' } });
  });

  it('holds a percentage computed on the wrong original-price baseline', async () => {
    const text = pageText.replace('Pro 50% off', 'Pro 37% off');
    const row = fixture({
      deal: { ...body.deal, discountPercent: 37 },
      evidence: body.evidence.map((e) =>
        e.field === 'discountPercent' ? { ...e, quote: 'Pro 37% off' } : e,
      ),
    });
    const r = await evaluated(context(text), row);
    expect(r.candidate.auditInputs.notes.join()).toContain('比较基准不一致');
    expect(r).toMatchObject({ decision: { action: 'manual_review' } });
  });

  it('returns duplicates and exact pending revisions without filing', async () => {
    const initial = await evaluated();
    const old = structuredClone(initial.candidate.payload);
    old.deal.offerKey = offerKeyFor(old.deal, 'Example (Pro)');
    const publicRecord = { id: 1, kind: 'published' as const, payload: old };
    const ctx = context();
    const duplicate = await evaluated(ctx, fixture(), catalog([publicRecord]));
    expect(duplicate.status).toBe('public_duplicate');
    expect(ctx.model).not.toHaveBeenCalled();

    const pending = { id: 2, kind: 'pending' as const, payload: old };
    const rev = await evaluated(ctx, fixture({ revisionOf: 2 }), catalog([pending]));
    expect(rev.disposition).toBe('pending_revision');
    expect(ctx.model).toHaveBeenCalledTimes(1);
    expect((await evaluated(ctx, fixture({ revisionOf: 7 }), catalog([pending]))).status).toBe(
      'revision_ambiguous',
    );
    expect(pending.payload).toEqual(old);
  });

  it('treats two exactly evidenced named tiers on the same URL as separate offers', async () => {
    const original = await evaluated();
    const prior: OfferRecord = { id: 44, kind: 'published', payload: original.candidate.payload };
    const team = fixture({
      merchantPlan: 'Team',
      deal: { ...body.deal, plan: 'Team · 年付', priceAmount: 30, originalAmount: 60 },
      evidence: body.evidence.map((e) => ({
        ...e,
        quote: e.quote
          .replace('Pro', 'Team')
          .replace('USD 20', 'USD 30')
          .replace('USD 40', 'USD 60'),
      })),
    });
    const r = await evaluated(context(), team, catalog([prior]));
    expect(r.matches).toEqual([{ id: 44, kind: 'published', relation: 'different' }]);
    expect(r.disposition).toBe('new_candidate');
    // Renaming the tier without distinct evidence is not a new offer.
    expect(
      matchOffers(
        r.candidate.payload,
        'Team',
        pageText.replace('Team now USD 30', 'Pro now USD 30'),
        [prior],
        now,
      )[0]?.relation,
    ).toBe('ambiguous');
  });

  it('holds ambiguous history and re-submission of old product + appended tier name', async () => {
    const old = structuredClone((await evaluated()).candidate.payload);
    old.product.name = 'Example Pro';
    old.product.slug = 'example-pro';
    const ctx = context();
    const r = await evaluated(
      ctx,
      fixture(),
      catalog([{ id: 2425, kind: 'pending', payload: old }]),
    );
    expect(r.disposition).toBe('pending_revision');
    const multi = await evaluated(
      ctx,
      fixture(),
      catalog([
        { id: 2425, kind: 'pending', payload: old },
        { id: 2426, kind: 'pending', payload: old },
      ]),
    );
    expect(multi.status).toBe('ambiguous_offer');
  });

  it('holds a pending product+plan alias on a different campaign URL of the same merchant', async () => {
    const old = structuredClone((await evaluated()).candidate.payload);
    old.product.name = 'Example Pro';
    old.product.slug = 'example-pro';
    old.deal.merchantUrl = 'https://example.com/';
    const ctx = context();
    const r = await evaluated(
      ctx,
      fixture(),
      catalog([{ id: 2440, kind: 'pending', payload: old }]),
    );
    expect(r.matches).toEqual([{ id: 2440, kind: 'pending', relation: 'ambiguous' }]);
    expect(r.status).toBe('ambiguous_offer');
    expect(ctx.model).not.toHaveBeenCalled();
  });

  it('handles replay and semantic duplicate inside a batch without more model calls', async () => {
    const ctx = context();
    const reports: Record<string, unknown>[] = [];
    const read = vi.fn(async () => catalog());
    expect(
      await reviewAgentBatch(
        ctx,
        [
          JSON.stringify(body),
          JSON.stringify({ ...body, submissionId: 'same' }),
          JSON.stringify({ ...body, source: 'other' }),
        ].join('\n'),
        read,
        (r) => reports.push(r),
      ),
    ).toBe(true);
    expect(reports.map((r) => r.status)).toEqual(['reviewed', 'replay', 'batch_duplicate']);
    expect(ctx.model).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('registered product-scoped authority', () => {
  const authorityUrl = 'https://adguard.com/en/blog/adguard-mail.html';
  const linkUrl = 'https://adguard-mail.com/welcome.html?utm_source=blog';
  const final = 'https://adguard-mail.com/en/license.html?promoCode=EXAMPLE';
  const row = fixture({
    product: { ...body.product, name: 'AdGuard Mail' },
    merchantUrl: final,
    identity: [{ authorityUrl, linkUrl }],
  });
  const publisher = {
    ...known,
    name: 'AdGuard Ad Blocker',
    slug: 'adguard-ad-blocker',
    hosts: new Set(['adguard.com']),
  };
  const anchor = (markup: string, finalUrl = authorityUrl) => ({
    status: 200,
    url: finalUrl,
    contentType: 'text/html',
    body: Buffer.from(markup),
    truncated: false,
  });
  const markup =
    '<html><title>AdGuard Mail launch</title><h1>AdGuard Mail</h1><p>AdGuard Mail is available at <a href="' +
    linkUrl +
    '">official website</a></p></html>';
  it('verifies the exact href from a configured official publisher for only this product', async () => {
    const ctx = context();
    ctx.fetcher.raw.mockResolvedValue(anchor(markup));
    const identity = await verifyIdentity(ctx.fetcher, row, final, [publisher], undefined);
    expect(identity).toMatchObject({
      status: 'authority',
      proofs: [
        {
          status: 'verified',
          authorityFinalUrl: authorityUrl,
          href: linkUrl,
          merchantFinalUrl: final,
        },
      ],
    });
    expect(identity.proofs[0]?.htmlSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(await verifyIdentity(ctx.fetcher, row, final, [], undefined)).toMatchObject({
      status: 'unconfirmed',
    });
    expect(
      await verifyIdentity(
        ctx.fetcher,
        fixture({ ...row, product: { ...row.product, name: 'Another Product' } }),
        final,
        [publisher],
        undefined,
      ),
    ).toMatchObject({ status: 'unconfirmed' });
  });
  it('holds lookalikes, redirect, unlinked text, generic footer and hidden href', async () => {
    const ctx = context();
    for (const raw of [
      anchor(markup, 'https://other.example/en/blog/adguard-mail.html'),
      anchor(`<title>AdGuard Mail</title><p>${linkUrl}</p>`),
      anchor(`<title>AdGuard Mail</title><footer><p><a href="${linkUrl}">click</a></p></footer>`),
      anchor(
        '<title>AdGuard Mail</title><p hidden>AdGuard Mail <a href="' +
          linkUrl +
          '">official</a></p>',
      ),
      anchor(
        '<title>AdGuard Mail</title><p>AdGuard Mail <a href="https://adguard-mail.com.example/welcome.html">official website</a></p>',
      ),
      { ...anchor(markup), truncated: true },
    ]) {
      ctx.fetcher.raw.mockResolvedValueOnce(raw);
      expect(await verifyIdentity(ctx.fetcher, row, final, [publisher], undefined)).toMatchObject({
        status: 'unconfirmed',
      });
    }
  });
});

// CI's dedicated database is used only for a real catalog read and zero-write assertion.
const databaseUrl = process.env.REVIEW_TEST_DATABASE_URL;
it.skipIf(!databaseUrl)(
  'loads real catalog rows without adding any production records',
  async () => {
    if (!databaseUrl) throw new Error('test database required');
    const db = createDb(databaseUrl) as Db;
    const name = `Agent structured test ${crypto.randomUUID()}`;
    try {
      await db.insert(products).values({
        ...known,
        name,
        slug: `agent-structured-${crypto.randomUUID()}`,
        website: 'https://independent.example/',
      });
      const url = new URL(databaseUrl);
      url.searchParams.set('options', '-c default_transaction_read_only=on');
      const reader = createDb(url.href);
      try {
        const read = await readCatalog(reader);
        expect(read.products.find((p) => p.name === name)?.hosts.has('independent.example')).toBe(
          true,
        );
      } finally {
        await reader.$client.end();
      }
    } finally {
      await db.delete(products).where(eq(products.name, name));
      await db.$client.end();
    }
  },
);
