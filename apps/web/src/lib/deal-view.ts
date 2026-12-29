import {
  billingIssue,
  CATEGORIES,
  type CategorySlug,
  calendarDay,
  DEFAULT_FILTERS,
  DEFAULT_MERCHANT_TIME_ZONE,
  type DealEvent,
  type DealView,
  dealState,
  discountIssue,
  effectiveDiscountPercent,
  filterDeals,
  formatMoney,
  isEndingSoon,
  type Locale,
  moneyParts,
  pick,
} from '@deals/core';
import { Cloud, Code, ListChecks, type LucideIcon, Palette, Sparkles, Wrench } from 'lucide-react';

/*
 * Presentation helpers shared by server components, route handlers (feed) and client stores.
 * They take a translator and formatter instead of calling hooks, so they work anywhere.
 */

export type T = (key: string, values?: Record<string, string | number>) => string;
export interface Fmt {
  dateTime(value: Date, options?: Intl.DateTimeFormatOptions): string;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const toLocale = (value: string): Locale => (value === 'zh' ? 'zh' : 'en');

/** Icon and soft tile colors per category, so cards in different categories look different. */
export const CATEGORY_UI: Record<CategorySlug, { icon: LucideIcon; tint: string }> = {
  ai: { icon: Sparkles, tint: 'bg-tint-violet text-tint-violet-foreground' },
  design: { icon: Palette, tint: 'bg-tint-violet text-tint-violet-foreground' },
  productivity: { icon: ListChecks, tint: 'bg-tint-blue text-tint-blue-foreground' },
  cloud: { icon: Cloud, tint: 'bg-tint-blue text-tint-blue-foreground' },
  utilities: { icon: Wrench, tint: 'bg-tint-orange text-tint-orange-foreground' },
  developer: { icon: Code, tint: 'bg-tint-green text-tint-green-foreground' },
};

export function categoryName(slug: CategorySlug, locale: Locale): string {
  return pick(CATEGORIES.find((c) => c.slug === slug)?.name, locale);
}

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(to) - Date.parse(from)) / DAY);
const zoneOf = (d: Pick<DealView, 'dateZone'>) => d.dateZone ?? DEFAULT_MERCHANT_TIME_ZONE;

/** Date-only values print the same everywhere, so they are formatted as UTC calendar days. */
export function dayLabel(day: string, now: Date, fmt: Fmt, withYear = false): string {
  const sameYear = day.slice(0, 4) === calendarDay(now).slice(0, 4);
  return fmt.dateTime(new Date(`${day}T00:00:00Z`), {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    ...(withYear || !sameYear ? { year: 'numeric' } : {}),
  });
}

/** Precise instants print in the request time zone (Beijing on the Chinese site, UTC on English). */
export function instantLabel(at: string, now: Date, fmt: Fmt, withYear = false): string {
  const sameYear = calendarDay(new Date(at)).slice(0, 4) === calendarDay(now).slice(0, 4);
  return fmt.dateTime(new Date(at), {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    ...(withYear || !sameYear ? { year: 'numeric' } : {}),
  });
}

type Bounds = Pick<DealView, 'startsOn' | 'endsOn' | 'startsAt' | 'endsAt'>;

export function endLabel(d: Bounds, now: Date, fmt: Fmt): string | null {
  if (d.endsAt) return instantLabel(d.endsAt, now, fmt);
  return d.endsOn ? dayLabel(d.endsOn, now, fmt) : null;
}

export function startLabel(d: Bounds, now: Date, fmt: Fmt): string | null {
  if (d.startsAt) return instantLabel(d.startsAt, now, fmt);
  return d.startsOn ? dayLabel(d.startsOn, now, fmt) : null;
}

export interface Deadline {
  primary: string;
  secondary: string | null;
  tone: 'urgent' | 'normal' | 'muted';
}

