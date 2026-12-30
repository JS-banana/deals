import { billingIssue, type Deal, discountIssue } from '@deals/core';
import type { AuditInputs, Evidence } from '@deals/db';
import type { Page } from './fetcher.ts';
import { sha256 } from './util.ts';

type Binding = NonNullable<AuditInputs['priceBinding']>;
/** A single percentage explicitly enumerating all eligible first terms.
 * A monthly price can never establish an annual total. */
export function includesFirstTerm(d: Deal, line: string) {
  if (
    !d.discountPercent ||
    d.priceAmount !== null ||
    d.originalAmount !== null ||
    !['first_month', 'first_year'].includes(d.billing) ||
    d.oneTime
  )
    return false;
  const sale =
    /^(?:[A-Za-z -]{1,28} sale: )?(\d{1,2})% off (?:your |the )?first month(?:, first year or lifetime| or first year)\.(?: Ends [A-Za-z]+ \d{1,2}(?:, 20\d{2})?\.)?$/i.exec(
      line,
    );
  return !!sale && Number(sale[1]) === d.discountPercent;
}
const money = /[$€£][0-9]/;
const symbols: Record<string, string> = { USD: '$', EUR: '€', GBP: '£' };
const number = (s: string) => Number(s.replaceAll(',', ''));
// Formatting spans may separate a currency symbol, unit or punctuation.
// Never concatenate two digit sequences.
const layout = (text: string) =>
  text
    .replace(/\s+/g, ' ')
    .replace(/([$€£]) (?=\d)/g, '$1')
    .replace(/ (?=\/mo\b|, was )/g, '')
    .replace(/(\d)([$€£]|pay once|one-time)/g, '$1 $2');
const amount = (s: string | undefined, expected: number | null, currency: string) => {
  const match = s?.match(/^([$€£])(\d+(?:,\d{3})*(?:\.\d{1,2})?)$/);
  return !!match?.[2] && match[1] === symbols[currency] && number(match[2]) === expected;
};

// Parse whole lines, never a bag of numbers. The price role and billing
// interval have to be explicit in the same unit as the named plan.
function parsePair(d: Deal, label: string, quote: string): Binding['kind'] | null {
  if (
    !d.currency ||
    d.priceAmount === null ||
    !d.originalAmount ||
    d.priceAmount >= d.originalAmount ||
    billingIssue(d) ||
    discountIssue(d) ||
    !label ||
    /[\r\n]/.test(label)
  )
    return null;
  const [title, ...body] = quote.split('\n');
  if (title !== label) return null;
  const currency = d.currency;
  const pair = (sale?: string, list?: string) =>
    amount(sale, d.priceAmount, currency) && amount(list, d.originalAmount, currency);
  if (d.billing === 'month' && body.length === 2) {
    const sale = /^(\S+)\s*\/(?:mo|month)$/i.exec(body[0] ?? '');
    const list = /^(?:was|regular) (\S+) (?:a|per) month$/i.exec(body[1] ?? '');
    if (pair(sale?.[1], list?.[1])) return 'monthly';
  }
  if (d.billing === 'year') {
    const annual = /^(\S+) billed annually, (?:was|regular) (\S+)$/i.exec(body.at(-1) ?? '');
    if (!pair(annual?.[1], annual?.[2])) return null;
    if (body.length === 1) return 'annual';
    // Optional explicitly labelled monthly equivalents must agree with BOTH totals.
    const rates = /^Was (\S+) per month\. Now (\S+)\/mo$/.exec(body[2] ?? '');
    if (
      body.length === 4 &&
      d.discountPercent &&
      body[0] === `${d.discountPercent}% off` &&
      /^For [^$€£\d]{2,72}$/.test(body[1] ?? '') &&
      rates &&
      amount(rates[1], d.originalAmount / 12, d.currency) &&
      amount(rates[2], d.priceAmount / 12, d.currency)
    )
      return 'annual';
  }
  if (d.billing === 'first_year' && (body.length === 2 || body.length === 3)) {
    if (body.length === 3 && !/^[^$€£¥%]{1,180}$/.test(body[0] ?? '')) return null;
    const sale = /^(\S+) \/(?:1st|first) year Save (\S+)$/.exec(body.at(-2) ?? '');
    const regular = /^Standard annual (\S+) · Renews at (\S+)\/yr$/.exec(body.at(-1) ?? '');
    if (
      pair(sale?.[1], regular?.[1]) &&
      amount(sale?.[2], d.discountAmount, d.currency) &&
      amount(regular?.[2], d.originalAmount, d.currency)
    )
      return 'intro';
  }
  if (d.billing === 'one_time' && d.oneTime && d.discountPercent && body.length === 2) {
    const match = /^([$€£][\d,.]+)\s*([$€£][\d,.]+)\s*(?:pay once|once|one-time)$/i.exec(
      body[0] ?? '',
    );
    if (pair(match?.[2], match?.[1]) && body[1] === `Save ${d.discountPercent}%`) return 'once';
  }
  return null;
}

