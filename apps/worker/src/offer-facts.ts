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
