import type { Deal } from '@deals/core';
import type { AuditInputs, Evidence } from '@deals/db';
import type { locateBlocks } from './evidence-blocks.ts';
import type { Page } from './fetcher.ts';
import { boundField, campaignClaims } from './offer-facts.ts';
import {
  fold,
  hasLabel,
  missingMerchantEvidence,
  statesOfferEnded,
  verifyEvidence,
} from './verify.ts';

/** Diagnostic only. A separate campaign never supplies the merchant's approval evidence. */
export function relatedCoverage(
  deal: Deal,
  gaps: string[],
  quotes: Pick<Evidence, 'field' | 'quote'>[],
  related: Pick<Page, 'url' | 'text'>,
) {
  if (new URL(deal.merchantUrl).origin !== new URL(related.url).origin)
    return { located: [], supported: [] };
  const alt = verifyEvidence(quotes, [related]).kept;
  const missing = missingMerchantEvidence(deal, [], alt, related);
  return {
    located: gaps.filter((f) => alt.some((e) => e.field === f)),
    supported: gaps.filter((f) => !missing.includes(f)),
  };
}

// For structured claims prefer a narrow, explicit statement to inferring a field from
// a keyword anywhere on the card. Free-form terms still need the independent reviewer.
const billing = {
  year: /^(?:annual(?:ly)?|yearly|billed (?:annually|yearly)|per year|年付|按年付费)(?: subscription| plan)?$/i,
  month: /^(?:monthly|billed monthly|per month|月付|按月付费)(?: subscription| plan)?$/i,
  first_month: /^(?:(?:for (?:the |your )?)?first month(?: only)?|仅限首月|首月(?:优惠)?)$/i,
  first_term: /^(?:(?:for (?:the |your )?)?first term(?: only)?|仅限首期|首期(?:优惠)?)$/i,
  first_year: /^(?:(?:for (?:the |your )?)?first year(?: only)?|仅限首年|首年(?:优惠)?)$/i,
  one_time:
    /^(?:one[- ]time (?:purchase|payment|license|licence)|pay once|lifetime(?: (?:access|licen[cs]e))?|perpetual licen[cs]e|买断|一次性购买|终身授权)$/i,
};

// The shared amount verifier checks currency, value and role, not which SKU owns them.
// Require a single quantity directly introduced by a price role after the full label.
const amount =
  /^(?:now|only|pay|(?:sale|current|discounted|list) price|regular(?: price)?|original(?: price)?|was|normally|usually|msrp|rrp|save|worth|valued at|现价|原价|售价|到手价|活动价|立减|价值)\s*:?\s*(?:[a-z]{3}\s*)?(?:[a-z]{0,2}[$€£¥]\s*)?\d+(?:[.,]\d+)*(?:\s*[a-z]{3})?(?:\s*\/\s*(?:mo|yr|month|year))?$/i;
const percent = /^(?:save |discount |优惠|折扣)?\d+\s*(?:%|percent)(?: off| discount|优惠|折扣)?$/i;

// A unit rate is not a one-time payment or a prepaid total, even if the
// digits match. Do not infer a billing period for an unspecified plan.
function compatibleRate(d: Deal, text: string) {
  const month = /\/\s*mo(?:nth)?\b|\b(?:monthly|per month)\b|每月|月均|月付|\/月/i.test(text);
  const year = /\/\s*(?:yr|year)\b|\b(?:annually|yearly|per year)\b|每年|年付|\/年/i.test(text);
  return (
    (!month || (!d.oneTime && (d.billing === 'month' || d.billing === 'first_month'))) &&
    (!year || (!d.oneTime && (d.billing === 'year' || d.billing === 'first_year')))
  );
}

