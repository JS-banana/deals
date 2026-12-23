import { calendarDay, DEFAULT_MERCHANT_TIME_ZONE, type Deal, dealState } from '@deals/core';
import type { Evidence, ProposalPayload } from '@deals/db';
import { offerKeyFor } from './extract.ts';
import { cleanMerchantUrl, hostOf, isSharedHost, normalizeName } from './upstream.ts';
import { fold, numberAppears, verifyEvidence } from './verify.ts';

export interface OfferRecord {
  id: number | string;
  kind: 'published' | 'unpublished' | 'pending' | 'historical' | 'batch';
  payload: ProposalPayload;
  evidence?: Evidence[];
}
export interface OfferMatch {
  id: number | string;
  kind: OfferRecord['kind'];
  relation: 'same' | 'ambiguous' | 'different';
}

const comparableUrl = (url: string) => {
  const u = new URL(cleanMerchantUrl(url));
  // Anchors share the same source document for multi-SKU matching.
  u.hash = '';
  // Query ordering is not offer identity; values (including coupons/specifications) are.
  u.searchParams.sort();
  return u.href;
};

const text = (s: string) => fold(s).toLowerCase();
const firstPlan = (d: Deal) => d.plan.zh.split(/[·｜|]/)[0]?.trim() ?? '';

/** The label is a verbatim distinct term, not a match inside a longer identifier. */
export function hasLabel(label: string, textValue: string): boolean {
  const l = text(label);
  const escaped = l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (
    !!l && new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(text(textValue))
  );
}

function tier(label: string, product: string): string {
  // Some legacy labels include the product prefix, e.g. "AdGuard DNS (Personal)".
  // Normalize this narrow shape only, not arbitrary stripping of marketing words.
  const escaped = text(product).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text(label).replace(new RegExp(`^${escaped}\\s*\\(([^()]+)\\)$`, 'u'), '$1');
}

export function isSameOfferFacts(a: Deal, b: Deal) {
  return (
    // A different anchor can still change the selected SKU or checkout destination.
    comparableUrl(a.merchantUrl) === comparableUrl(b.merchantUrl) &&
    new URL(a.merchantUrl).hash === new URL(b.merchantUrl).hash &&
    a.offerType === b.offerType &&
    a.billing === b.billing &&
    a.code === b.code &&
    a.noCode === b.noCode &&
    a.currency === b.currency &&
    a.priceAmount === b.priceAmount &&
    a.originalAmount === b.originalAmount &&
    a.discountAmount === b.discountAmount &&
    a.discountPercent === b.discountPercent &&
    a.estimatedValue === b.estimatedValue &&
    a.benefitSummary?.zh === b.benefitSummary?.zh &&
    a.howToClaim?.zh === b.howToClaim?.zh &&
    a.startsOn === b.startsOn &&
    a.endsOn === b.endsOn &&
    (a.startsAt === b.startsAt || Date.parse(a.startsAt ?? '') === Date.parse(b.startsAt ?? '')) &&
    (a.endsAt === b.endsAt || Date.parse(a.endsAt ?? '') === Date.parse(b.endsAt ?? '')) &&
    a.dateZone === b.dateZone &&
    a.oneTime === b.oneTime &&
    a.existingUsers === b.existingUsers &&
    text(a.terms.zh) === text(b.terms.zh) &&
    a.renewal?.zh === b.renewal?.zh &&
    a.eligibility?.zh === b.eligibility?.zh
  );
}

