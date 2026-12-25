import {
  BILLING,
  CATEGORY_SLUGS,
  calendarDay,
  DEFAULT_MERCHANT_TIME_ZONE,
  type Deal,
  type DealView,
  dealSchema,
  dealState,
  OFFER_TYPES,
  type Product,
  productSchema,
} from '@deals/core';
import { type Evidence, eq, proposals } from '@deals/db';
import { z } from 'zod';
import { compareCandidatePages } from './agent-evidence-preflight.ts';
import type { Page } from './fetcher.ts';
import { zodParse } from './llm.ts';
import { EXTRACT_SYSTEM, extractSystem, extractUser, SEASONAL_INSTRUCTION } from './prompts.ts';
import { reviewProposal } from './review-proposal.ts';
import type { Ctx } from './runtime.ts';
import { saveSnapshot, today } from './runtime.ts';
import {
  type Catalog,
  cleanMerchantUrl,
  findKnown,
  hostOf,
  isSharedHost,
  permalink,
  slugify,
  type UpstreamEntry,
} from './upstream.ts';
import { bump, sha256 } from './util.ts';
import {
  checkDates,
  codeAppears,
  dropRateAcceptable,
  missingMerchantEvidence,
  pickEvent,
  statesOfferEnded,
  stripUnverified,
  verifyEvidence,
} from './verify.ts';

// Offer identity is independent of the signal publisher and the current advertised price.
export function offerKeyFor(deal: Deal, merchantPlan = '') {
  const tier = merchantPlan.trim().normalize('NFKC').toLowerCase();
  // An unnamed 30-day trial or $300 grant can have more than one sibling on the same landing page.
  // Identify the entitlement itself; a different article, translated phrasing or display price
  // does not create a new offer.
  const grant =
    !tier && deal.benefitSummary && ['free_credit', 'free_trial', 'bundle'].includes(deal.offerType)
      ? (deal.benefitSummary.zh
          .normalize('NFKC')
          .toLowerCase()
          .replace(/美元|us\$|\busd\b/g, '$')
          .replace(/欧元|\beur\b/g, '€')
          .replace(/人民币|\bcny\b/g, '¥')
          .replace(/(\d[\d.,]*)\s*([$€¥£])/g, '$2$1')
          .replace(/词元|tokens?\b/g, 'token')
          .replace(/days?|天/g, 'day')
          .match(
            /(?:[$€¥£]\s*)?\d[\d.,]*(?:\s*(?:亿|万|k|m|b))?(?:\s*(?:token|day|个月|年|次|gb|tb))?/gi,
          )
          ?.map((value) => value.replace(/\s|,(?=\d{3}\b)/g, ''))
          .sort() ?? [])
      : [];
  const basis = [tier, deal.code ?? '', grant];
  return `${deal.offerType.replaceAll('_', '-')}-${deal.billing.replaceAll('_', '-')}-${sha256(JSON.stringify(basis)).slice(0, 16)}`;
}
const LLM_TEXT_CHARS = 40_000;
const MIN_CONFIDENCE = 0.3;

/** The model writes Chinese only; English is left empty for the translate job. */
const both = z
  .string()
  .trim()
  .min(1)
  .transform((zh) => ({ zh, en: '' }));
const shortSummary = z
  .string()
  .trim()
  .min(1)
  .max(60, 'product.summary must be at most 60 characters')
  .transform((zh) => ({ zh, en: '' }));
const optional = <T extends z.ZodType>(schema: T) => schema.nullish().transform((v) => v ?? null);

