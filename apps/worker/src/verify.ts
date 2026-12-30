import { calendarDay, currentEvent, type Deal, type DealEvent, dealState } from '@deals/core';
import type { AuditInputs, Evidence, FieldChange } from '@deals/db';
import { boundField, includesFirstTerm } from './offer-facts.ts';
import { matchesProgram, trialFacts } from './programs.ts';
import { freeEligibility, freeUpgrade, isSlashtypeCampaign, lifetimeRecord } from './slashtype.ts';

/** Lower-risk comparison form: Unicode-folded, markdown markers dropped, whitespace collapsed. */
export function fold(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐‑‒–—−]/g, '-')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*`]|~~/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The label is a verbatim distinct term, not a match inside a longer identifier. */
export function hasLabel(label: string, textValue: string): boolean {
  const l = fold(label).toLowerCase();
  const escaped = l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (
    !!l &&
    new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(
      fold(textValue).toLowerCase(),
    )
  );
}

export interface Source {
  url: string;
  text: string;
}

const MIN_QUOTE_CHARS = 3;
const ELLIPSIS = /\s*(?:\.\.\.|…)\s*/;

/** Every quoted fragment must occur, in order, within a single source. */
export function verifyEvidence(
  claims: ReadonlyArray<{ field: string; quote: string }>,
  sources: readonly Source[],
): { kept: Evidence[]; dropped: number } {
  const folded = sources.map((s) => ({ url: s.url, text: fold(s.text).toLowerCase() }));
  const kept: Evidence[] = [];
  let dropped = 0;
  for (const { field, quote } of claims) {
    const needle = fold(quote).toLowerCase();
    const parts = needle.split(ELLIPSIS);
    const segments = parts.filter(Boolean);
    const valid =
      parts.length === 1
        ? needle.length >= MIN_QUOTE_CHARS
        : segments.length >= 2 && segments.every((segment) => segment.length >= MIN_QUOTE_CHARS);
    const source =
      valid &&
      folded.find(({ text }) => {
        let offset = 0;
        for (const segment of segments) {
          const index = text.indexOf(segment, offset);
          if (index < 0) return false;
          offset = index + segment.length;
        }
        return true;
      });
    if (source) kept.push({ field, quote: quote.trim(), url: source.url });
    else dropped++;
  }
  return { kept, dropped };
}

export function dropRateAcceptable(
  keptCount: number,
  dropped: number,
  tier: 'standard' | 'curated_verified' | 'curated_community',
): boolean {
  if (dropped === 0) return true;
  if (tier === 'standard') return false;
  if (tier === 'curated_verified') return dropped <= 2 && keptCount >= Math.max(6, dropped * 3);
  return dropped <= 4 && keptCount >= Math.max(6, dropped * 2);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True when the amount is written in the text, e.g. 47.4 as "47.40" or 1194 as "1,194". */
export function numberAppears(n: number, text: string): boolean {
  const folded = fold(text);
  const fixed = n.toFixed(2);
  const whole = fixed.endsWith('.00') ? fixed.slice(0, -3) : null;
  const forms = new Set<string>([String(n), fixed]);
  if (whole) forms.add(whole);
  for (const form of [...forms]) {
    const [int = '', frac] = form.split('.');
    const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    forms.add(frac === undefined ? grouped : `${grouped}.${frac}`);
    if (frac !== undefined) forms.add(`${int},${frac}`);
  }
  return [...forms].some((form) =>
    new RegExp(`(?<!\\d|\\d[.,])${escapeRe(form)}(?!\\d|[.,]\\d)`).test(folded),
  );
}

/** Case-insensitive whole-token match, so BF26 does not match inside BF2026. */
export function codeAppears(code: string, text: string, exactCase = false): boolean {
  return new RegExp(
    `(?<![\\p{L}\\p{N}_])${escapeRe(fold(code))}(?![\\p{L}\\p{N}_])`,
    exactCase ? 'u' : 'iu',
  ).test(fold(text));
}

/**
 * Drop amounts, discounts and codes the sources do not state. Returns the cleaned deal plus
 * a note per removed field so the proposal reason can say what was not verifiable.
 */
export function stripUnverified(deal: Deal, sources: string): { deal: Deal; notes: string[] } {
  const next = { ...deal };
  const notes: string[] = [];
  for (const field of ['priceAmount', 'originalAmount', 'discountAmount'] as const) {
    const value = next[field];
    if (value !== null && !numberAppears(value, sources)) {
      next[field] = null;
      notes.push(`${field} ${value} 未在来源中出现，已清空`);
    }
  }
  if (next.discountPercent !== null && !numberAppears(next.discountPercent, sources)) {
    notes.push(`discountPercent ${next.discountPercent} 未在来源中出现，已清空`);
    next.discountPercent = null;
  }
  if (next.code && !codeAppears(next.code, sources)) {
    notes.push(`优惠码 ${next.code} 未在来源中出现，已清空`);
    next.code = null;
  }
  return { deal: next, notes };
}

type EventWindow = Pick<DealEvent, 'slug' | 'kind' | 'featured' | 'startsOn' | 'endsOn'>;

/**
 * Use an existing source binding first, then the current season if it overlaps the deal's dates.
 * Without a binding, undated offers only join a seasonal event if they come from a curated source.
 */
export function pickEvent(
  events: readonly EventWindow[],
  deal: Pick<Deal, 'startsOn' | 'endsOn'>,
  now: Date,
  options?: { curated?: boolean; event?: string },
): string {
  if (options?.event && events.some((event) => event.slug === options.event)) return options.event;

  const evergreen = events.find((e) => e.kind === 'evergreen')?.slug ?? 'evergreen';
  if (deal.startsOn === null && deal.endsOn === null && !options?.curated) {
    return evergreen;
  }

  const seasonal = currentEvent(events, now);
  if (
    seasonal?.kind === 'seasonal' &&
    (deal.endsOn ?? '9999-12-31') >= (seasonal.startsOn ?? '0000-01-01') &&
    (deal.startsOn ?? '0000-01-01') <= (seasonal.endsOn ?? '9999-12-31')
  ) {
    return seasonal.slug;
  }
  return evergreen;
}

const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Reject ended offers and null out implausible far-future dates. */
export function checkDates(
  deal: Deal,
  now: Date,
  today: string,
): { deal: Deal; ended: boolean; notes: string[] } {
  const next = { ...deal };
  const notes: string[] = [];
  if (next.startsOn && next.startsOn > addDays(today, 180)) {
    notes.push(`startsOn ${next.startsOn} 过于遥远，已清空`);
    next.startsOn = null;
  }
  if (next.endsOn && next.endsOn > addDays(today, 400)) {
    notes.push(`endsOn ${next.endsOn} 过于遥远，已清空`);
    next.endsOn = null;
  }
  return { deal: next, ended: dealState(next, now) === 'ended', notes };
}

/** Fields the recheck may change, in display order. */
export const VOLATILE_FIELDS = [
  'benefitSummary',
  'howToClaim',
  'estimatedValue',
  'priceAmount',
  'originalAmount',
  'currency',
  'discountPercent',
  'discountAmount',
  'code',
  'noCode',
  'startsOn',
  'endsOn',
  'startsAt',
  'endsAt',
  'dateZone',
  'terms',
  'renewal',
  'eligibility',
] as const satisfies ReadonlyArray<keyof Deal>;

// The extractor writes Chinese only. Keep token boundaries, punctuation and ordering:
// matching amounts or similar-looking words cannot establish the same contract.
const contractText = (value: unknown) =>
  (value as { zh: string } | null)?.zh.trim().replace(/[ \t]+/g, ' ') ?? null;

const same = (field: (typeof VOLATILE_FIELDS)[number], a: unknown, b: unknown): boolean => {
  if (field === 'startsAt' || field === 'endsAt') {
    return (
      a === b || (typeof a === 'string' && typeof b === 'string' && Date.parse(a) === Date.parse(b))
    );
  }
  if (field === 'benefitSummary' || field === 'howToClaim')
    return (a as { zh?: string } | null)?.zh === (b as { zh?: string } | null)?.zh;
  if (field === 'terms' || field === 'renewal' || field === 'eligibility')
    return contractText(a) === contractText(b);
  return a === b;
};

/**
 * Merge a re-extraction into the published deal. A null never erases a published value (a missing
 * fact on the page is not evidence it was removed). Returns the merged record and the field diff.
 */
export function mergeVolatile(
  before: Deal,
  extracted: Partial<Record<(typeof VOLATILE_FIELDS)[number], unknown>>,
): { deal: Deal; changes: FieldChange[] } {
  const merged: Record<string, unknown> = { ...before };
  const changes: FieldChange[] = [];
  for (const field of VOLATILE_FIELDS) {
    // Extraction intentionally leaves discount and lifetime summaries empty.
    if (
      field === 'benefitSummary' &&
      (before.offerType === 'discount' || before.offerType === 'lifetime') &&
      before.benefitSummary === null
    )
      continue;
    const after = extracted[field];
    if (after === undefined || after === null) continue;
    // Missing "no code needed" wording is not evidence that the code requirement appeared.
    if (field === 'noCode' && after === false) continue;
    if (same(field, before[field], after)) continue;
    merged[field] = after;
    changes.push({ field, before: before[field], after });
  }
  // A coupon code and noCode are mutually exclusive; the newly stated fact wins.
  if (merged.code && merged.noCode) {
    const codeChanged = changes.some((c) => c.field === 'code');
    merged.noCode = codeChanged ? false : before.noCode;
    const at = changes.findIndex((c) => c.field === 'noCode');
    if (at >= 0) changes.splice(at, 1);
    if (merged.noCode !== before.noCode)
      changes.push({ field: 'noCode', before: before.noCode, after: merged.noCode });
  }
  return { deal: merged as Deal, changes };
}

/** Explicit observations only; questions, conditions and negations require human review. */
export function statesOfferEnded(quote: string): boolean {
  if (
    /[?？]|\b(?:not|never|if|once|when|until|unless|whether|before|after)\b|n't\b|尚未|并未|还没|如果|若|是否/i.test(
      quote,
    )
  )
    return false;
  return /\b(?:offer|sale|deal|promotion|discount|campaign|coupon|code|event)\s+(?:(?:has|is|was)\s+)?(?:now\s+|already\s+)?(?:ended|expired|over|closed|finished|withdrawn|no longer (?:available|valid|accepted))\b|(?:活动|优惠码?|促销|折扣)(?:现已|已经|已)(?:结束|过期|截止|失效|下架)/i.test(
    quote,
  );
}

const PRICE_ROLES = {
  priceAmount:
    /(?<!\b(?:regular|original|list) )\b(?:now|only|pay|sale price|current price|discounted price|buy(?:\s+once)?\s+for|get(?:\s+(?:it|pro|lifetime|access))?\s+for|black\s+friday(?:\s+price)?|promo(?:\s+price)?|special(?:\s+price)?|deal(?:\s+price)?|lifetime(?:\s+(?:license|access|deal|plan))?|one[- ]time)\b|现价|到手价|活动价|售价|买断价|黑五价/i,
  originalAmount:
    /\b(?:regular(?!\s+(?:license|plan|edition|tier)\b)|original|was|instead of|list price|normally|usually|msrp|rrp)\b|原价|原價/i,
  discountAmount: /\b(?:save|saving|savings)\b|立减|省下|节省/i,
};
const PRICE_ROLE_BOUNDARY = new RegExp(
  `(?=${Object.values(PRICE_ROLES)
    .map((role) => role.source)
    .join('|')})`,
  'i',
);
const PROMO_CONTEXT =
  /\b(?:black friday|cyber monday|off|half price|sale|discount|promo|lifetime|save|deal|was|instead)\b|黑五|折扣|半价|优惠|立减/i;
const ORIGINAL_LABEL = new RegExp(
  `(?:${PRICE_ROLES.originalAmount.source})(?: price)?\\s*:?\\s*$`,
  'i',
);
const SALE_LABEL = new RegExp(`(?:${PRICE_ROLES.priceAmount.source})\\s*:?\\s*$`, 'i');

const SYMBOLS: Record<string, string> = {
  USD: 'US\\$',
  CAD: 'CA\\$|C\\$',
  AUD: 'AU\\$|A\\$',
  EUR: '€',
  GBP: '£',
  CNY: 'CN¥|RMB',
  JPY: 'JP¥',
};
const NON_USD_CURRENCY =
  /\b(?:CAD|AUD|NZD|HKD|SGD|EUR|GBP|CNY|JPY|RMB)\b|(?:CA|AU|NZ|HK|SG|MX|C|A)\$|€|£|¥/i;
const NON_USD_DOLLAR_CURRENCY = /\b(?:CAD|AUD|NZD|HKD|SGD|MXN)\b|(?:CA|AU|NZ|HK|SG|MX|C|A)\$/i;
const TIMEZONE_PATTERNS: Record<string, RegExp> = {
  UTC: /\b(?:utc|gmt)\b/i,
  'America/Los_Angeles': /\b(?:pacific|pst|pdt|pt)\b|太平洋时间/i,
  'America/New_York': /\b(?:eastern|est|edt|et)\b|美东时间/i,
  'America/Chicago': /\b(?:central|cst|cdt|ct)\b|美中时间/i,
  'Europe/London': /\b(?:gmt|bst|uk time)\b/i,
  'Europe/Berlin': /\b(?:cet|cest)\b/i,
  'Asia/Shanghai': /\b(?:beijing|china standard)\b|北京时间/i,
  'Asia/Tokyo': /\b(?:jst|tokyo)\b|日本时间/i,
  'Asia/Seoul': /\b(?:kst|seoul)\b|韩国时间/i,
};
const NUMERAL = '[0-9]+(?:[.,][0-9]+)*';

/** Only numbers attached to the unit count; ignore seat counts and other quantities. */
function unitAmounts(unit: string, quote: string) {
  const pattern = new RegExp(
    `(?<![\\p{L}0-9])(?:${unit})\\s*(${NUMERAL})(?![0-9]|[.,][0-9])|(?<![0-9.,])(${NUMERAL})\\s*(?:${unit})(?![\\p{L}0-9])`,
    'giu',
  );
  return [...quote.matchAll(pattern)];
}

function amountWithUnit(value: number, unit: string, quote: string): boolean {
  const matches = unitAmounts(unit, quote);
  return matches.length > 0 && matches.every((m) => numberAppears(value, m[1] ?? m[2] ?? ''));
}

const MONTHS = [
  'Jan(?:uary)?',
  'Feb(?:ruary)?',
  'Mar(?:ch)?',
  'Apr(?:il)?',
  'May',
  'Jun(?:e)?',
  'Jul(?:y)?',
  'Aug(?:ust)?',
  'Sep(?:t(?:ember)?)?',
  'Oct(?:ober)?',
  'Nov(?:ember)?',
  'Dec(?:ember)?',
];
const ANY_MONTH = `(?:${MONTHS.join('|')})`;
const ANY_DAY = /\d{1,2}(?:st|nd|rd|th)?/.source;
const WEEKDAY = '(?:(?:Mon|Tue(?:s)?|Wed(?:nes)?|Thu(?:rs)?|Fri|Sat(?:ur)?|Sun)(?:day)?,?\\s+)?';
const DATE_FIELDS = ['startsOn', 'endsOn', 'startsAt', 'endsAt'];
const RANGE_SEPARATOR = /\s*(?:-|–|—|~|to|through|until|至|到)\s*/.source;
const RANGE_FOLLOWS = new RegExp(`^${RANGE_SEPARATOR}(?=[A-Za-z0-9\\u4e00-\\u9fff])`, 'i');
const RANGE_PRECEDES = new RegExp(
  `(?:${WEEKDAY}(?:\\b(?:${ANY_MONTH} ${ANY_DAY}|${ANY_DAY} ${ANY_MONTH})(?:,? \\d{4})?|\\b\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\s*月\\s*\\d{1,2}\\s*日))${RANGE_SEPARATOR}$`,
  'i',
);

function dateInQuote(value: string, quote: string, start: boolean) {
  // Only accept a date directly attached to a role, or the matching endpoint of a range.
  if (/\b(?:not|previously|formerly|originally)\b|原定|并非|未定/i.test(quote)) return false;
  const role = start
    ? /(?:\b(?:starts?|begins?|from|valid|runs?|available|live)\b|开始(?:于)?|自)(?:\s+(?:on|at))?\s*[:：]?\s*$/i
    : /(?:\b(?:ends?|expires?|until(?: the end of)?|through|thru|to|after|before|by)\b|截止(?:至|于)?|截至|至|到)(?:\s+(?:on|at))?\s*[:：]?\s*$/i;
  const bound = (pattern: string) => {
    const dates = new RegExp(`(?<![a-z0-9])${WEEKDAY}(?:${pattern})(?![a-z0-9])`, 'gi');
    for (const match of quote.matchAll(dates)) {
      const before = quote.slice(0, match.index);
      const after = quote.slice(match.index + match[0].length);
      if (role.test(before)) return true;
      if (
        start
          ? RANGE_FOLLOWS.test(after) || /^\s*(?:起|开始)/.test(after)
          : RANGE_PRECEDES.test(before) || /^\s*(?:截止|结束|到期|ends?\b)/i.test(after)
      )
        return true;
    }
    return false;
  };
  if (bound(escapeRe(value))) return true;
  if (value.includes('T')) return false;
  const year = value.slice(0, 4);
  const monthNumber = Number(value.slice(5, 7));
  const dayNumber = Number(value.slice(8, 10));
  const month = MONTHS[monthNumber - 1];
  const ordinal = (dayNumber < 11 || dayNumber > 13) && ['st', 'nd', 'rd'][(dayNumber % 10) - 1];
  const day = `${dayNumber}(?:${ordinal || 'th'})?`;
  const chinese = `${monthNumber}\\s*月\\s*${dayNumber}\\s*日`;
  const monthDay = `${month} ${day}`;
  const dayMonth = `${day} ${month}`;
  const years = quote.match(/\b20\d{2}\b/g);
  // A year elsewhere can qualify a range, but never replace an explicit year on this endpoint.
  const yearless = !years || years.includes(year);
  const explicitYear = `(?:,\\s*|\\s+)${year}`;
  const yearSuffix = yearless ? `(?:${explicitYear}|(?!(?:,\\s*|\\s+)20\\d{2}\\b))` : explicitYear;
  if (bound(`(?:${monthDay}|${dayMonth})${yearSuffix}|${year}\\s*年\\s*${chinese}`)) return true;
  if (yearless && bound(`(?<!\\d{4}\\s*年\\s*)${chinese}`)) return true;
  // In “Nov 18–30” the bare end day inherits its month only from the left endpoint.
  return (
    !start &&
    new RegExp(
      `\\b${month} ${ANY_DAY}${RANGE_SEPARATOR}${day}${yearSuffix}(?![a-z0-9]| ${ANY_MONTH}\\b)`,
      'i',
    ).test(quote)
  );
}

// Normalize a small set of unambiguous grant phrases. Unknown conditions stay in the
// fingerprint, so a translation that drops a qualifier or changes a unit requires review.
function supportsBenefit(summary: string, quote: string) {
  const normalize = (s: string) =>
    fold(s)
      .toLowerCase()
      .replace(
        /new (?:customers|users) only|only (?:for )?new (?:customers|users)|仅限新(?:客户|用户)|限新客/g,
        ' NEWONLY ',
      )
      .replace(/([\d,.]+)\s*(?:美元|usd)/g, (_m, n) => `$${n}`)
      .replace(/(?:us\$|usd|美元)/g, '$')
      .replace(/(?:in )?(?:api )?credits?|(?:api\s*)?(?:赠金|试用金)/g, ' CREDIT ')
      .replace(/\bdays?\b|天/g, ' DAY ')
      .replace(/\btokens?\b|词元/g, ' TOKEN ')
      .replace(/get |receive |(?:可)?(?:获赠|获领|获得|领取)|可获/g, '')
      .replace(/[.!。！]$/, '')
      .replace(/[\s，:：;；()（）]/g, '');
  const a = normalize(summary),
    b = normalize(quote);
  return a.length > 0 && a === b;
}

function supports(field: string, deal: Deal, quote: string) {
  switch (field) {
    case 'benefitSummary':
      return !!deal.benefitSummary && supportsBenefit(deal.benefitSummary.zh, quote);
    case 'estimatedValue':
      return (
        deal.estimatedValue !== null &&
        !!deal.currency &&
        /worth|valued at|价值/i.test(quote) &&
        amountWithUnit(
          deal.estimatedValue,
          [deal.currency, SYMBOLS[deal.currency]].filter(Boolean).join('|'),
          quote,
        )
      );
    case 'priceAmount':
    case 'originalAmount':
    case 'discountAmount': {
      const value = deal[field];
      if (value === null || !deal.currency) return false;
      const dollar = ['USD', 'CAD', 'AUD'].includes(deal.currency);
      const currencyCode = dollar ? `${deal.currency}(?:\\s*\\$)?` : deal.currency;
      const unit = [currencyCode, SYMBOLS[deal.currency]].filter(Boolean).join('|');
      const allowBareUsd = deal.currency === 'USD' && !NON_USD_DOLLAR_CURRENCY.test(quote);
      // A single explicit CAD/AUD label can govern both dollar amounts in a pair.
      const qualifiedDollar =
        dollar &&
        deal.currency !== 'USD' &&
        codeAppears(deal.currency, quote) &&
        !/\bUSD\b|US\$/i.test(quote) &&
        !NON_USD_CURRENCY.test(quote.replaceAll(new RegExp(`\\b${deal.currency}\\b`, 'gi'), ''));
      const effectiveUnit = allowBareUsd || qualifiedDollar ? `${unit}|\\$` : unit;
      const matchesWithUnit = (segment: string, amount: number) =>
        amountWithUnit(amount, effectiveUnit, segment);
      const clauses = quote.split(PRICE_ROLE_BOUNDARY);
      if (field === 'priceAmount' || field === 'originalAmount') {
        const orig = deal.originalAmount;
        const sale = deal.priceAmount;
        const parts = quote.split(/\s*(?:→|->|=>)\s*/);
        if (parts.length === 2) {
          const [beforeText = '', afterText = ''] = parts;
          const leftAmounts = unitAmounts(effectiveUnit, beforeText);
          const leftOk =
            orig !== null &&
            leftAmounts.length > 0 &&
            numberAppears(orig, leftAmounts.at(-1)?.[1] ?? leftAmounts.at(-1)?.[2] ?? '');
          const rightAmounts = unitAmounts(effectiveUnit, afterText);
          const firstRightClause = afterText.split(/[,;]|(?:\bthen\b|\bafter\b)/i)[0] ?? afterText;
          const bareRightNum = firstRightClause.match(
            new RegExp(`(?<![\\d.,])${NUMERAL}(?![\\d.,])`),
          )?.[0];
          const arrowRightOk =
            sale !== null &&
            (rightAmounts.length > 0
              ? numberAppears(sale, rightAmounts[0]?.[1] ?? rightAmounts[0]?.[2] ?? '')
              : !/[€£¥$]|\b[A-Z]{3}\b/.test(firstRightClause) &&
                !NON_USD_CURRENCY.test(firstRightClause) &&
                bareRightNum !== undefined &&
                numberAppears(sale, bareRightNum));
          return orig !== null && sale !== null && orig > sale && leftOk && arrowRightOk;
        }
        if (orig !== null && sale !== null && orig > sale && PROMO_CONTEXT.test(quote)) {
          // A role with a single price takes precedence over the order lost with <del> markup.
          if (
            clauses.some(
              (clause) =>
                (PRICE_ROLES.originalAmount.test(clause) && matchesWithUnit(clause, sale)) ||
                (PRICE_ROLES.priceAmount.test(clause) && matchesWithUnit(clause, orig)),
            )
          )
            return false;
          const amounts = unitAmounts(effectiveUnit, quote);
          for (let i = 0; i + 1 < amounts.length; i++) {
            const first = amounts[i];
            const second = amounts[i + 1];
            if (!first || !second) continue;
            if (quote.slice(first.index + first[0].length, second.index).trim()) continue;
            const left = first[1] ?? first[2] ?? '';
            const right = second[1] ?? second[2] ?? '';
            const label = quote.slice(0, first.index);
            if (numberAppears(sale, left) && numberAppears(orig, right)) {
              if (!ORIGINAL_LABEL.test(label)) return true;
              continue;
            }
            // A promo heading can introduce either order. An explicit sale price labels the first amount.
            const saleLabel = label.match(SALE_LABEL)?.[0];
            const explicitSale =
              saleLabel && (!PROMO_CONTEXT.test(saleLabel) || /price\b/i.test(saleLabel));
            if (numberAppears(orig, left) && numberAppears(sale, right) && !explicitSale) {
              return true;
            }
          }
        }
      }
      // Keep adjacent amounts with their own role: "regular USD 50, now USD 29".
      return clauses.some(
        (clause) => PRICE_ROLES[field].test(clause) && matchesWithUnit(clause, value),
      );
    }
    case 'discountPercent':
      return (
        deal.discountPercent !== null &&
        /\b(?:off|save|savings?|discount)\b|折扣|优惠|减免/i.test(quote) &&
        amountWithUnit(deal.discountPercent, '%|percent', quote)
      );
    case 'code':
      return deal.code !== null && codeAppears(deal.code, quote, true);
    case 'startsOn':
    case 'endsOn':
    case 'startsAt':
    case 'endsAt':
      return deal[field] !== null && dateInQuote(deal[field], quote, field.startsWith('starts'));
    case 'observedEndedAt':
      return statesOfferEnded(quote);
    case 'dateZone':
      return (
        deal.dateZone !== null &&
        (quote.includes(deal.dateZone) || (TIMEZONE_PATTERNS[deal.dateZone]?.test(quote) ?? false))
      );
    case 'observedLiveOn':
      return (
        deal.observedLiveOn === deal.checkedOn &&
        /available now|offer is live|sale is live|currently available|即日起|现已开启|正在进行/i.test(
          quote,
        ) &&
        !/not available|no longer|previously|expired|已结束|已过期/i.test(quote)
      );
    case 'currency':
      return deal.currency !== null && codeAppears(deal.currency, quote);
    default:
      // Non-numeric fields still need a field-specific merchant quote; the auditor checks its meaning.
      return true;
  }
}

/** Check benefit wording and stated value against quotes already matched to the sources. */
export function hasBenefitEvidence(deal: Deal, evidence: Evidence[]): boolean {
  return (['benefitSummary', 'estimatedValue'] as const).every(
    (field) =>
      deal[field] == null ||
      evidence.some((e) => e.field === field && supports(field, deal, fold(e.quote))),
  );
}

/** Compare the complete list, not a substring, a count alone, or the top tier's MSRP. */
export function matchesTier(deal: Deal, quote: string) {
  const summary = deal.benefitSummary?.zh;
  const match = /^Humble Bundle \| Sale price: USD (\d+(?:\.\d+)?) \| (\d+) items: (\[.*\])$/.exec(
    quote,
  );
  if (!summary || deal.currency !== 'USD' || !match?.[3] || Number(match[1]) !== deal.priceAmount)
    return false;
  let items: unknown;
  try {
    items = JSON.parse(match[3]);
  } catch {
    return false;
  }
  if (
    !Array.isArray(items) ||
    !items.length ||
    items.length !== Number(match[2]) ||
    !items.every((item) => typeof item === 'string' && item.trim())
  )
    return false;
  const offer =
    /^(?:支付(?:至少)?)?\s*\$(\d+(?:\.\d{1,2})?)\s*[，,]?\s*(?:可?获得|入门档含|包含)\s*(.+)。$/u.exec(
      summary,
    );
  if (!offer?.[2] || Number(offer[1]) !== deal.priceAmount) return false;
  const content = offer[2];
  const books = /^(\d+)\s*本(?:电子书：)?(《.+》)$/.exec(content);
  if (books)
    return (
      Number(books[1]) === items.length &&
      books[2] === items.map((title) => `《${title}》`).join('')
    );
  const list = /^(\d+)\s*项(?:内容|素材|学习资源|微缩模型素材)?：(.+)$/.exec(content);
  const joined = items.join('、');
  const lastAnd = items.length > 1 ? `${items.slice(0, -1).join('、')} 和 ${items.at(-1)}` : joined;
  if (list) return Number(list[1]) === items.length && (list[2] === joined || list[2] === lastAnd);
  return (
    items.length === 2 && (content === `${lastAnd} 两项内容` || content === `${lastAnd} 两项素材`)
  );
}

const prepaidRow =
  /^Premium NVMe 6 GB \| data-t=24 \| data-reg=def \$(\d+\.\d{2})\/mo \$(\d+\.\d{2}) per 24 mo \| data-reg=sg \$(\d+\.\d{2})\/mo \$(\d+\.\d{2}) per 24 mo$/;

/** Only this structured merchant row can regenerate the regional terms verbatim. */
export function prepaidTerms(deal: Deal, quote: string) {
  if (
    deal.merchantUrl !== 'https://xcloud.host/vps-hosting/' ||
    deal.currency !== 'USD' ||
    deal.billing !== 'other' ||
    deal.plan.zh !== 'Premium NVMe 6 GB · 24 个月预付'
  )
    return;
  const term = prepaidRow.exec(quote);
  if (!term || deal.priceAmount !== Number(term[2])) return;
  return {
    monthly: term[1],
    zh: `限新购 Premium NVMe 6 GB。华盛顿特区节点须预付 24 个月 US$${term[2]}，月均 US$${term[1]}。新加坡节点同期预付 US$${term[4]}，月均 US$${term[3]}。`,
  };
}

/** Re-read sensitive values in context, including text omitted by an ellipsis. */
function sourceSupports(deal: Deal, evidence: Evidence, text: string, lines: Set<string>): boolean {
  const { field } = evidence;
  const quote = fold(evidence.quote);
  if (
    field === 'existingUsers' &&
    isSlashtypeCampaign(deal.merchantUrl) &&
    evidence.url === deal.merchantUrl &&
    deal.code &&
    evidence.quote === freeUpgrade(deal.code)
  ) {
    const record = lifetimeRecord(deal);
    return (
      !!record &&
      lines.has(record) &&
      lines.has(evidence.quote) &&
      deal.eligibility?.zh === freeEligibility
    );
  }
  if (
    quote.startsWith('Slashtype Flight:') &&
    isSlashtypeCampaign(deal.merchantUrl) &&
    evidence.url === deal.merchantUrl &&
    (field === 'endsAt' || field === 'observedLiveOn')
  ) {
    return (
      lines.has(evidence.quote) &&
      evidence.quote === lifetimeRecord(deal) &&
      (field !== 'observedLiveOn' || deal.observedLiveOn === deal.checkedOn)
    );
  }
  if (
    field === 'priceAmount' &&
    evidence.url === 'https://xcloud.host/vps-hosting/' &&
    deal.merchantUrl === evidence.url &&
    deal.currency === 'USD' &&
    deal.plan.zh === 'Premium NVMe 6 GB · 24 个月预付' &&
    text.includes(quote)
  ) {
    const term = prepaidRow.exec(quote);
    if (term) return Number(term[2]) === deal.priceAmount;
  }
  // A single payment on a dated promotion, followed by the post-sale price.
  // Never use a recurring renewal, an isolated pair of numbers or another territory.
  if (
    (field === 'priceAmount' || field === 'originalAmount') &&
    deal.billing === 'one_time' &&
    deal.oneTime &&
    deal.currency === 'USD' &&
    deal.endsOn &&
    text.includes(quote) &&
    !NON_USD_DOLLAR_CURRENCY.test(text)
  ) {
    const pair =
      /^\$(\d+(?:\.\d{1,2})?)\s*one-time(?:, (?:solo or )?per (?:team )?seat)?, (until \d{1,2} [a-z]{3,9}(?: 20\d{2})?); then \$(\d+(?:\.\d{1,2})?)$/i.exec(
        quote,
      );
    if (pair?.[2] && lines.has(evidence.quote) && dateInQuote(deal.endsOn, pair[2], false))
      return Number(pair[1]) === deal.priceAmount && Number(pair[3]) === deal.originalAmount;
  }
  if (deal.merchantUrl === evidence.url && text.includes(quote)) {
    if (evidence.url === 'https://trydeals.online/' && deal.offerType === 'bundle') {
      // The comparison is the sum of individual apps, not a former bundle price.
      const kit =
        /^Lasso, Replay, Glimpse and Tomato for \$(\d+\.\d{2}) once, tax included, instead of \$\d+\.\d{2}\.$/.exec(
          quote,
        );
      if (kit && (field === 'priceAmount' || field === 'benefitSummary'))
        return (
          deal.currency === 'USD' &&
          text.includes('Paddle checkout · USD · Tax included') &&
          deal.priceAmount === Number(kit[1]) &&
          deal.originalAmount === null &&
          deal.billing === 'one_time' &&
          deal.benefitSummary?.zh ===
            `含税买断价 $${kit[1]}，包含 Lasso、Replay、Glimpse 和 Tomato。`
        );
      if (
        field === 'endsAt' &&
        quote === 'The offer ends at midnight Pacific time after January 1.'
      ) {
        const year = /Through January 1, (20\d{2}) · Pacific time/.exec(text)?.[1];
        return (
          !!year &&
          deal.dateZone === 'America/Los_Angeles' &&
          deal.endsOn === `${year}-01-01` &&
          !!deal.endsAt &&
          Date.parse(deal.endsAt) === Date.parse(`${year}-01-02T00:00:00-08:00`)
        );
      }
    }
    if (
      evidence.url === 'https://granular.build/deal/' &&
      (field === 'endsAt' || field === 'endsOn')
    ) {
      const deadline = /^Sunday (\d{1,2}) January (20\d{2}) at 23:59 UK time\.$/.exec(quote);
      if (deadline?.[1] && deal.dateZone === 'Europe/London' && deal.endsAt) {
        const day = `${deadline[2]}-01-${deadline[1].padStart(2, '0')}`;
        return (
          deal.billing === 'one_time' &&
          deal.currency === 'USD' &&
          text.includes(
            `Granular Pro | Pro Lifetime | USD ${deal.priceAmount?.toFixed(2)} | priceValidUntil=${day}`,
          ) &&
          deal.endsOn === day &&
          Date.parse(deal.endsAt) === Date.parse(`${day}T23:59:00Z`)
        );
      }
    }
    if (evidence.url === 'https://railway.com/pricing' && field === 'benefitSummary') {
      const trial = /^Trial: higher limits and \$(\d+) in credits for your first (\d+) days$/.exec(
        quote,
      );
      if (trial)
        return (
          deal.offerType === 'free_trial' &&
          deal.benefitSummary?.zh ===
            `前 ${trial[2]} 天试用可获 $${trial[1]} 额度和更高的资源上限。`
        );
    }
    if (deal.currency === 'USD' && (field === 'priceAmount' || field === 'originalAmount')) {
      const firstYear =
        /^(?:Etona Pro's first year is|Your first year of Pro annual for) \$(\d+(?:\.\d{2})?)(?: \(\$[\d.]+\/month\))? instead of \$(\d+(?:\.\d{2})?)$/.exec(
          quote,
        );
      if (
        firstYear &&
        text
          .split(quote)
          .slice(1)
          .every((part) => !/^[\d.,]/.test(part)) &&
        deal.billing === 'first_year' &&
        ['https://etona.app/', 'https://claudekit.app/pricing'].includes(evidence.url)
      )
        return (
          Number(firstYear[1]) === deal.priceAmount && Number(firstYear[2]) === deal.originalAmount
        );
      const wins =
        /^(\d+)% OFF Christmas Offer Ends .+? Wins Single \$[\d.]+ \$[\d.]+ Wins Pro \$(\d+\.\d{2}) \$(\d+\.\d{2})$/.exec(
          quote,
        );
      if (wins && evidence.url === 'https://wins.cool/' && /^Pro\b/.test(deal.plan.zh))
        return (
          Number(wins[1]) === deal.discountPercent &&
          Number(wins[2]) === deal.originalAmount &&
          Number(wins[3]) === deal.priceAmount
        );
      const app = /^Note notes & widget \$(\d+\.\d{2}) Share$/.exec(quote);
      if (app && evidence.url === 'https://apps.apple.com/us/app/note/id1602765272')
        return (
          field === 'priceAmount' &&
          Number(app[1]) === deal.priceAmount &&
          deal.billing === 'one_time'
        );
    }
    if (
      evidence.url === 'https://claudekit.app/pricing' &&
      ['endsAt', 'dateZone'].includes(field) &&
      quote.startsWith('Holiday price · ends Dec 31, 11:59 PM India time') &&
      deal.endsAt &&
      deal.endsOn?.endsWith('-12-31')
    ) {
      const year = Number(deal.endsOn.slice(0, 4));
      return (
        deal.dateZone === 'Asia/Kolkata' &&
        text.includes(`Price change: 00:00 India time on Jan 1, ${year + 1}`) &&
        Date.parse(deal.endsAt) === Date.parse(`${deal.endsOn}T23:59:00+05:30`)
      );
    }
  }
  // The merchant supplies an absolute epoch. The date and display zone must
  // describe that same instant, including a possible next-day rollover in China.
  if (
    deal.merchantUrl === evidence.url &&
    /^https:\/\/lizhi\.shop\/products\/[\w-]+$/.test(evidence.url) &&
    ['endsOn', 'endsAt', 'dateZone'].includes(field) &&
    quote.startsWith('活动倒计时截止:')
  ) {
    const timer = /^活动倒计时截止:(\S+) \(Unix (\d{10})\)$/.exec(quote);
    if (!timer || !text.includes(quote) || !deal.endsAt || deal.dateZone !== 'Asia/Shanghai')
      return false;
    const instant = new Date(Number(timer[2]) * 1000);
    return (
      timer[1] === instant.toISOString() &&
      Date.parse(deal.endsAt) === instant.getTime() &&
      deal.endsOn === calendarDay(instant, deal.dateZone)
    );
  }
  if (
    deal.offerType === 'bundle' &&
    /^https:\/\/www\.humblebundle\.com\/(books|software)\/[\w-]+$/.test(evidence.url)
  ) {
    // Only the full, verbatim structured record can establish a UTC sale window.
    if (DATE_FIELDS.includes(field) && quote.startsWith('bundlePage:')) {
      const window = /^bundlePage: startDate=(\S+) endDate=(\S+)$/.exec(quote);
      if (!window || !text.includes(quote)) return false;
      const start = window[1] ?? '';
      const end = window[2] ?? '';
      if (!(Date.parse(start) < Date.parse(end)) || !start.endsWith('Z') || !end.endsWith('Z'))
        return false;
      const value = deal[field as 'startsOn' | 'endsOn' | 'startsAt' | 'endsAt'];
      const endpoint = field.startsWith('starts') ? start : end;
      return (
        !!value &&
        (field.endsWith('At')
          ? Date.parse(value) === Date.parse(endpoint)
          : value === endpoint.slice(0, 10))
      );
    }
    if (field === 'benefitSummary' && evidence.quote.startsWith('Humble Bundle |')) {
      return text.includes(quote) && matchesTier(deal, evidence.quote);
    }
  }
  // A verbatim quote with the opposite meaning must not pass on the review score alone.
  if (field === 'existingUsers') {
    return (
      !/new (?:users|customers|accounts|subscribers) only|only (?:for )?new |not (?:available |eligible )?for existing|existing (?:users|customers|accounts) (?:are )?(?:not |ineligible|excluded|cannot)|not (?:for|valid for|open to) (?:current|existing)|仅限新|老用户不可|老用户不适用/i.test(
        quote,
      ) &&
      /existing|current (?:customers|users|subscribers|plan)|renew (?:your|an)|extend your|(?:used|valid|applies|available) for (?:purchasing )?(?:additional seats and )?upgrades|no es una promoción exclusiva para nuevos clientes|老用户|已有|现有|新老|续费/i.test(
        quote,
      )
    );
  }
  if (field === 'noCode' && deal.noCode)
    return (
      /no (?:promo |coupon |discount )?code|without (?:a )?(?:promo |coupon )?code|(?:discount|price|code|coupon)[^.;!?]{0,65}(?:automatic(?:ally)?|auto[- ]applied)|automatically (?:applied|discounted)|无需(?:输入|使用)?(?:优惠|折扣)?码|自动(?:应用|优惠|折扣)/i.test(
        quote,
      ) &&
      !/\bnot (?:applied )?automatically|\bnot auto[- ]applied|no code (?:will )?work|不自动/i.test(
        quote,
      )
    );
  if (field === 'billing' || (field === 'oneTime' && deal.oneTime)) {
    if (field === 'billing' && lines.has(evidence.quote) && includesFirstTerm(deal, evidence.quote))
      return true;
    const month = /\bmonth(?:ly)?\b|\/mo\b|月付|每月/i.test(quote);
    const year = /(?<!new )\b(?:annual(?:ly)?|year(?:ly)?)\b|\/yr\b|年付|每年/i.test(quote);
    const once =
      /one[- ]time|one payment|(?:pay|paid) once|licen[cs]e for life|lifetime|perpetual|一次性|买断|终身/i.test(
        quote,
      );
    if (
      (field === 'oneTime' || deal.billing === 'one_time') &&
      !once &&
      (year || month || /subscription|订阅/i.test(quote))
    )
      return false;
    if (deal.billing === 'year' && month && !year) return false;
    if (deal.billing === 'month' && year && !month) return false;
    if (deal.billing === 'first_year' && /first month|首月/i.test(quote)) return false;
    if (deal.billing === 'first_month' && /first year|首年/i.test(quote)) return false;
    if (deal.billing === 'first_year' && month && !year) return false;
    if (deal.billing === 'first_month' && year && !month) return false;
    if (
      (deal.oneTime || deal.billing === 'one_time') &&
      /(?:not (?:a )?one[- ]time|not (?:a )?lifetime|renews automatically|自动续费|非买断)/i.test(
        quote,
      )
    )
      return false;
  }
  if (
    (field === 'priceAmount' || field === 'originalAmount') &&
    ['year', 'first_year', 'first_term'].includes(deal.billing) &&
    /(?:\/\s*(?:mo(?:nth)?|月)\b|per month|月均|每月)/i.test(quote) &&
    !/(?:\/\s*(?:yr|year)|annual total|per year|总价|年费)/i.test(quote)
  )
    return false;
  if (field === 'priceAmount' || field === 'originalAmount' || field === 'discountPercent') {
    // Identify a conflicting named tier even if the model truncated the SKU out of its quote.
    const tier = /\b(basic|starter|personal|solo|pro(?: plus)?|team|business|enterprise)\b/i;
    const expected = tier.exec(deal.plan.zh)?.[1];
    if (expected) {
      const found = tier.exec(quote)?.[1];
      if (found && found.toLowerCase() !== expected.toLowerCase()) return false;
      if (!found) {
        const offset = text.indexOf(quote);
        const prefix = text.slice(Math.max(0, offset - 50), offset);
        const label =
          /\b(basic|starter|personal|solo|pro(?: plus)?|team|business|enterprise)\s*:?\s*$/i.exec(
            prefix,
          )?.[1];
        if (label && label.toLowerCase() !== expected.toLowerCase()) return false;
      }
    }
  }
  if (!supports(field, deal, quote)) return false;
  const date = DATE_FIELDS.includes(field);
  const price = field === 'priceAmount' || field === 'originalAmount';
  const parts = quote.split(ELLIPSIS);
  if (!date && !price && field !== 'code' && parts.length === 1) return true;
  const [first, ...rest] = parts.filter(Boolean).map((part) => new RegExp(escapeRe(part), 'giu'));
  if (!first) return false;
  for (const match of text.matchAll(first)) {
    let end = match.index + match[0].length;
    for (const pattern of rest) {
      pattern.lastIndex = end;
      if (!pattern.exec(text)) return false;
      end = pattern.lastIndex;
    }
    let excerpt = text.slice(match.index, end);
    if (date) {
      // A shortened quote cannot erase an explicit year or cut a day number in half.
      const before = text.slice(0, match.index).match(/20\d{2}\s*年\s*$/)?.[0] ?? '';
      const after =
        text.slice(end).match(/^\d*(?:st|nd|rd|th)?(?:(?:,\s*|\s+)20\d{2}\b)?/i)?.[0] ?? '';
      excerpt = before + excerpt + after;
    } else if (field === 'code') {
      excerpt = text.slice(Math.max(0, match.index - 1), end + 1);
    } else if (price) {
      if (/\d$/.test(excerpt)) excerpt += text.slice(end).match(/^\d*(?:[.,]\d+)*/)?.[0] ?? '';
      const qualifier = text
        .slice(0, match.index)
        .match(
          /\b(?:USD|CAD|AUD|NZD|HKD|SGD|EUR|GBP|CNY|JPY|(?:regular|original|list)(?: price)?)\s*$/i,
        );
      if (qualifier) excerpt = qualifier[0] + excerpt;
    }
    if (supports(field, deal, excerpt)) return true;
  }
  return false;
}

/** Verify each claim against the exact merchant snapshot, even when replaying stored evidence. */
export function missingMerchantEvidence(
  deal: Deal,
  changes: FieldChange[],
  evidence: Evidence[],
  page: Source,
  binding?: AuditInputs['priceBinding'],
): string[] {
  const { kept } = verifyEvidence(
    evidence.filter((e) => e.url === page.url),
    [page],
  );
  const observed = deal.observedEndedAt ? Date.parse(deal.observedEndedAt) : NaN;
  // Humble replaces the whole purchase panel with a dated end notice. Only a
  // status observation can rely on it. Never infer prices or verify the old deal.
  if (
    page.url === deal.merchantUrl &&
    /^https:\/\/www\.humblebundle\.com\/(books|software)\/[\w-]+$/.test(page.url) &&
    deal.offerType === 'bundle' &&
    observed <= Date.now() &&
    changes.some(
      (c) => c.field === 'observedEndedAt' && c.before === null && c.after === deal.observedEndedAt,
    ) &&
    changes.every((c) => c.field === 'observedEndedAt' || c.field === 'checkedOn') &&
    !/Add to Cart|bundlePage:|Offer Ends in/i.test(page.text) &&
    kept.some((e) => {
      if (e.field !== 'observedEndedAt' || !page.text.split('\n').includes(e.quote)) return false;
      const dates =
        /^Offer Ended ([A-Z][a-z]+ \d{1,2}, \d{4}) - ([A-Z][a-z]+ \d{1,2}, \d{4})$/.exec(e.quote);
      if (!dates?.[1] || !dates[2]) return false;
      const end = Date.parse(`${dates[2]} UTC`);
      return Date.parse(`${dates[1]} UTC`) < end && end + 86400000 < observed;
    })
  )
    return [];
  const fields = new Set<string>(
    [
      'benefitSummary',
      'howToClaim',
      'estimatedValue',
      'priceAmount',
      'originalAmount',
      'discountPercent',
      'discountAmount',
      'code',
      'startsOn',
      'endsOn',
      'startsAt',
      'endsAt',
      'renewal',
      'eligibility',
      'dateZone',
    ].filter((field) => deal[field as keyof Deal] != null),
  );
  if (!changes.length && deal.observedLiveOn) fields.add('observedLiveOn');
  if (deal.billing !== 'other') fields.add('billing');
  for (const field of ['oneTime', 'existingUsers', 'noCode'] as const)
    if (deal[field]) fields.add(field);
  for (const { field } of changes) if (field !== 'checkedOn') fields.add(field);
  const text = fold(page.text);
  const lines = new Set(page.text.split('\n').map((l) => l.trim()));
  const trial = page.url === deal.merchantUrl && trialFacts(deal, page.text);
  const gaps = [...fields].filter(
    (field) =>
      !kept.some((e) => {
        if (e.field !== field) return false;
        if (boundField(deal, e, page.text, binding)) return true;
        if (
          (field === 'benefitSummary' ||
            (field === 'estimatedValue' &&
              page.url === 'https://azure.microsoft.com/en-us/free/students/')) &&
          page.url === deal.merchantUrl &&
          matchesProgram(deal, page.text, e.quote)
        )
          return true;
        if (trial && field === 'benefitSummary' && e.quote === trial.offer)
          return deal.benefitSummary?.zh === trial.summary;
        if (trial && field === 'existingUsers') return e.quote === trial.account;
        return sourceSupports(deal, e, text, lines);
      }),
  );
  if (!kept.length && !gaps.length) gaps.push('商家引文');
  return gaps;
}