export function matchOffers(
  candidate: ProposalPayload,
  merchantPlan: string | null,
  merchantText: string,
  records: OfferRecord[],
  now: Date,
  supported: boolean,
): OfferMatch[] {
  const d = candidate.deal;
  const name = normalizeName(candidate.product.name);
  const slug = candidate.product.slug;
  const url = comparableUrl(d.merchantUrl);
  const candidateTier = merchantPlan ? tier(merchantPlan, candidate.product.name) : null;
  const matches: OfferMatch[] = [];
  for (const old of records) {
    const p = old.payload;
    const other = p.deal;
    const oldName = normalizeName(p.product.name);
    const sameProduct = oldName === name || p.product.slug === slug;
    const sameUrl = comparableUrl(other.merchantUrl) === url;
    // Detect legacy submissions where the plan was appended to the product name.
    const sameHost =
      !isSharedHost(hostOf(d.merchantUrl)) && hostOf(d.merchantUrl) === hostOf(other.merchantUrl);
    const prefixAlias =
      (oldName.startsWith(name) && oldName !== name) ||
      (name.startsWith(oldName) && name !== oldName);
    const planAlias =
      merchantPlan !== null &&
      (oldName === normalizeName(candidate.product.name + merchantPlan) ||
        name === normalizeName(p.product.name + firstPlan(other)));
    // A landing page and a new campaign-specific URL may describe the same offer.
    // These cross-URL aliases are competing matches, never exact revision targets.
    const possibleAlias = (sameUrl && prefixAlias) || (sameHost && planAlias);
    if (!sameProduct && !possibleAlias) continue;
    // Reusing an old URL/offer across seasons needs a later, explicit merchant-quoted
    // window. A missing end date alone is not a renewal.
    const oldEnd = other.endsAt
      ? calendarDay(new Date(other.endsAt), other.dateZone ?? DEFAULT_MERCHANT_TIME_ZONE)
      : other.endsOn;
    if (
      supported &&
      p.event !== candidate.event &&
      dealState(other, now) === 'ended' &&
      oldEnd &&
      ((d.startsOn && d.startsOn > oldEnd) || (d.endsOn && d.endsOn > oldEnd))
    )
      continue;
    // A different spelling of the same tier cannot become a new offer merely by hashing.
    const sameKind =
      other.offerType === d.offerType ||
      (['lifetime', 'discount'].includes(other.offerType) &&
        ['lifetime', 'discount'].includes(d.offerType) &&
        d.oneTime &&
        other.oneTime);
    const oldPlan = firstPlan(other);
    const oldTier = tier(oldPlan, candidate.product.name);
    const sameTier =
      (candidateTier !== null &&
        (oldTier === candidateTier ||
          (possibleAlias && normalizeName(merchantPlan ?? '') === oldName))) ||
      text(other.plan.zh) === text(d.plan.zh);
    const sameScope = sameKind && other.billing === d.billing && other.code === d.code;
    const keyMatch = other.offerKey !== 'default' && other.offerKey === d.offerKey;
    const aliasTier =
      sameUrl &&
      possibleAlias &&
      candidateTier &&
      (oldName === normalizeName(candidate.product.name + merchantPlan) ||
        name === normalizeName(p.product.name + oldPlan));
    const relation =
      sameScope && (sameProduct || aliasTier) && (keyMatch || sameTier) ? 'same' : 'ambiguous';
    // A separate verified SKU can share a URL/campaign. Older tiers must be supported
    // by their own stable offer key or exact stored merchantPlan evidence, not price.
    const oldEvidenceTier = old.evidence?.some(
      (e) =>
        e.field === 'merchantPlan' &&
        tier(e.quote, candidate.product.name) === oldTier &&
        verifyEvidence([{ field: e.field, quote: e.quote }], [{ url, text: merchantText }])
          .dropped === 0,
    );
    const knownOldTier =
      !!oldTier &&
      hasLabel(oldPlan, merchantText) &&
      ((other.offerKey !== 'default' && offerKeyFor(other, oldPlan) === other.offerKey) ||
        oldEvidenceTier);
    const separatelyNamed =
      !!merchantPlan &&
      other.priceAmount !== null &&
      d.priceAmount !== null &&
      merchantText
        .split('\n')
        .some(
          (line) =>
            hasLabel(oldPlan, line) &&
            !hasLabel(merchantPlan, line) &&
            numberAppears(other.priceAmount ?? NaN, line),
        ) &&
      merchantText
        .split('\n')
        .some(
          (line) =>
            hasLabel(merchantPlan, line) &&
            !hasLabel(oldPlan, line) &&
            numberAppears(d.priceAmount ?? NaN, line),
        );
    const distinct =
      relation === 'ambiguous' &&
      sameProduct &&
      sameUrl &&
      !!candidateTier &&
      hasLabel(merchantPlan ?? '', merchantText) &&
      knownOldTier &&
      separatelyNamed &&
      candidateTier !== oldTier &&
      !candidateTier.includes(oldTier) &&
      !oldTier.includes(candidateTier);
    matches.push({ id: old.id, kind: old.kind, relation: distinct ? 'different' : relation });
  }
  return matches;
}