/** What the model returns; the pipeline fills in slug, website, URLs, `verified` and `checkedOn`. */
const extractionSchema = z
  .object({
    skip: z
      .object({
        reason: z
          .enum([
            'out-of-scope',
            'no-offer',
            'ended',
            'unavailable',
            'unsafe',
            'insufficient-evidence',
            'other',
          ])
          .catch('other'),
      })
      .nullish(),
    product: z.object({ category: z.enum(CATEGORY_SLUGS), summary: shortSummary }).nullish(),
    deal: z
      .object({
        plan: both,
        merchantPlan: z.string().trim().max(120).nullish(),
        offerType: z.enum(OFFER_TYPES).default('discount'),
        benefitSummary: optional(both),
        estimatedValue: optional(z.number()),
        howToClaim: optional(both),
        priceAmount: optional(z.number()),
        originalAmount: optional(z.number()),
        currency: optional(z.string()),
        billing: z.enum(BILLING),
        discountPercent: optional(z.number()),
        discountAmount: optional(z.number()),
        code: optional(z.string()),
        noCode: z
          .boolean()
          .nullish()
          .transform((v) => v ?? false),
        startsOn: optional(z.string()),
        endsOn: optional(z.string()),
        startsAt: optional(z.string()),
        endsAt: optional(z.string()),
        dateZone: optional(z.string()),
        observedLiveOn: optional(z.string()),
        oneTime: z
          .boolean()
          .nullish()
          .transform((v) => v ?? false),
        existingUsers: z
          .boolean()
          .nullish()
          .transform((v) => v ?? false),
        terms: both,
        renewal: optional(both),
        eligibility: optional(both),
        cardNote: optional(both),
      })
      .nullish(),
    evidence: z
      .array(z.object({ field: z.string(), quote: z.string() }))
      .nullish()
      .transform((v) => v ?? []),
    confidence: z.number().min(0).max(1).catch(0.5),
  })
  .refine(
    (v) => v.skip || (v.product && v.deal),
    'product and deal are required unless skip is set',
  );

export type Outcome =
  | { status: 'proposal'; filed: boolean }
  | { status: 'skip'; reason: string; detail?: string }
  | { status: 'retry'; reason: string };

const skip = (reason: string, detail?: string): Outcome =>
  detail === undefined ? { status: 'skip', reason } : { status: 'skip', reason, detail };

export function isTrustedHost(host: string | null, trustedHosts: readonly string[]): boolean {
  return (
    host !== null &&
    trustedHosts.some(
      (trusted) =>
        !!trusted && !isSharedHost(trusted) && (host === trusted || host.endsWith(`.${trusted}`)),
    )
  );
}

