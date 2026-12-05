import type { Deal, DealEvent } from './schema.ts';

/** Calendar for site records, including the date of a merchant check. */
export const SITE_TIME_ZONE = 'Asia/Shanghai';
/** Most BFCM merchants are in the US. Unzoned dates use Pacific time, the latest calendar day in the contiguous US. */
export const DEFAULT_MERCHANT_TIME_ZONE = 'America/Los_Angeles';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const dayFormats = new Map<string, Intl.DateTimeFormat>();
/** `YYYY-MM-DD` for `now` as seen in `zone`. */
export function calendarDay(now: Date, zone: string = SITE_TIME_ZONE): string {
  let format = dayFormats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('sv-SE', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dayFormats.set(zone, format);
  }
  return format.format(now);
}

export type EventPhase = 'upcoming' | 'live' | 'ended';

export function eventPhase(
  e: Pick<DealEvent, 'kind' | 'startsOn' | 'endsOn'>,
  now: Date,
): EventPhase {
  if (e.kind === 'evergreen') return 'live';
  const today = calendarDay(now, DEFAULT_MERCHANT_TIME_ZONE);
  if (e.endsOn && today > e.endsOn) return 'ended';
  if (e.startsOn && today < e.startsOn) return 'upcoming';
  return 'live';
}

/** Honor the configured feature, then fall back to the most recently started live season. */
export function currentEvent<
  E extends Pick<DealEvent, 'featured' | 'kind' | 'startsOn' | 'endsOn'>,
>(events: readonly E[], now: Date): E | null {
  const featured = events.find((event) => event.featured && eventPhase(event, now) !== 'ended');
  if (featured) return featured;

  let current: E | null = null;
  for (const event of events) {
    if (event.kind !== 'seasonal' || eventPhase(event, now) !== 'live') continue;
    if (!current || (event.startsOn ?? '') > (current.startsOn ?? '')) current = event;
  }
  return current;
}

type Timing = Pick<
  Deal,
  'startsOn' | 'endsOn' | 'startsAt' | 'endsAt' | 'dateZone' | 'observedLiveOn' | 'observedEndedAt'
>;

/**
 * - `upcoming` / `ended`: outside the published window.
 * - `live`: inside the window and the start is known (published or observed on the merchant page).
 * - `unknown`: not ended, but nobody has confirmed it started. Still shown as an active deal.
 *
 * Precise instants (`startsAt`/`endsAt`) win; date-only bounds use the merchant's calendar when
 * `dateZone` is known, otherwise US Pacific time.
 */
export type DealState = 'upcoming' | 'live' | 'ended' | 'unknown';

export function dealState(d: Timing, now: Date): DealState {
  if (d.observedEndedAt) return 'ended';
  const day = calendarDay(now, d.dateZone ?? DEFAULT_MERCHANT_TIME_ZONE);
  const ended = d.endsAt
    ? now.getTime() >= Date.parse(d.endsAt)
    : d.endsOn !== null && day > d.endsOn;
  if (ended) return 'ended';
  const notStarted = d.startsAt
    ? now.getTime() < Date.parse(d.startsAt)
    : d.startsOn !== null && day < d.startsOn;
  if (notStarted) return 'upcoming';
  const started =
    d.startsAt !== null ||
    d.startsOn !== null ||
    // Unzoned observations are recorded on the site's check date.
    (d.observedLiveOn !== null && d.observedLiveOn <= (d.dateZone ? day : calendarDay(now)));
  return started ? 'live' : 'unknown';
}

export const isActive = (state: DealState) => state !== 'ended';

/** Active and ending within 48 hours (precise end) or within the next two calendar days. */
export function isEndingSoon(d: Timing, now: Date): boolean {
  const state = dealState(d, now);
  if (state !== 'live' && state !== 'unknown') return false;
  if (d.endsAt) return Date.parse(d.endsAt) - now.getTime() <= 48 * HOUR;
  if (!d.endsOn) return false;
  const today = calendarDay(now, d.dateZone ?? DEFAULT_MERCHANT_TIME_ZONE);
  const left = Date.parse(d.endsOn) - Date.parse(today);
  return left >= 0 && left < 2 * DAY;
}

/** Approximate end instant for sorting; date-only ends count as the end of that UTC day. */
export function endInstant(d: Pick<Deal, 'endsOn' | 'endsAt'>): number {
  if (d.endsAt) return Date.parse(d.endsAt);
  if (d.endsOn) return Date.parse(`${d.endsOn}T23:59:59Z`);
  return Number.POSITIVE_INFINITY;
}

export function startInstant(d: Pick<Deal, 'startsOn' | 'startsAt'>): number {
  if (d.startsAt) return Date.parse(d.startsAt);
  if (d.startsOn) return Date.parse(`${d.startsOn}T00:00:00Z`);
  return Number.NEGATIVE_INFINITY;
}