function supportsClaim(d: Deal, field: string, fact: string) {
  switch (field) {
    case 'priceAmount':
    case 'originalAmount':
      return amount.test(fact) && compatibleRate(d, fact);
    case 'estimatedValue':
    case 'discountAmount':
      return amount.test(fact);
    case 'discountPercent':
      return percent.test(fact);
    case 'code': {
      const claim =
        /^(?:(?:use |enter )?(?:(?:coupon|promo|discount) )?code[: ]+|use |优惠码[: ]*)(\S+)$/i.exec(
          fact,
        );
      return !!claim && claim[1] === d.code?.toLowerCase();
    }
    case 'billing':
      return d.billing !== 'other' && billing[d.billing].test(fact);
    case 'oneTime':
      return (d.billing === 'one_time' || d.billing === 'other') && billing.one_time.test(fact);
    case 'existingUsers':
      return /^(?:(?:available to|valid for|for) (?:new and )?existing (?:users|customers|accounts)|existing (?:users|customers|accounts) (?:are eligible|can (?:claim|apply))|(?:已有|老)用户(?:也)?(?:可用|可领取|适用))$/i.test(
        fact,
      );
    case 'noCode':
      return /^(?:no (?:promo |coupon |discount )?code (?:is )?(?:needed|required)|(?:discount|sale price) (?:applies|is applied) automatically|无需(?:优惠码|输入优惠码)|自动(?:应用优惠|折扣))$/i.test(
        fact,
      );
    case 'startsOn':
    case 'endsOn':
    case 'startsAt':
    case 'endsAt': {
      // Require a year on the actual date, not a product name or another sentence.
      // The shared verifier still checks the endpoint, month, day and role.
      const value = d[field];
      const endpoint =
        /^(?:(?:offer|sale|promotion) )?(?:(?:starts?|begins?|from|valid|runs?|available|live|ends?|expires?|until|through|thru|to|by)\b(?: (?:on|at))?|开始于?|截止[至于]?|截至|自|至)\s*:?\s*(.+)$/i.exec(
          fact,
        )?.[1];
      if (!value || !endpoint) return false;
      if (endpoint === value.toLowerCase()) return true;
      if (field === 'startsAt' || field === 'endsAt') return false;
      const year = value.slice(0, 4);
      return new RegExp(
        `^(?:${year}年\\s*\\d{1,2}月\\s*\\d{1,2}日|(?:[a-z]+ \\d{1,2}(?:st|nd|rd|th)?|\\d{1,2} [a-z]+),? ${year})$`,
        'i',
      ).test(endpoint);
    }
    default:
      return true;
  }
}

export function supportsCardClaim(deal: Deal, e: Evidence, page: { url: string; text: string }) {
  if (
    ![
      'priceAmount',
      'originalAmount',
      'discountPercent',
      'discountAmount',
      'code',
      'billing',
      'oneTime',
      'existingUsers',
      'noCode',
      'startsOn',
      'endsOn',
    ].includes(e.field) ||
    /[\r\n\t|｜;；•‧·]/.test(e.quote)
  )
    return false;
  return (
    supportsClaim(
      deal,
      e.field,
      fold(e.quote)
        .toLowerCase()
        .replace(/[.。]$/, ''),
    ) && !missingMerchantEvidence(deal, [], [e], page).includes(e.field)
  );
}

/** Complete a missing citation without editing the proposed value. */
export function recoverCardEvidence(
  deal: Deal,
  label: string,
  page: Page,
  missing: string[],
): Evidence[] {
  if (
    !page.structure ||
    !label ||
    page.unsupportedStructure ||
    page.error ||
    page.status !== 200 ||
    page.url !== deal.merchantUrl ||
    endNotice(page.text, label)
  )
    return [];
  const { blocks, units } = page.structure;
  const targets = blocks.flatMap((b, i) => (b.label === label ? [i] : []));
  const target = targets[0];
  if (targets.length !== 1 || target === undefined || !blocks[target]?.flat) return [];
  const card = units.filter((u) => u.block === target);
  if (card.length > 48 || card.some((u) => !compatibleRate(deal, u.text))) return [];
  const lines = page.text.split('\n');
  const recovered: Evidence[] = [];
  // Require one explicit amount or percentage. Never infer codes, dates or entitlement.
  for (const field of missing) {
    if (field !== 'priceAmount' && field !== 'discountPercent') continue;
    const candidates = card.filter((u) =>
      (field === 'priceAmount' ? /[$€£¥]|\b(?:USD|EUR|GBP|CNY|JPY)\b/i : /%|percent/i).test(u.text),
    );
    const unit = candidates[0];
    if (
      !unit ||
      candidates.length !== 1 ||
      unit.text.length > 200 ||
      !['p', 'li', 'td', 'dd'].includes(unit.tag) ||
      units.some((u) => u !== unit && u.text === unit.text) ||
      lines.filter((line) => line === unit.text).length !== 1
    )
      continue;
    const claim = { field, url: page.url, quote: unit.text };
    if (supportsCardClaim(deal, claim, page)) recovered.push(claim);
  }
  return recovered;
}

