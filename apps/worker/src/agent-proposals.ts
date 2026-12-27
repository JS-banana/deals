import {
  billingIssue,
  calendarDay,
  dealSchema,
  dealState,
  discountIssue,
  productSchema,
} from '@deals/core';
import { type Db, listDeals, listEvents, products, proposals } from '@deals/db';
import { endNotice, supportsCardClaim, supportsScopedClaim } from './agent-evidence.ts';
import { exactProduct, type IdentityProduct, verifyIdentity } from './agent-identity.ts';
import { isSameOfferFacts, matchOffers, type OfferRecord } from './agent-offer-match.ts';
import {
  type AgentProposalInput,
  MAX_AGENT_FILE_BYTES,
  MAX_AGENT_LINE_BYTES,
  MAX_AGENT_ROWS,
  parseAgentProposal,
  submissionFingerprint,
} from './agent-proposal-input.ts';
import { type AuditCandidate, auditProposal, decideProposal } from './audit.ts';
import { readBoundedInput } from './bounded-input.ts';
import { locateBlocks } from './evidence-blocks.ts';
import { offerKeyFor } from './extract.ts';
import { createFetcher, type Fetcher } from './fetcher.ts';
import type { Llm } from './llm.ts';
import { ModelBudgetError } from './model-budget.ts';
import { type Config, jobModels, type Runtime } from './runtime.ts';
import { httpsLink } from './sources/types.ts';
import { hostOf, isSharedHost, slugify } from './upstream.ts';
import { bump, type Stats, sha256 } from './util.ts';
import {
  checkDates,
  fold,
  hasLabel,
  missingMerchantEvidence,
  pickEvent,
  stripUnverified,
  verifyEvidence,
} from './verify.ts';

type CatalogProduct = IdentityProduct & ReturnType<typeof productSchema.parse>;
interface ReadCatalog {
  products: CatalogProduct[];
  events: Awaited<ReturnType<typeof listEvents>>;
  offers: OfferRecord[];
}

export async function readCatalog(db: Db): Promise<ReadCatalog> {
  const [productRows, events, publicAndPrivate, prior] = await Promise.all([
    db.select().from(products),
    listEvents(db),
    listDeals(db, { statuses: ['published', 'draft', 'hidden'] }),
    db
      .select({
        id: proposals.id,
        status: proposals.status,
        kind: proposals.kind,
        payload: proposals.payload,
        evidence: proposals.evidence,
      })
      .from(proposals),
  ]);
  return {
    products: productRows.map((p) => {
      const hosts = [
        p.website,
        ...publicAndPrivate
          .filter((d) => d.product.id === p.id && d.status === 'published')
          .map((d) => d.merchantUrl),
      ]
        .filter((u): u is string => !!u)
        .map(hostOf)
        .filter((h): h is string => !!h && !isSharedHost(h));
      return { ...productSchema.parse(p), hosts: new Set(hosts) };
    }),
    events,
    offers: [
      ...publicAndPrivate.map(
        (d): OfferRecord => ({
          id: d.id,
          kind: d.status === 'published' ? 'published' : 'unpublished',
          payload: {
            product: productSchema.parse(d.product),
            event: d.event.slug,
            deal: dealSchema.parse(d),
          },
        }),
      ),
      ...prior.flatMap((p): OfferRecord[] => {
        // Approved creates are represented by the deal. Never treat an old flag as a new offer.
        if (p.status === 'approved' || p.kind !== 'create' || !p.payload) return [];
        const product = productSchema.safeParse(p.payload.product);
        const deal = dealSchema.safeParse(p.payload.deal);
        if (!product.success || !deal.success) {
          if (p.status === 'pending')
            throw new Error('pending proposal schema incompatible with V1');
          return [];
        }
        return [
          {
            id: p.id,
            kind: p.status === 'pending' ? 'pending' : 'historical',
            payload: { product: product.data, deal: deal.data, event: p.payload.event },
            evidence: p.evidence,
          },
        ];
      }),
    ],
  };
}