export function bindPrices(d: Deal, page: Page, label: string): Binding | undefined {
  if (
    !page.structure ||
    page.error ||
    page.status !== 200 ||
    page.unsupportedStructure ||
    page.url !== d.merchantUrl ||
    !label ||
    label.length > 160 ||
    !d.currency ||
    !symbols[d.currency] ||
    (d.currency === 'USD' &&
      /(?:\b(?:CAD|HKD|NZD|AUD|SGD|CNY|JPY)\b|(?:CA|AU|HK|NZ|\bS)\$)/i.test(page.text))
  )
    return;
  const { blocks, units, structureHash, priceSections } = page.structure;
  const indexes = blocks.flatMap((b, i) => (b.label === label ? [i] : []));
  const lines = page.text.split('\n');
  const positions = lines.flatMap((line, i) =>
    line === label && lines.slice(i + 1, i + 5).some((l) => money.test(l)) ? [i] : [],
  );
  const currency = d.currency;
  const pos = positions[0];
  if (indexes.length > 1 || positions.length !== 1 || pos === undefined) return;
  const card = units.filter((u) => u.block === indexes[0]);
  const hits: Binding[] = [];
  const owned = priceSections.filter((s) => s.label === label);
  for (const length of [2, 3, 4, 5]) {
    if (pos + length > lines.length) continue;
    const quote = lines.slice(pos, pos + length).join('\n');
    const kind = parsePair(d, label, quote);
    if (!kind) continue;
    if (kind !== 'intro') {
      const section = owned[0];
      if (
        !section ||
        owned.length !== 1 ||
        section.struck.some((s) => amount(s, d.priceAmount, currency)) ||
        !layout(section.text).startsWith(layout(quote))
      )
        continue;
    }
    if (kind === 'intro') {
      // A descriptive line between the title and price needs an actual
      // article/row boundary. Check the struck original and coupon inside it.
      const prices = card.filter((u) => money.test(u.text));
      if (
        !d.code ||
        owned.length !== 1 ||
        !owned[0] ||
        (owned[0].text.match(/[$€£]\s*\d/g) ?? []).length !== 4 ||
        prices.length !== 4 ||
        !card.some((u) => u.text === d.code) ||
        prices[0]?.tag !== 'strong' ||
        !amount(prices[0]?.text, d.priceAmount, d.currency) ||
        !amount(prices.at(-1)?.text, d.originalAmount, d.currency) ||
        !['s', 'del'].includes(prices.at(-1)?.tag ?? '') ||
        !prices.every((u) => quote.includes(u.text)) ||
        !/\bUSD\b|US dollars/i.test(page.text)
      )
        continue;
    } else if (kind === 'once') {
      const alternative = label.split(' · ')[0];
      if (
        !alternative ||
        !owned[0]?.struck.some((s) => amount(s, d.originalAmount, currency)) ||
        !lines.slice(pos + 3, pos + 7).includes(`Buy ${alternative}`) ||
        !page.text.includes(`${alternative} ${symbols[d.currency]}${d.priceAmount} for `) ||
        (d.currency === 'USD' && !/\bUSD\b|US dollars/i.test(page.text))
      )
        continue;
    } else if (
      card.some((u) => ['s', 'del'].includes(u.tag) && amount(u.text, d.priceAmount, currency))
    )
      continue;
    hits.push({ version: 1, label, quote, pageHash: sha256(page.text), structureHash, kind });
  }
  if (hits.length === 1) return hits[0];
}

export function boundField(d: Deal, e: Evidence, text: string, binding?: Binding) {
  if (
    binding?.version !== 1 ||
    !binding.structureHash ||
    binding.quote !== e.quote ||
    e.url !== d.merchantUrl ||
    !['priceAmount', 'originalAmount', 'discountAmount', 'billing'].includes(e.field) ||
    (e.field === 'discountAmount' && binding.kind !== 'intro')
  )
    return false;
  return (
    binding.pageHash === sha256(text) &&
    text.includes(e.quote) &&
    parsePair(d, binding.label, e.quote) === binding.kind
  );
}