export function supportsScopedClaim(
  deal: Deal,
  evidence: Evidence,
  scope: string,
  product: string,
  clauses: Set<string>,
  page: { url: string; text: string },
) {
  if (/[\r\n\t|｜;；•‧·]/.test(evidence.quote)) return false;
  const q = fold(evidence.quote).toLowerCase();
  if (!clauses.has(q) || !hasLabel(scope, q)) return false;
  const label = fold(scope).toLowerCase();
  const full = `${fold(product).toLowerCase()} ${label}`;
  const prefix = q.startsWith(full) ? full : label;
  if (!q.startsWith(prefix)) return false;
  const rest = q.slice(prefix.length);
  if (!/^[\s:]/.test(rest)) return false;
  const fact = rest.replace(/^[\s:]+/, '').replace(/[.。]$/, '');
  return (
    supportsClaim(deal, evidence.field, fact) &&
    !missingMerchantEvidence(deal, [], [evidence], page).includes(evidence.field)
  );
}

// Each commercially sensitive field needs its own scoped merchant evidence. Unknown/false
// values are not promoted to positive assertions. Global terms do not establish SKU applicability.
export const scopedFields = [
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

export function missingScopedClaims(
  d: Deal,
  kept: Evidence[],
  scope: string,
  productName: string,
  merchant: Pick<Page, 'url' | 'text' | 'structure'>,
  blocks?: ReturnType<typeof locateBlocks>,
  binding?: AuditInputs['priceBinding'],
) {
  const missing: string[] = [];
  const scoped =
    binding?.kind === 'intro'
      ? campaignClaims(
          d,
          scope,
          merchant,
          kept.filter(
            (e) => !missingMerchantEvidence(d, [], [e], merchant, binding).includes(e.field),
          ),
          binding,
        )
      : new Set<string>();
  // A quoted price may omit an adjacent billing qualifier in the same card.
  const structure = merchant.structure;
  const conflictingRate = structure?.units.some(
    (u) =>
      u.block !== null && structure.blocks[u.block]?.label === scope && !compatibleRate(d, u.text),
  );
  const clauses = new Set(
    merchant.text.split(/[\r\n\t|｜;；•‧·]/u).map((s) => fold(s).toLowerCase()),
  );
  for (const field of scopedFields) {
    const value = d[field];
    if (value == null || value === false || (field === 'billing' && value === 'other')) continue;
    if (conflictingRate && (field === 'priceAmount' || field === 'originalAmount')) {
      missing.push(field);
      continue;
    }
    if (
      !kept.some((e, i) => {
        if (e.field !== field) return false;
        const hit = blocks?.fields[i];
        if (hit?.location === 'other_block' || hit?.location === 'ambiguous_sku') return false;
        if (
          scoped.has(field) ||
          (binding?.label === scope && boundField(d, e, merchant.text, binding))
        )
          return true;
        if (supportsScopedClaim(d, e, scope, productName, clauses, merchant)) return true;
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
      missing.push(field);
    }
  }
  return missing;
}

export function endNotice(text: string, scope: string | null) {
  const lines = text.split('\n').map((line) => fold(line).toLowerCase());
  let ambiguous = false;
  for (const line of lines) {
    if (!statesOfferEnded(line)) continue;
    if (line.length > 240) {
      ambiguous = true;
      continue;
    }
    // Only a complete, unqualified notice can end the whole page. A qualified
    // notice must name this SKU; extra clauses or unknown subjects go to review.
    const notice =
      /^(.*?)(?:\b(?:offer|sale|deal|promotion|discount|campaign|coupon|code|event) (?:has |is |was )?(?:now |already )?(?:ended|expired|over|closed|finished|withdrawn|no longer (?:available|valid|accepted))|(?:活动|优惠码?|促销|折扣)(?:现已|已经|已)(?:结束|过期|截止|失效|下架))[.!。]*$/.exec(
        line,
      );
    const subject = notice?.[1]?.trim().replace(/:$/, '');
    if (subject !== undefined && !statesOfferEnded(subject)) {
      if (
        !subject ||
        /^(?:this|the|本)$/.test(subject) ||
        (scope && subject === fold(scope).toLowerCase())
      )
        return 'ended';
      // Ignore only a separately priced sibling, not an unknown campaign or footnote.
      if (
        scope &&
        !hasLabel(scope, subject) &&
        !hasLabel(subject, scope) &&
        lines.some(
          (other) =>
            other.startsWith(`${subject} `) && amount.test(other.slice(subject.length + 1)),
        )
      )
        continue;
    }
    ambiguous = true;
  }
  return ambiguous ? 'ambiguous' : null;
}
