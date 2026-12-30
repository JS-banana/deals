import {
  CATEGORIES,
  type CategorySlug,
  type Deal,
  type DealView,
  isCategory,
  type Locale,
} from './schema.ts';
import { dealState, endInstant, isEndingSoon } from './status.ts';

export const STATUS_FILTERS = ['active', 'live', 'ending', 'upcoming', 'ended'] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

export const SORTS = ['curated', 'ending', 'discount', 'price'] as const;
export type Sort = (typeof SORTS)[number];

export interface ListFilters {
  category: CategorySlug | null;
  status: StatusFilter;
  q: string;
  existing: boolean;
  /** Legacy URL key: selects one-time payments, not necessarily perpetual licenses. */
  lifetime: boolean;
  sort: Sort;
}

export const DEFAULT_FILTERS: ListFilters = {
  category: null,
  status: 'active',
  q: '',
  existing: false,
  lifetime: false,
  sort: 'curated',
};

type Params = Record<string, string | string[] | undefined> | URLSearchParams;

function read(params: Params, key: string): string | undefined {
  if (params instanceof URLSearchParams) return params.get(key) ?? undefined;
  const value = params[key];
  return Array.isArray(value) ? value[0] : value;
}

/** Parse untrusted query params; anything unknown falls back to the default. */
export function parseFilters(params: Params): ListFilters {
  const status = read(params, 'status');
  const sort = read(params, 'sort');
  const category = read(params, 'category');
  return {
    category: isCategory(category) ? category : null,
    status: STATUS_FILTERS.includes(status as StatusFilter) ? (status as StatusFilter) : 'active',
    q: (read(params, 'q') ?? '').slice(0, 100),
    existing: read(params, 'existing') === '1',
    lifetime: read(params, 'lifetime') === '1',
    sort: SORTS.includes(sort as Sort) ? (sort as Sort) : 'curated',
  };
}

/** Inverse of `parseFilters`, omitting defaults so URLs stay short. */
export function filtersToParams(f: ListFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (f.category) params.set('category', f.category);
  if (f.status !== 'active') params.set('status', f.status);
  if (f.q.trim()) params.set('q', f.q.trim());
  if (f.existing) params.set('existing', '1');
  if (f.lifetime) params.set('lifetime', '1');
  if (f.sort !== 'curated') params.set('sort', f.sort);
  return params;
}

// Only compare amounts on the same basis. Keep inconsistent legacy rows readable,
// but never promote their headline percentage or invent a replacement.
export function discountIssue(
  d: Pick<Deal, 'priceAmount' | 'originalAmount' | 'discountPercent'> &
    Partial<Pick<Deal, 'discountAmount'>>,
) {
  if (d.priceAmount === null || d.originalAmount === null) return null;
  const saving = d.originalAmount - d.priceAmount;
  if (
    d.discountPercent !== null &&
    Math.abs((saving * 100) / d.originalAmount - d.discountPercent) > 1.000001
  )
    return '实付价、原价与折扣幅度的比较基准不一致';
  if (d.discountAmount != null && Math.abs(saving - d.discountAmount) > 0.010001)
    return '实付价、原价与立减金额不一致';
  return null;
}

export function billingIssue(d: Pick<Deal, 'billing' | 'oneTime' | 'plan'>) {
  if (d.oneTime && !['one_time', 'other'].includes(d.billing)) return '一次性付款与订阅周期冲突';
  if (d.billing === 'first_year' && /首月|月付|首季|首个?季度/.test(d.plan.zh))
    return '首年计费与方案期限冲突';
  if (d.billing === 'first_month' && /首年|年付/.test(d.plan.zh)) return '首月计费与方案期限冲突';
  return null;
}

export function effectiveDiscountPercent(
  d: Pick<DealView, 'discountPercent' | 'priceAmount' | 'originalAmount'>,
): number | null {
  if (discountIssue(d)) return null;
  if (d.discountPercent !== null) return d.discountPercent;
  if (d.priceAmount !== null && d.originalAmount)
    return Math.round((1 - d.priceAmount / d.originalAmount) * 100);
  return null;
}