// A coupon is a join key only when a single card owns it, a same-section
// term explicitly lists its amount and cadence, and the order conditions
// enumerate it again. Never use proximity or a matching number by itself.
export function campaignClaims(
  d: Deal,
  scope: string,
  merchant: Pick<Page, 'url' | 'text' | 'structure'>,
  kept: Evidence[],
  binding?: Binding,
) {
  const fields = new Set<string>();
  const { structure, text, url } = merchant;
  const code = d.code;
  if (
    !structure ||
    !code ||
    binding?.kind !== 'intro' ||
    binding.label !== scope ||
    structure.structureHash !== binding.structureHash ||
    !d.discountAmount ||
    !d.originalAmount ||
    d.currency !== 'USD' ||
    !d.priceAmount ||
    d.oneTime ||
    d.existingUsers ||
    !/^[A-Z0-9_-]{4,40}$/.test(code) ||
    !boundField(d, { field: 'priceAmount', quote: binding.quote, url }, text, binding)
  )
    return fields;
  const { blocks, units } = structure;
  const owners = units.filter((u) => u.block !== null && u.text === code);
  const owner = owners[0];
  if (
    owners.length !== 1 ||
    !owner ||
    owner.block === null ||
    owner.section === undefined ||
    blocks[owner.block]?.label !== scope
  )
    return fields;
  const card = units.filter((u) => u.block === owner.block);
  const owned = (quote: string) =>
    card
      .map((u) => u.text)
      .join(' ')
      .includes(quote.replace(/\s+/g, ' '));
  const cites = (field: string, accept: (q: string) => boolean) =>
    kept.some((e) => e.url === url && e.field === field && accept(e.quote));
  if (!cites('code', (q) => q.includes(code) && q.includes(scope) && owned(q))) return fields;
  fields.add('code');
  if (
    cites(
      'renewal',
      (q) => binding.quote.endsWith(q) && q.includes('Renews at') && q.includes('Standard annual'),
    ) &&
    d.renewal &&
    !d.renewal.en &&
    new RegExp(
      `^(?:续费(?:价格)?为)?每年 ?\\$${String(d.originalAmount).replace('.', '\\.')}。$`,
    ).test(d.renewal.zh)
  )
    fields.add('renewal');
  const paragraphs = units.filter(
    (u) => u.block === null && u.tag === 'p' && u.section !== undefined && text.includes(u.text),
  );
  const tier = paragraphs.filter(
    (u) =>
      u.section === owner.section &&
      u.text
        .split(/, (?:and )?/)
        .some((part) => part.startsWith(`${code} ($${d.discountAmount} off annual)`)) &&
      /\b(?:apply|applies) to the first billing term of new orders only\./i.test(u.text) &&
      !/\b(?:except|excluded|not|invalid|expired|formerly|previously|unless)\b/i.test(u.text),
  );
  const term = tier[0]?.text;
  if (
    tier.length !== 1 ||
    !term ||
    !cites(
      'billing',
      (q) => q.includes(code) && q.includes('first billing term') && term.includes(q),
    )
  )
    return fields;
  fields.add('billing');
  const programs = paragraphs.filter(
    (u) =>
      u.text
        .match(/\b(?:codes?|coupons?) \([A-Z0-9_, -]+\) for new orders in USD\b/)?.[0]
        ?.split(/[(), ]+/)
        .includes(code) &&
      !/\b(?:except|excluded|invalid|expired|previously|unless)\b/i.test(u.text),
  );
  const program = programs[0];
  if (
    programs.length !== 1 ||
    !program ||
    !cites('terms', (q) => q.includes(code) && program.text.includes(q))
  )
    return fields;
  if (
    cites(
      'eligibility',
      (q) => q.includes(code) && q.includes('new orders only') && term.includes(q),
    ) &&
    cites(
      'eligibility',
      (q) => program.text.includes(q) && /one use per (?:client|customer) per code/i.test(q),
    )
  ) {
    fields.add('eligibility');
    if (
      cites('terms', (q) => owned(q) && q.length >= 12) &&
      cites('terms', (q) => program.text.includes(q) && /cannot apply to renewals/i.test(q))
    )
      fields.add('terms');
  }
  const windows = paragraphs.filter(
    (u) => u.section === program.section && /\b(?:campaign|promotion|sale) runs /i.test(u.text),
  );
  const window = windows[0]?.text;
  if (
    windows.length !== 1 ||
    !window ||
    !d.startsOn ||
    !d.endsOn ||
    !window.includes(d.endsOn.slice(0, 4)) ||
    d.startsOn.slice(0, 4) !== d.endsOn.slice(0, 4) ||
    !/\b(?:covers|includes)\b/i.test(window) ||
    /\b(?:except|excluded|not|invalid|expired|formerly|previously|unless)\b/i.test(window)
  )
    return fields;
  // Require an explicit coverage reference. Repeated prices on other tiers
  // cannot establish applicability even within a shared FAQ.
  const rate = `$${d.priceAmount}/1st yr`;
  const unique = structure.priceSections.filter((s) =>
    s.text.includes(`$${d.priceAmount} /1st year`),
  );
  if (
    unique.length !== 1 ||
    unique[0]?.label !== scope ||
    !window.includes(rate) ||
    window.split(rate).length !== 2
  )
    return fields;
  for (const field of ['startsOn', 'endsOn'] as const) {
    if (
      cites(
        field,
        (q) =>
          window.startsWith(q) && q.includes('runs') && q.includes(d[field]?.slice(0, 4) ?? ''),
      )
    )
      fields.add(field);
  }
  return fields;
}