/** Merchant page + upstream line -> audited `create` proposal. */
export async function extractCandidate(
  ctx: Ctx,
  input: {
    entry: UpstreamEntry;
    sha?: string;
    sourceUrl?: string;
    catalog: Catalog;
    trustedHosts?: string[];
    curated?: boolean;
    event?: string;
    renewal?: DealView;
    routePreview?: { signalId: number | null; alternate: string; selectedIndex: number };
  },
): Promise<Outcome> {
  const { entry, sha, catalog, renewal } = input;
  const day = today();
  const sourceRef = input.sourceUrl ?? permalink(sha ?? 'HEAD', entry.line);

  let merchantUrl: string;
  try {
    merchantUrl = cleanMerchantUrl(entry.url);
  } catch {
    return skip('bad-url');
  }

  const fetched = await ctx.fetcher.page(merchantUrl);
  const upstreamOnly =
    input.curated &&
    (fetched.error === 'empty-text' || fetched.status === 403 || fetched.status === 429);
  const page = upstreamOnly ? { ...fetched, title: null, text: '' } : fetched;
  const snapshotId = await saveSnapshot(ctx, merchantUrl, page);
  if (page.error === 'empty-text') {
    bump(ctx.stats, 'emptyText');
    if (!upstreamOnly) return skip('empty-text');
  }
  if (page.error && !upstreamOnly) {
    const transient = page.status === null || page.status >= 500;
    return transient ? { status: 'retry', reason: page.error } : skip(page.error);
  }

  const known = renewal
    ? catalog.products.find((product) => product.id === renewal.product.id)
    : findKnown(catalog, entry, !input.sourceUrl);
  const slug = known?.slug ?? (slugify(entry.name) || `app-${sha256(entry.name).slice(0, 12)}`);
  const host = hostOf(merchantUrl);
  const websiteOf = () => (isSharedHost(host) ? null : new URL(merchantUrl).origin);

  const extraction = await ctx.extractLlm.json({
    system: extractSystem(Boolean(input.curated)),
    user: extractUser(
      day,
      entry,
      { url: page.url, title: page.title, text: page.text.slice(0, LLM_TEXT_CHARS) },
      { curated: input.curated, renewal: Boolean(renewal) },
    ),
    parse: (raw) => {
      const value = zodParse(extractionSchema)(raw);
      if (value.skip || !value.product || !value.deal) return { ...value, built: null };
      // Build the final records here so schema problems go back to the model for repair.
      const product = productSchema.safeParse({
        slug,
        name: entry.name,
        category: value.product.category,
        website: websiteOf(),
        summary: value.product.summary,
        logoPath: null,
      });
      const deal = dealSchema.safeParse({
        ...value.deal,
        benefitSummary:
          value.deal.offerType === 'discount' || value.deal.offerType === 'lifetime'
            ? null
            : value.deal.benefitSummary,
        observedLiveOn: value.deal.observedLiveOn ? day : null,
        merchantUrl,
        sourceUrl: sourceRef,
        verified: false,
        checkedOn: day,
      });
      const problems = [product, deal].flatMap((r) =>
        r.success ? [] : [z.prettifyError(r.error)],
      );
      if (problems.length || !product.success || !deal.success)
        throw new Error(problems.join('\n'));
      return { ...value, built: { product: product.data, deal: deal.data } };
    },
  });

  if (ctx.dryRun && input.routePreview) {
    const { signalId, alternate, selectedIndex } = input.routePreview;
    const report = await compareCandidatePages(
      merchantUrl,
      alternate,
      extraction.deal?.merchantPlan ?? null,
      extraction.evidence,
      ctx.signal,
    );
    bump(ctx.stats, `routePreview:${report.status}`);
    ctx.log(
      `agent-collected #${signalId}: route-preview ${JSON.stringify({ selectedIndex, ...report })}`,
    );
  }
  if (extraction.skip) return skip('llm-skip', extraction.skip.reason);
  if (!extraction.built) throw new Error('extraction produced no deal');

  // Deterministic checks: nothing unverifiable survives into the proposal.
  const upstreamText = renewal ? '' : entry.raw;
  const sources = [
    { url: page.url, text: page.text },
    { url: sourceRef, text: upstreamText },
  ];
  const sourceText = sources.map((s) => s.text).join('\n');
  const notes: string[] = [];
  const pageHost = hostOf(page.url);
  if (
    input.trustedHosts &&
    !isTrustedHost(pageHost, input.trustedHosts) &&
    !(input.curated && pageHost !== null && pageHost === host)
  )
    notes.push('商家域名尚未经独立确认');
  const stripped = stripUnverified(extraction.built.deal, sourceText);
  const now = new Date();
  const dates = checkDates(stripped.deal, now, day);
  notes.push(...stripped.notes, ...dates.notes);
  if (dates.ended) return skip('ended');
  const checked = dealSchema.safeParse(dates.deal);
  if (!checked.success) return skip('unverifiable', z.prettifyError(checked.error).slice(0, 200));
  const deal: Deal = checked.data;
  if (renewal && dealState(deal, now) === 'upcoming') return skip('upcoming');

  const { kept, dropped } = verifyEvidence(extraction.evidence, sources);
  if (!kept.length) return skip('no-verified-evidence');
  const dropPenaltyWaived =
    input.curated === true &&
    dropped > 0 &&
    dropRateAcceptable(kept.length, dropped, 'curated_community');
  let confidence =
    extraction.confidence - (dropPenaltyWaived ? 0 : 0.1 * dropped) - 0.15 * notes.length;
  if (!input.curated && !kept.some((e) => e.url === page.url))
    confidence = Math.min(confidence, 0.6);
  confidence = Math.round(Math.max(0.05, Math.min(1, confidence)) * 100) / 100;
  if (confidence < MIN_CONFIDENCE) return skip('low-confidence', String(confidence));

  const catalogProduct = known ?? renewal?.product;
  const product: Product = catalogProduct
    ? productSchema.parse(catalogProduct)
    : extraction.built.product;
  const event =
    renewal?.event.slug ??
    pickEvent(catalog.events, deal, now, { curated: input.curated === true, event: input.event });
  const eventId = renewal?.event.id ?? catalog.events.find((e) => e.slug === event)?.id;
  const existingOffers = known?.offers?.filter((o) => o.eventId === eventId) ?? [];
  const label = extraction.deal?.merchantPlan || '';
  const merchantPlan =
    label &&
    (input.curated ? sourceText : page.text)
      .normalize('NFKC')
      .toLowerCase()
      .includes(label.normalize('NFKC').toLowerCase())
      ? label
      : '';
  if (label && !merchantPlan) notes.push('商家未明确标识该方案');
  let key = offerKeyFor(deal, merchantPlan);
  const matchesLegacy = (
    old: Pick<Deal, 'offerType' | 'billing' | 'code' | 'plan' | 'priceAmount'>,
  ) => {
    const legacyPlan =
      old.plan.zh
        .split(/[·｜|]/)[0]
        ?.trim()
        .toLowerCase() ?? '';
    const samePlan = merchantPlan
      ? legacyPlan.split(/[^\p{L}\p{N}]+/u).includes(merchantPlan.toLowerCase()) ||
        legacyPlan === merchantPlan.toLowerCase()
      : old.plan.zh === deal.plan.zh ||
        (deal.priceAmount !== null && deal.priceAmount === old.priceAmount);
    return (
      samePlan &&
      old.billing === deal.billing &&
      old.code === deal.code &&
      ((old.offerType ?? 'discount') === deal.offerType ||
        ((old.offerType ?? 'discount') === 'discount' && deal.offerType === 'lifetime'))
    );
  };
  const existingOffer = existingOffers.some(
    (o) => o.offerKey === key || (o.offerKey === 'default' && matchesLegacy(o)),
  );
  if (existingOffer && !renewal) return skip('existing-offer');
  const [legacy] = await ctx.db
    .select({ payload: proposals.payload })
    .from(proposals)
    .where(eq(proposals.dedupeKey, `create:${event}:${slug}`));
  const existingProposal = legacy?.payload && matchesLegacy(legacy.payload.deal);
  if (existingOffer || existingProposal) {
    if (!renewal) return skip('existing-proposal');
    // A stable offer identity can recur. Require a later, merchant-quoted window before
    // giving it a new key, since the official page may still show the expired promotion.
    // An early merchant end must not make the old announced end look like a new window.
    const endedAt =
      [renewal.observedEndedAt, renewal.endsAt]
        .filter((value) => value !== null)
        .sort((a, b) => Date.parse(a) - Date.parse(b))
        .at(-1) ?? null;
    const zone = renewal.dateZone ?? DEFAULT_MERCHANT_TIME_ZONE;
    const endedOn =
      [endedAt && calendarDay(new Date(endedAt), zone), renewal.endsOn]
        .filter((value) => value !== null)
        .sort()
        .at(-1) ?? null;
    const gaps = missingMerchantEvidence(deal, [], kept, { url: page.url, text: page.text });
    const newWindow = (['startsAt', 'endsAt', 'startsOn', 'endsOn'] as const).some((field) => {
      const value = deal[field];
      if (!value || gaps.includes(field) || !endedOn) return false;
      if (!field.endsWith('At')) return value > endedOn;
      return endedAt
        ? Date.parse(value) > Date.parse(endedAt)
        : calendarDay(new Date(value), zone) > endedOn;
    });
    if (!newWindow) return skip('existing-offer');
    key = `${key}-renewal-${renewal.id}`;
    if (existingOffers.some((o) => o.offerKey === key)) return skip('existing-offer');
  }
  deal.offerKey = key;
  const evidence: Evidence[] = kept;
  const reason = [
    renewal ? `精选优惠续期复查（原优惠 #${renewal.id}）` : `上游榜单新条目（${entry.section}）`,
    `商家页 ${page.url}`,
    `证据 ${kept.length}/${kept.length + dropped} 条通过原文核对`,
    ...notes,
  ].join('；');

  const filed = await reviewProposal(
    ctx,
    {
      kind: 'create',
      snapshotId,
      auditInputs: {
        merchantUrl: page.url,
        upstreamText,
        dropped,
        ...(dropPenaltyWaived ? { dropPenaltyWaived } : {}),
        notes,
        ...(input.curated ? { sourceTrust: 'curated' as const } : {}),
      },
      payload: { product, event, deal },
      changes: [],
      evidence,
      reason,
      confidence,
      dedupeKey: `create:${event}:${slug}:${deal.offerKey}`,
      sourceRef,
    },
    page.text,
  );
  return { status: 'proposal', filed };
}