interface ReviewContext {
  fetcher: Fetcher;
  reviewLlm: Llm;
  signal: AbortSignal;
  policy: Config['auto'];
  log: (message: string) => void;
}
const localized = (zh: string) => ({ zh, en: '' });
const maybeLocalized = (zh: string | null) => (zh === null ? null : localized(zh));
// Each commercially sensitive field needs its own scoped merchant evidence. Unknown/false
// values are not promoted to positive assertions. Global terms may need human confirmation.
const scopedFields = [
  'priceAmount',
  'originalAmount',
  'discountAmount',
  'discountPercent',
  'estimatedValue',
  'code',
  'startsOn',
  'endsOn',
  'startsAt',
  'endsAt',
  'dateZone',
  'benefitSummary',
  'howToClaim',
  'renewal',
  'eligibility',
  'billing',
  'oneTime',
  'existingUsers',
  'noCode',
  'terms',
] as const;
const social = (host: string) =>
  /(^|\.)(reddit\.com|redd\.it|news\.ycombinator\.com|x\.com|twitter\.com|t\.co)$/.test(host);

/** One structured candidate. Does not own a DB connection or have a write/publish path. */
export async function reviewAgentProposal(
  ctx: ReviewContext,
  row: AgentProposalInput,
  catalog: ReadCatalog,
  now = new Date(),
) {
  const productMatches = exactProduct(catalog.products, row.product.name);
  if (productMatches.length > 1)
    return { status: 'ambiguous_product', productMatches: productMatches.map((p) => p.slug) };
  const known = productMatches[0];
  const product = productSchema.parse(
    known ?? {
      slug: slugify(row.product.name) || `app-${sha256(row.product.name).slice(0, 12)}`,
      name: row.product.name,
      category: row.product.category,
      summary: localized(row.product.summary),
      // Do not pretend a submitted checkout domain is the product's official website.
      website: null,
      logoPath: null,
    },
  );
  const { deal } = row;
  const checkedOn = calendarDay(now);
  const claim = dealSchema.safeParse({
    ...deal,
    plan: localized(deal.plan),
    benefitSummary: maybeLocalized(deal.benefitSummary),
    howToClaim: maybeLocalized(deal.howToClaim),
    terms: localized(deal.terms),
    renewal: maybeLocalized(deal.renewal),
    eligibility: maybeLocalized(deal.eligibility),
    cardNote: maybeLocalized(deal.cardNote),
    merchantUrl: row.merchantUrl,
    sourceUrl: row.sourceUrl,
    offerKey: 'default',
    verified: false,
    checkedOn,
    observedLiveOn: null,
    observedEndedAt: null,
  });
  if (!claim.success)
    return {
      status: 'invalid_offer',
      issues: claim.error.issues.map((i) => ({ field: i.path.join('.'), code: i.code })),
    };
  const d = claim.data;
  if (dealState(d, now) === 'ended') return { status: 'expired' };
  const requestedHost = hostOf(row.merchantUrl);
  if (!requestedHost || social(requestedHost)) return { status: 'invalid_merchant_url' };

  const page = await ctx.fetcher.page(row.merchantUrl, {});
  const capture = {
    requestedUrl: row.merchantUrl,
    finalUrl: page.url,
    httpStatus: page.status,
    fetchedAt: new Date().toISOString(),
    hash: page.hash,
    structureHash: page.structure?.structureHash,
    title: page.title,
    // Preserve the exact worker snapshot for read-only replay. Not copied to a proposal.
    text: page.text,
  };
  const finalHost = hostOf(page.url);
  if (
    page.error ||
    page.status !== 200 ||
    !page.text ||
    !httpsLink(page.url) ||
    new URL(page.url).port ||
    !finalHost ||
    social(finalHost)
  )
    return { status: 'merchant_unavailable', capture, reason: page.error ?? 'invalid final page' };
  d.merchantUrl = page.url;
  const event = pickEvent(catalog.events, d, now);
  if (!catalog.events.some((e) => e.slug === event))
    return { status: 'event_unavailable', capture };
  const notice = endNotice(page.text, row.merchantPlan);
  if (notice === 'ended') return { status: 'explicit_end_notice', capture };

  const labelPresent = row.merchantPlan === null || hasLabel(row.merchantPlan, page.text);
  d.offerKey = offerKeyFor(d, labelPresent ? (row.merchantPlan ?? '') : '');
  const payload = { product, event, deal: d };
  const identity = await verifyIdentity(ctx.fetcher, row, page.url, catalog.products, known);
  if (isSharedHost(finalHost)) identity.status = 'unconfirmed';
  if (identity.status === 'authority' && !known) product.website = new URL(page.url).origin;

  const quotes = row.evidence.map((e) => {
    // V1 accepts contiguous original quotations only. Do not bridge two products with ellipses.
    const confirmed =
      !/…|\.\.\./.test(e.quote) &&
      verifyEvidence([e], [{ url: page.url, text: page.text }]).dropped === 0;
    return { ...e, confirmed };
  });
  const kept = quotes
    .filter((e) => e.confirmed)
    .map(({ field, quote }) => ({ field, quote, url: page.url }));
  const dropped = quotes.length - kept.length;
  const candidate: AuditCandidate = {
    payload,
    changes: [],
    evidence: kept,
    confidence: 1,
    auditInputs: {
      merchantUrl: page.url,
      ...(row.merchantPlan && labelPresent ? { merchantPlan: row.merchantPlan } : {}),
      // External discovery/identity sources are not offer evidence.
      upstreamText: '',
      dropped,
      notes: [],
    },
  };
  const { notes } = candidate.auditInputs;
  if (page.unsupportedStructure) notes.push('不支持的商家页面结构');
  const blocks = page.structure && locateBlocks(page.structure, row.merchantPlan, kept);
  if (blocks)
    candidate.auditInputs.scope = blocks.fields.map(({ field, location, element }) => ({
      field,
      location,
      element,
    }));
  if (notice === 'ambiguous') notes.push('无法确认结束声明是否针对当前方案');
  if (identity.status === 'unconfirmed') notes.push('商家域名尚未经独立确认');
  if (page.text.length > 40000) notes.push('商家快照超过独立审校完整上下文上限');
  if (
    !hasLabel(product.name, page.text) ||
    !kept.some((e) => e.field === 'name' && hasLabel(product.name, e.quote))
  )
    notes.push('商家产品名称缺少对应原文');
  if (!kept.some((e) => e.field === 'terms')) notes.push('缺少优惠条款原文');
  if (!labelPresent) notes.push('商家未明确标识该方案');
  if (row.merchantPlan && !hasLabel(row.merchantPlan, d.plan.zh))
    notes.push('中文方案与原文方案标识不一致');
  if (
    row.merchantPlan &&
    !kept.some((e) => e.field === 'merchantPlan' && hasLabel(row.merchantPlan ?? '', e.quote))
  )
    notes.push('缺少商家方案标识引文');
  // Without a literal merchant plan/scope, even the product name could cover several
  // paid tiers. Keep it for review rather than treating a null label as global evidence.
  if (!row.merchantPlan) notes.push('缺少明确商家方案标识；无命名档位时请核对商品原文范围');
  const scope = row.merchantPlan ?? product.name;
  const merchant = { url: page.url, text: page.text };
  const gaps = missingMerchantEvidence(d, [], kept, merchant);
  const clauses = new Set(page.text.split(/[\r\n\t|｜;；•‧·]/u).map((s) => fold(s).toLowerCase()));
  for (const field of scopedFields) {
    const value = d[field];
    if (value == null || value === false || (field === 'billing' && value === 'other')) continue;
    if (
      !kept.some((e, i) => {
        if (e.field !== field) return false;
        const hit = blocks?.fields[i];
        if (hit?.location === 'other_block' || hit?.location === 'ambiguous_sku') return false;
        if (supportsScopedClaim(d, e, scope, product.name, clauses, merchant)) return true;
        // A literal field sentence inside the unique, labelled SKU card inherits its title.
        // It still has to pass the regular currency/role/eligibility checks, never a bare amount.
        return (
          hit?.location === 'sku_block' &&
          hit.matchedBlocks === 1 &&
          !hit.alsoUnscoped &&
          hit.element !== 's' &&
          hit.element !== 'del' &&
          supportsCardClaim(d, e, merchant)
        );
      })
    ) {
      if (!gaps.includes(field)) gaps.push(field);
      notes.push(`缺少同一方案的字段引文：${field}`);
    }
  }
  // Do not assign a pass to a fabricated amount simply because another offer has that number.
  const stripped = stripUnverified(d, page.text);
  notes.push(...stripped.notes.map((s) => s.replace('，已清空', '（原主张保留，未通过）')));
  const dates = checkDates(d, now, checkedOn);
  notes.push(...dates.notes.map((s) => s.replace('，已清空', '（原主张保留，未通过）')));
  for (const [label, date, instant] of [
    ['开始', d.startsOn, d.startsAt],
    ['截止', d.endsOn, d.endsAt],
  ] as const) {
    if (!date || !instant) continue;
    if (!d.dateZone) notes.push(`${label}时刻与日期并存，缺少商家时区`);
    else if (calendarDay(new Date(instant), d.dateZone) !== date)
      notes.push(`${label}时刻与当地日期不一致`);
  }
  for (const issue of [discountIssue(d), billingIssue(d)]) if (issue) notes.push(issue);
  if (
    blocks?.fields.some(
      (h) =>
        h.location === 'other_block' ||
        h.location === 'ambiguous_sku' ||
        (h.field === 'priceAmount' && ['del', 's'].includes(h.element ?? '')),
    )
  )
    notes.push('商家档位或价格角色冲突');
  const supported = !notes.length && !gaps.length && dropped === 0;
  const matches = matchOffers(
    payload,
    labelPresent ? row.merchantPlan : null,
    page.text,
    catalog.offers,
    now,
    supported,
  );
  const competing = matches.filter((m) => m.relation !== 'different');
  // Revision IDs are locators, not permission to create or mutate.
  const targeted =
    row.revisionOf === undefined
      ? undefined
      : competing.find((m) => m.kind === 'pending' && m.id === row.revisionOf);
  const existing = competing.length === 1 ? competing[0] : undefined;
  const offerRecord =
    existing && catalog.offers.find((o) => o.id === existing.id && o.kind === existing.kind);
  let disposition = 'new_candidate';
  if (row.revisionOf !== undefined && (targeted?.relation !== 'same' || competing.length !== 1))
    disposition = 'revision_ambiguous';
  else if (existing?.kind === 'pending' && existing.relation === 'same')
    disposition = 'pending_revision';
  else if (existing?.kind === 'published' && existing.relation === 'same' && offerRecord) {
    const old = offerRecord.payload.deal;
    // A missing field (including a default false) isn't evidence of a withdrawal.
    const omitted = scopedFields.filter(
      (field) =>
        old[field] != null && old[field] !== false && (d[field] == null || d[field] === false),
    );
    if (omitted.length) notes.push(`原报价字段缺少更新依据：${omitted.join('、')}`);
    if (!supported || omitted.length) disposition = 'public_match';
    else disposition = isSameOfferFacts(d, old) ? 'public_duplicate' : 'public_update_candidate';
  } else if (existing?.kind === 'batch' && existing.relation === 'same')
    disposition =
      offerRecord && isSameOfferFacts(d, offerRecord.payload.deal)
        ? 'batch_duplicate'
        : 'ambiguous_offer';
  else if (competing.length) disposition = 'ambiguous_offer';
  candidate.confidence = Math.max(
    0.05,
    Math.round((1 - 0.1 * dropped - 0.15 * notes.length) * 100) / 100,
  );
  const base = { disposition, capture, identity, matches, quoteChecks: quotes, gaps, candidate };
  if (
    [
      'public_duplicate',
      'public_update_candidate',
      'batch_duplicate',
      'ambiguous_offer',
      'revision_ambiguous',
    ].includes(disposition)
  )
    return { ...base, status: disposition };
  if (disposition === 'public_match' || stripped.notes.length || dates.notes.length || !kept.length)
    return { ...base, status: 'invalid_evidence' };
  // Only the independent reviewer is invoked. Never triage, extract, translate or publish.
  const audit = await auditProposal(ctx, candidate, page.text);
  const decision = decideProposal(candidate, page.text, audit, ctx.policy);
  return { ...base, status: 'reviewed', audit, decision };
}

