import type { Deal } from '@deals/core';
import type { Evidence } from '@deals/db';
import { fold, hasLabel, missingMerchantEvidence, statesOfferEnded } from './verify.ts';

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

function supportsClaim(d: Deal, field: string, fact: string) {
  switch (field) {
    case 'priceAmount':
    case 'originalAmount':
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