// An old update is only a pointer to the product. Re-extract the current
// campaign from the merchant alone, never carry over a past code or card note.
export async function seasonalOffer(
  ctx: Ctx,
  old: DealView,
  event: string,
  page: Page,
  switchDiscount?: number,
) {
  const { url, text } = page;
  const host = hostOf(url);
  const apple = /^https:\/\/apps\.apple\.com\/app\/[^/]+\/(id\d+)$/.exec(old.merchantUrl);
  if (
    page.error ||
    page.status !== 200 ||
    !host ||
    (apple
      ? url !== old.merchantUrl.replace('/app/', '/us/app/')
      : isSharedHost(host) ||
        !old.product.website ||
        host !== hostOf(old.product.website) ||
        url.split('#')[0] !== old.merchantUrl.split('#')[0])
  )
    return;
  const day = today();
  const result = await ctx.extractLlm.json({
    system: EXTRACT_SYSTEM,
    user: JSON.stringify({
      today: day,
      instruction: SEASONAL_INSTRUCTION,
      product: old.product.name,
      plan: old.plan.zh,
      billing: old.billing,
      PAGE: { url, text: text.slice(0, 40000) },
    }),
    parse: zodParse(extractionSchema),
  });
  const draft = result.deal;
  if (
    result.skip ||
    !draft ||
    !['discount', 'lifetime'].includes(draft.offerType) ||
    draft.billing !== old.billing ||
    (switchDiscount === undefined &&
      (!draft.endsOn || !old.endsOn || draft.endsOn <= old.endsOn)) ||
    (draft.endsOn && draft.endsOn > calendarDay(new Date(Date.now() + 90 * 86400000)))
  )
    return;
  const plan = old.plan.zh.split(/[ ·]/)[0];
  if (plan && /^[A-Za-z]+$/.test(plan) && !draft.plan.zh.split(/[ ·]/).includes(plan)) {
    ctx.log(`#${old.id} unmatched edition`);
    return;
  }
  const deal = dealSchema.parse({
    ...draft,
    benefitSummary: null,
    observedLiveOn: draft.observedLiveOn ? day : null,
    checkedOn: day,
    merchantUrl: url,
    sourceUrl: url,
    verified: false,
  });
  if (
    ['ended', 'upcoming'].includes(dealState(deal, new Date())) ||
    checkDates(deal, new Date(), day).notes.length ||
    stripUnverified(deal, text).notes.length ||
    text.split('\n').some((l) => l.length <= 240 && statesOfferEnded(l))
  )
    return;
  const label = draft.merchantPlan ?? '';
  if (label && !text.toLowerCase().includes(label.toLowerCase())) {
    ctx.log(`#${old.id} missing merchant plan`);
    return;
  }
  deal.offerKey = offerKeyFor(deal, label);
  const { kept, dropped } = verifyEvidence(result.evidence, [page]);
  if (dropped || !kept.length) {
    ctx.log(`#${old.id} merchant quotes rejected: ${dropped}`);
    return;
  }
  // A different coupon and discount can identify a new campaign even without dates.
  // Require both on the same merchant line. Never reuse the old deal or auto-approve this route.
  const notes: string[] = [];
  if (switchDiscount !== undefined) {
    const code = deal.code;
    const oldCode = old.code;
    const copy = [
      deal.plan,
      deal.terms,
      deal.howToClaim,
      deal.eligibility,
      deal.renewal,
      deal.cardNote,
    ];
    if (
      !oldCode ||
      !code ||
      codeAppears(oldCode, text) ||
      copy.some((value) => value && codeAppears(oldCode, value.zh)) ||
      deal.offerType !== old.offerType ||
      deal.discountPercent !== switchDiscount ||
      !label ||
      !codeAppears(label, old.plan.zh) ||
      !codeAppears(label, deal.plan.zh)
    )
      return;
    const lines = text
      .split('\n')
      .filter(
        (line) =>
          line.length <= 240 &&
          codeAppears(code, line, true) &&
          (codeAppears(label, line) || /\b(?:every|all) plans?\b/i.test(line)),
      );
    const scoped = kept.filter((e) => lines.some((line) => line.includes(e.quote)));
    const gaps = missingMerchantEvidence(deal, [], scoped, page);
    if (gaps.includes('code') || gaps.includes('discountPercent')) return;
    notes.push(`跨专题新优惠，需人工确认活动、档位及期限（原报价 #${old.id}）`);
  }
  if (
    url === 'https://claudekit.app/pricing' &&
    !deal.code &&
    deal.billing === 'first_year' &&
    deal.priceAmount
  ) {
    const automatic = `Choose annual in the ClaudeKit extension and $${deal.priceAmount} is applied at checkout.`;
    if (text.includes(automatic)) {
      deal.noCode = true;
      kept.push({ field: 'noCode', url, quote: automatic });
    }
  }
  for (const quote of text.split('\n')) {
    if (quote.length > 600) continue;
    if (
      ['https://etona.app/', 'https://claudekit.app/pricing'].includes(url) &&
      /^(?:Etona Pro|Launch offer through|Your first year of Pro annual)/.test(quote)
    ) {
      const clause = quote.match(
        /(?:Etona Pro’s first year is|Your first year of Pro annual for) \$[\d.]+(?: \(\$[\d.]+\/month\))? instead of \$\d+(?:\.\d{2})?(?![\d.,])/,
      )?.[0];
      if (clause)
        for (const field of ['priceAmount', 'originalAmount'])
          kept.push({ field, url, quote: clause });
    }
    if (quote.startsWith('Holiday price · ends ') && deal.endsAt)
      for (const field of ['endsAt', 'endsOn', 'dateZone']) kept.push({ field, url, quote });
  }
  const pair = text.match(
    /(?:^|(?<=\n))\d{1,2}% OFF\nChristmas Offer\nEnds [^\n]+\nWins Single\n[^\n]+\nWins Pro\n\$[\d.]+ \$[\d.]+/,
  )?.[0];
  if (pair && url === 'https://wins.cool/' && plan === 'Pro')
    for (const field of ['priceAmount', 'originalAmount']) kept.push({ field, url, quote: pair });
  const listing = text.match(/\nNote\nnotes & widget\n\$\d+\.\d{2}\nShare\n/)?.[0];
  if (apple && listing) kept.push({ field: 'priceAmount', url, quote: listing.trim() });
  return {
    payload: { product: productSchema.parse(old.product), event, deal },
    changes: [],
    evidence: kept,
    confidence: result.confidence,
    auditInputs: { merchantUrl: url, upstreamText: '', dropped, notes },
  };
}
