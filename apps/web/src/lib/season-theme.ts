import { calendarDay, type DealEvent } from '@deals/core';

export type SeasonThemeId = 'evergreen' | 'winter-holiday' | 'new-year' | 'bfcm';

const SEASON_TIME_ZONE = 'Asia/Shanghai';
const WINTER_HOLIDAY_START = '12-05';
const WINTER_HOLIDAY_END = '01-05';
const NEW_YEAR_END = '01-20';

type EventSlugHint = Pick<DealEvent, 'slug' | 'kind'> | null | undefined;

function parseOverride(raw?: string): SeasonThemeId | null {
  const mode = raw?.trim().toLowerCase();
  if (!mode) return null;
  if (mode === 'off' || mode === 'none' || mode === 'evergreen') return 'evergreen';
  if (
    mode === 'winter' ||
    mode === 'winter-holiday' ||
    mode === 'christmas' ||
    mode === 'holiday'
  ) {
    return 'winter-holiday';
  }
  if (mode === 'new-year' || mode === 'newyear') return 'new-year';
  if (mode === 'bfcm' || mode === 'black-friday') return 'bfcm';
  return null;
}

function themeFromEvent(event: EventSlugHint): SeasonThemeId | null {
  if (event?.kind !== 'seasonal') return null;
  const slug = event.slug.toLowerCase();
  if (/(holiday|christmas|xmas|winter)/.test(slug)) return 'winter-holiday';
  if (/(new-year|newyear|spring-festival)/.test(slug)) return 'new-year';
  if (/(bfcm|black-friday|cyber-monday)/.test(slug)) return 'bfcm';
  return null;
}

/**
 * Resolves the active seasonal visual theme from explicit override, active featured event,
 * or the Beijing calendar window so holiday campaigns automatically carry matching atmosphere.
 */
export function resolveSeasonTheme(
  now: Date,
  featuredEvent?: EventSlugHint,
  override = process.env.SEASON_THEME,
): SeasonThemeId {
  const explicit = parseOverride(override);
  if (explicit) return explicit;

  const fromEvent = themeFromEvent(featuredEvent);
  if (fromEvent) return fromEvent;

  const monthDay = calendarDay(now, SEASON_TIME_ZONE).slice(5);
  if (monthDay >= WINTER_HOLIDAY_START || monthDay <= WINTER_HOLIDAY_END) {
    return 'winter-holiday';
  }
  if (monthDay <= NEW_YEAR_END) {
    return 'new-year';
  }
  return 'evergreen';
}

export function isWinterAtmosphere(theme: SeasonThemeId): boolean {
  return theme === 'winter-holiday';
}
