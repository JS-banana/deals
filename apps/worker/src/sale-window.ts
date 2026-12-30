import type { Deal } from '@deals/core';
import type { CheerioAPI } from 'cheerio';

// Only an explicit sale window can anchor the year of a visible month/day.
// Never use a copyright date, crawl date or timer as the checkout deadline.
export function promotionCalendar($: CheerioAPI) {
  const windows: { start: number; end: number; source: string }[] = [];
  for (const el of $(
    '[data-sale-start][data-sale-end],[data-promo-start][data-promo-end]',
  ).toArray()) {
    const tag = $(el).attr('data-sale-start') ? 'sale' : 'promo';
    const start = $(el).attr(`data-${tag}-start`) ?? '';
    const end = $(el).attr(`data-${tag}-end`) ?? '';
    if (![start, end].every((s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(s))) return;
    windows.push({
      start: Date.parse(start),
      end: Date.parse(end),
      source: `data-${tag}-start=${start} data-${tag}-end=${end}`,
    });
  }
  for (const script of $('script:not([src])').toArray()) {
    const raw = $(script).text();
    if (!/\bdataset\.(?:sale|offer|promotion|promo)\b/.test(raw)) continue;
    // Literal millisecond declarations only. Do not evaluate expressions.
    const pair = /\bconst startsAt\s*=\s*(\d{13});\s*const endsAt\s*=\s*(\d{13});/.exec(raw);
    if (
      !pair ||
      raw.length > 2000 ||
      !/if\s*\(now\s*>=\s*startsAt\s*&&\s*now\s*<\s*endsAt\)\s*(?:\{\s*)?document\.documentElement\.dataset\.(?:sale|offer|promotion|promo)\s*=/.test(
        raw,
      ) ||
      raw.match(/\bconst endsAt\b/g)?.length !== 1
    )
      return;
    windows.push({ start: Number(pair[1]), end: Number(pair[2]), source: pair[0] });
  }
  const item = windows[0];
  if (
    windows.length !== 1 ||
    !item ||
    !(item.start < item.end) ||
    item.end - item.start > 100 * 86400000
  )
    return;
  return item;
}

export function visibleDeadline(
  d: Deal,
  lines: string[],
  window: ReturnType<typeof promotionCalendar>,
  now: Date,
) {
  if (
    !window ||
    d.endsOn ||
    d.endsAt ||
    d.dateZone ||
    now.getTime() < window.start ||
    now.getTime() >= window.end ||
    !d.discountPercent ||
    d.priceAmount !== null ||
    d.originalAmount !== null ||
    d.code ||
    d.noCode
  )
    return;
  const endings = lines.flatMap((line) => {
    const match =
      /^(?:[A-Za-z -]{1,28} sale: )?(\d{1,2})% off [A-Za-z ,]+\. Ends ([A-Za-z]+ \d{1,2})\.$/i.exec(
        line,
      );
    if (!match?.[2] || Number(match[1]) !== d.discountPercent) return [];
    return [{ quote: line, label: match[2] }];
  });
  const one = endings[0];
  if (
    endings.length !== 1 ||
    !one ||
    lines.some((l) => /\bends [a-z]+ \d/i.test(l) && !l.includes(`Ends ${one.label}.`))
  )
    return;
  // Recover only the date explicitly displayed, within the merchant's sale
  // boundary on a possible local calendar. No inferred zone or clock time.
  const dates = new Set<string>();
  for (const offset of [-12, 0, 14]) {
    const day = new Date(window.end - 1 + offset * 3600000);
    if (
      day.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric' }) ===
      one.label
    )
      dates.add(day.toISOString().slice(0, 10));
  }
  const [endsOn] = dates;
  if (dates.size !== 1 || !endsOn) return;
  return {
    ...one,
    endsOn,
    source: `Promotion visibility window (year reference only): ${window.source.replace(/\s+/g, ' ')}`,
  };
}