/** Relative wording plus the matching absolute date, e.g. "11 days left · Dec 1". */
export function deadline(d: Parameters<typeof dealState>[0], now: Date, t: T, fmt: Fmt): Deadline {
  const state = dealState(d, now);
  const today = calendarDay(now, zoneOf(d));
  const label = state === 'upcoming' ? startLabel(d, now, fmt) : endLabel(d, now, fmt);
  const instant = state === 'upcoming' ? d.startsAt : d.endsAt;
  const secondary = instant ? `${label} ${t('deadline.zone')}` : label;
  if (d.observedEndedAt) {
    return {
      primary: t('deadline.observedEnd'),
      secondary: `${instantLabel(d.observedEndedAt, now, fmt)} ${t('deadline.zone')}`,
      tone: 'muted',
    };
  }
  if (state === 'ended') {
    return { primary: t('deadline.ended'), secondary, tone: 'muted' };
  }
  if (state === 'unknown')
    return {
      primary: t('deadline.unconfirmed'),
      secondary: secondary ? t('deadline.endLabel', { date: secondary }) : null,
      tone: 'muted',
    };
  if (state === 'upcoming') {
    let primary = t('deadline.startsToday');
    if (d.startsAt) {
      const ms = Date.parse(d.startsAt) - now.getTime();
      primary =
        ms < DAY
          ? t('deadline.startsInHours', { count: Math.max(1, Math.ceil(ms / HOUR)) })
          : t('deadline.startsIn', { count: Math.floor(ms / DAY) });
    } else if (d.startsOn) {
      const days = daysBetween(today, d.startsOn);
      if (days > 0) primary = t('deadline.startsIn', { count: days });
    }
    return { primary, secondary, tone: 'normal' };
  }
  if (d.endsAt) {
    const ms = Date.parse(d.endsAt) - now.getTime();
    const primary =
      ms < HOUR
        ? t('deadline.endsInUnderHour')
        : ms < DAY
          ? t('deadline.endsInHours', { count: Math.ceil(ms / HOUR) })
          : t('deadline.daysLeft', { count: Math.floor(ms / DAY) });
    return {
      primary,
      secondary,
      tone: ms <= 48 * HOUR ? 'urgent' : 'normal',
    };
  }
  if (d.endsOn) {
    const days = daysBetween(today, d.endsOn);
    return {
      primary: days <= 0 ? t('deadline.endsToday') : t('deadline.daysLeft', { count: days }),
      secondary,
      tone: days < 2 ? 'urgent' : 'normal',
    };
  }
  return { primary: t('deadline.noEnd'), secondary: null, tone: 'muted' };
}

export interface PriceParts {
  benefit: string | null;
  estimate: string | null;
  price: string | null;
  /** The price split for display typography; null when the deal has no price. */
  priceSplit: ReturnType<typeof moneyParts> | null;
  unit: string | null;
  original: string | null;
  discount: string | null;
}

/**
 * Price, billing unit, struck-through original price and the discount chip text. The unit is dropped
 * when the plan shown beside the price already says it (e.g. "Plus 一次性付费" next to "€29.40 一次性付费").
 */
export function priceParts(d: DealView, locale: Locale, t: T): PriceParts {
  const money = (amount: number | null) =>
    amount !== null && d.currency ? formatMoney(amount, d.currency, locale) : null;
  let discount: string | null = null;
  if (discountIssue(d)) discount = null;
  else if (d.discountPercent !== null) discount = t('off', { percent: d.discountPercent });
  else if (d.discountAmount !== null && money(d.discountAmount))
    discount = t('save', { amount: money(d.discountAmount) ?? '' });
  else {
    const percent = effectiveDiscountPercent(d);
    if (percent && percent > 0) discount = t('off', { percent });
  }
  const unit = d.billing === 'other' || billingIssue(d) ? null : t(`billing.${d.billing}`);
  const planSaysUnit = unit && pick(d.plan, locale).toLowerCase().includes(unit.toLowerCase());
  const price = money(d.priceAmount);
  // Bundle benefits can enumerate an entire tier. DealFacts shows that list in full.
  const showBenefit =
    d.offerType === 'free_credit' ||
    d.offerType === 'free_trial' ||
    (d.offerType === 'bundle' && price === null);
  return {
    benefit: showBenefit ? pick(d.benefitSummary, locale) || null : null,
    estimate: money(d.estimatedValue),
    price,
    priceSplit:
      d.priceAmount !== null && d.currency ? moneyParts(d.priceAmount, d.currency, locale) : null,
    unit: planSaysUnit ? null : unit,
    original: money(d.originalAmount),
    discount,
  };
}

/** What a shopper most needs to know besides the price, or null when the deal has no such note. */
export function cardNote(d: DealView, locale: Locale): string | null {
  return pick(d.cardNote, locale) || pick(d.renewal, locale) || pick(d.eligibility, locale) || null;
}

export const logoSrc = (logoPath: string | null) => (logoPath ? `/media/${logoPath}` : null);

export interface ExceptionBadges {
  ending: 'precise' | 'date' | null;
  upcoming: boolean;
  ended: boolean;
}

/** Badges highlight upcoming, ending-soon and ended deals. */
export function exceptionBadges(d: DealView, now: Date): ExceptionBadges {
  const state = dealState(d, now);
  return {
    ending: isEndingSoon(d, now) ? (d.endsAt ? 'precise' : 'date') : null,
    upcoming: state === 'upcoming',
    ended: state === 'ended',
  };
}

export function dealHref(slug: string, id: number) {
  return `/p/${slug}?offer=${id}`;
}