export async function reviewAgentBatch(
  ctx: ReviewContext,
  content: string,
  getCatalog: () => Promise<ReadCatalog>,
  emit: (record: Record<string, unknown>) => void,
  stats: Stats = {},
) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length > MAX_AGENT_ROWS) throw new Error('file exceeds 50 lines');
  const seen = new Map<string, number>();
  let catalog: ReadCatalog | undefined;
  let valid = 0;
  for (const [index, line] of lines.entries()) {
    ctx.signal.throwIfAborted();
    const lineNumber = index + 1;
    if (!line.trim()) continue;
    let row: AgentProposalInput;
    try {
      if (Buffer.byteLength(line) > MAX_AGENT_LINE_BYTES) throw new Error('line exceeds 64 KB');
      row = parseAgentProposal(line);
    } catch (error) {
      emit({
        version: 1,
        line: lineNumber,
        status: 'invalid_input',
        reason: error instanceof Error ? error.message : 'invalid input',
      });
      bump(stats, 'invalid_input');
      continue;
    }
    valid++;
    const fingerprint = submissionFingerprint(row);
    const envelope = {
      version: 1,
      line: lineNumber,
      submissionId: row.submissionId ?? null,
      fingerprint,
      source: row.source,
      sourceUrl: row.sourceUrl,
    };
    const previous = seen.get(fingerprint);
    if (previous !== undefined) {
      emit({ ...envelope, status: 'replay', previousLine: previous });
      bump(stats, 'replay');
      continue;
    }
    // Catalog errors are fatal, not reported as an individual merchant failure.
    catalog ??= await getCatalog();
    try {
      const result = await reviewAgentProposal(ctx, row, catalog);
      seen.set(fingerprint, lineNumber);
      emit({ ...envelope, ...result });
      bump(stats, result.status);
      if ('decision' in result && result.decision) {
        bump(stats, `shadow:${result.decision.action}`);
        if (result.audit === null) bump(stats, 'audit_unavailable');
      }
      // Compare later rows against successful reviewed candidates from this same batch.
      if (
        'decision' in result &&
        result.status === 'reviewed' &&
        result.disposition === 'new_candidate' &&
        result.decision?.action === 'auto_approve' &&
        result.candidate
      ) {
        catalog.offers.push({
          id: fingerprint,
          kind: 'batch',
          payload: result.candidate.payload,
          evidence: result.candidate.evidence,
        });
      }
    } catch (error) {
      ctx.signal.throwIfAborted();
      emit({
        ...envelope,
        status: 'evaluation_error',
        reason:
          error instanceof ModelBudgetError
            ? 'llm-budget-blocked'
            : 'unable to finish candidate evaluation',
      });
      bump(stats, 'evaluation_error');
    }
  }
  return (
    valid > 0 &&
    !stats.invalid_input &&
    !stats.invalid_offer &&
    !stats.evaluation_error &&
    !stats.audit_unavailable
  );
}

export async function runAgentProposals(rt: Runtime, file: string): Promise<boolean> {
  const stats: Stats = {};
  const content = await readBoundedInput(file, rt.signal, MAX_AGENT_FILE_BYTES);
  const success = await reviewAgentBatch(
    {
      fetcher: createFetcher(rt.signal, 3, 1000, { httpsOnly: true }),
      reviewLlm: jobModels(rt, 'review-agent-proposals', true, stats)(rt.config.review, 1),
      signal: rt.signal,
      policy: { ...rt.config.auto, create: false, update: false, reject: false },
      log: () => console.error('independent reviewer failed'),
    },
    content,
    () => readCatalog(rt.db),
    (record) => console.log(JSON.stringify(record)),
    stats,
  );
  console.log(JSON.stringify({ version: 1, type: 'summary', dryRun: true, stats }));
  return success;
}