function searchText(d: DealView): string {
  const category = CATEGORIES.find((c) => c.slug === d.product.category);
  return [
    d.product.name,
    d.product.summary.zh,
    d.product.summary.en,
    d.plan.zh,
    d.plan.en,
    d.terms.zh,
    d.terms.en,
    d.eligibility?.zh,
    d.eligibility?.en,
    d.code,
    category?.name.zh,
    category?.name.en,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

export function filterDeals(deals: readonly DealView[], f: ListFilters, now: Date): DealView[] {
  const words = f.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const priority = new Map<number, number>();
  const list = deals.filter((d) => {
    if (f.category && d.product.category !== f.category) return false;
    if (f.existing && !d.existingUsers) return false;
    if (f.lifetime && !d.oneTime) return false;
    const state = dealState(d, now);
    if (f.status === 'active' && state === 'ended') return false;
    if (f.status === 'ended' && state !== 'ended') return false;
    if ((f.status === 'live' || f.status === 'upcoming') && state !== f.status) return false;
    if (f.status === 'ending' && !isEndingSoon(d, now)) return false;
    if (words.length) {
      const text = searchText(d);
      if (!words.every((w) => text.includes(w))) return false;
    }
    if (f.sort === 'curated' && f.status !== 'ended') {
      // Missing start evidence and future windows stay discoverable without displacing live offers.
      const phase = state === 'live' ? 0 : state === 'upcoming' ? 1 : 2;
      priority.set(d.id, phase * 2 + Number(!d.verified));
    }
    return true;
  });
  if (priority.size)
    return list.sort(
      (a, b) =>
        (priority.get(a.id) ?? 0) - (priority.get(b.id) ?? 0) ||
        a.rank - b.rank ||
        b.checkedOn.localeCompare(a.checkedOn) ||
        a.id - b.id,
    );
  return sortDeals(list, f.sort);
}

/**
 * Diversify only the default homepage's first page. The input has already
 * been sorted by filterDeals. Never pass a different phase, verification
 * level or editorial rank to fill a slot. Keep the rest in original order.
 */
export function homeSelection(sorted: readonly DealView[], now: Date, size: number): DealView[] {
  const remaining = [...sorted];
  const picks: DealView[] = [];
  const hosts = new Map<string, number>();
  const categories = new Map<CategorySlug, number>();
  const host = (deal: DealView) => new URL(deal.merchantUrl).hostname.replace(/^www\./, '');
  while (picks.length < size && remaining.length) {
    const first = remaining[0];
    if (!first || dealState(first, now) !== 'live') break;
    let best = 0;
    if (first.rank >= 1000) {
      let fewestHost = Infinity;
      let fewestCategory = Infinity;
      for (const [index, deal] of remaining.entries()) {
        if (
          deal.rank !== first.rank ||
          deal.verified !== first.verified ||
          dealState(deal, now) !== 'live'
        )
          break;
        const merchantCount = hosts.get(host(deal)) ?? 0;
        const categoryCount = categories.get(deal.product.category) ?? 0;
        if (
          merchantCount < fewestHost ||
          (merchantCount === fewestHost && categoryCount < fewestCategory)
        ) {
          best = index;
          fewestHost = merchantCount;
          fewestCategory = categoryCount;
          if (!merchantCount && !categoryCount) break;
        }
      }
    }
    const [pick] = remaining.splice(best, 1);
    if (!pick) break;
    picks.push(pick);
    const merchant = host(pick);
    hosts.set(merchant, (hosts.get(merchant) ?? 0) + 1);
    const category = pick.product.category;
    categories.set(category, (categories.get(category) ?? 0) + 1);
  }
  return picks.concat(remaining);
}

export function sortDeals(list: DealView[], sort: Sort): DealView[] {
  const byRank = (a: DealView, b: DealView) => a.rank - b.rank || a.id - b.id;
  const nullsLast = (v: number | null) => v ?? Number.POSITIVE_INFINITY;
  const compare: Record<Sort, (a: DealView, b: DealView) => number> = {
    curated: byRank,
    ending: (a, b) => endInstant(a) - endInstant(b) || byRank(a, b),
    discount: (a, b) =>
      (effectiveDiscountPercent(b) ?? -1) - (effectiveDiscountPercent(a) ?? -1) || byRank(a, b),
    price: (a, b) => nullsLast(a.priceAmount) - nullsLast(b.priceAmount) || byRank(a, b),
  };
  return list.sort(compare[sort]);
}

const moneyFormats = new Map<string, Intl.NumberFormat>();
function moneyFormat(amount: number, currency: string, locale: Locale): Intl.NumberFormat {
  const fraction = Number.isInteger(amount) ? 0 : 2;
  const key = `${locale}:${currency}:${fraction}`;
  let format = moneyFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {
      style: 'currency',
      currency,
      currencyDisplay: 'narrowSymbol',
      minimumFractionDigits: fraction,
      maximumFractionDigits: fraction,
    });
    moneyFormats.set(key, format);
  }
  return format;
}

export function formatMoney(amount: number, currency: string, locale: Locale): string {
  return moneyFormat(amount, currency, locale).format(amount);
}

/** The same amount split for display typography: `$` · `1,194` · `.40`. */
export function moneyParts(
  amount: number,
  currency: string,
  locale: Locale,
): { symbol: string; integer: string; fraction: string } {
  const out = { symbol: '', integer: '', fraction: '' };
  for (const part of moneyFormat(amount, currency, locale).formatToParts(amount)) {
    if (part.type === 'currency') out.symbol += part.value;
    else if (part.type === 'integer' || part.type === 'group') out.integer += part.value;
    else if (part.type === 'decimal' || part.type === 'fraction') out.fraction += part.value;
  }
  return out;
}