/** Explicit offer links resolve within the product. Legacy product links show its main deal. */
export function mainDeal(
  deals: readonly DealView[],
  now: Date,
  offer?: string | string[],
): DealView | undefined {
  if (offer !== undefined) return deals.find((deal) => String(deal.id) === offer);
  const priority = (d: DealView) => {
    const state = dealState(d, now);
    return state === 'live' ? 0 : state === 'ended' ? 2 : 1;
  };
  return [...deals].sort(
    (a, b) => priority(a) - priority(b) || b.checkedOn.localeCompare(a.checkedOn) || b.id - a.id,
  )[0];
}

export { type EventPhase, eventPhase } from '@deals/core';

/** "Nov 1 – Dec 7" for seasonal events, null for evergreen ones. */
export function eventRange(
  e: Pick<DealEvent, 'startsOn' | 'endsOn'>,
  now: Date,
  fmt: Fmt,
): string | null {
  if (!e.startsOn || !e.endsOn) return null;
  return `${dayLabel(e.startsOn, now, fmt)} – ${dayLabel(e.endsOn, now, fmt)}`;
}

/** True once an event key date has passed on the same Pacific calendar as `eventPhase`. */
export function isPastEventDay(day: string, now: Date): boolean {
  return daysBetween(calendarDay(now, DEFAULT_MERCHANT_TIME_ZONE), day) < 0;
}

/** "in 7 days" / "today" / "passed" for an event key date, on the same calendar as `eventPhase`. */
export function relativeDay(day: string, now: Date, t: T): string {
  const diff = daysBetween(calendarDay(now, DEFAULT_MERCHANT_TIME_ZONE), day);
  if (diff === 0) return t('today');
  return diff > 0 ? t('inDays', { count: diff }) : t('passed');
}

/** Pre-formatted strings for the comparison table; computed on the server, kept in a client store. */
export interface CompareRow {
  id: number;
  slug: string;
  locale: Locale;
  name: string;
  logoPath: string | null;
  category: CategorySlug;
  plan: string;
  price: string;
  original: string;
  discount: string;
  renewal: string;
  eligibility: string;
  code: string;
  deadline: string;
  terms: string;
}

export function compareRow(d: DealView, now: Date, locale: Locale, t: T, fmt: Fmt): CompareRow {
  const price = priceParts(d, locale, t);
  const due = deadline(d, now, t, fmt);
  const dash = '—';
  return {
    id: d.id,
    slug: d.product.slug,
    locale,
    name: d.product.name,
    logoPath: d.product.logoPath,
    category: d.product.category,
    plan: pick(d.plan, locale) || dash,
    price:
      [price.benefit, price.price && `${price.price}${price.unit ? ` ${price.unit}` : ''}`]
        .filter(Boolean)
        .join(' · ') || dash,
    original: price.original ?? dash,
    discount: price.discount ?? dash,
    renewal: pick(d.renewal, locale) || dash,
    eligibility: pick(d.eligibility, locale) || dash,
    code: d.code ?? (d.noCode ? t('code.auto') : t('code.unknown')),
    deadline: due.secondary ? `${due.primary} · ${due.secondary}` : due.primary,
    terms: pick(d.terms, locale) || dash,
  };
}

/** Human-readable price text for feeds, metadata and the deal questions. */
export function priceSummary(parts: PriceParts) {
  return [
    parts.benefit,
    parts.price && `${parts.price}${parts.unit ? ` ${parts.unit}` : ''}`,
    parts.discount,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Keep the selected plan and its status in both the search snippet and machine-readable page. */
export function offerDescription(d: DealView, now: Date, locale: Locale, t: T, fmt: Fmt) {
  const due = deadline(d, now, t, fmt);
  return [
    pick(d.product.summary, locale),
    pick(d.plan, locale),
    priceSummary(priceParts(d, locale, t)),
    due.secondary ? `${due.primary} · ${due.secondary}` : due.primary,
    pick(d.eligibility, locale),
    pick(d.renewal, locale),
  ]
    .filter(Boolean)
    .join(' | ');
}

/** Public discovery links may be community submissions. They are not merchant evidence. */
export function discoveryUrl(deal: Pick<DealView, 'sourceUrl' | 'merchantUrl'>) {
  if (!deal.sourceUrl) return null;
  const url = URL.parse(deal.sourceUrl);
  if (
    url?.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.href === URL.parse(deal.merchantUrl)?.href
  )
    return null;
  return url.href;
}

/** Only recommend offers with positive start evidence, one per product. */
export function liveAlternatives(deals: readonly DealView[], current: DealView, now: Date) {
  const live = filterDeals(
    deals,
    { ...DEFAULT_FILTERS, category: current.product.category, status: 'live' },
    now,
  );
  const byProduct = new Map<string, DealView>();
  for (const deal of live) {
    if (deal.id !== current.id && !byProduct.has(deal.product.slug))
      byProduct.set(deal.product.slug, deal);
  }
  const replacement = byProduct.get(current.product.slug);
  byProduct.delete(current.product.slug);
  return { replacement, similar: [...byProduct.values()].slice(0, 3) };
}
