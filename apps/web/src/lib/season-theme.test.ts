import { describe, expect, it } from 'vitest';
import { isWinterAtmosphere, resolveSeasonTheme } from './season-theme';

describe('resolveSeasonTheme', () => {
  it('prefers explicit SEASON_THEME overrides', () => {
    const july = new Date('2026-07-01T00:00:00Z');
    const xmas = new Date('2026-12-25T00:00:00Z');
    expect(resolveSeasonTheme(july, null, 'winter-holiday')).toBe('winter-holiday');
    expect(resolveSeasonTheme(july, null, 'winter')).toBe('winter-holiday');
    expect(resolveSeasonTheme(xmas, null, 'off')).toBe('evergreen');
    expect(resolveSeasonTheme(xmas, null, 'new-year')).toBe('new-year');
  });

  it('derives theme from the active seasonal featured event when no override is set', () => {
    const dec4 = new Date('2026-12-04T10:00:00Z');
    expect(resolveSeasonTheme(dec4, { slug: 'holiday-2026', kind: 'seasonal' }, '')).toBe(
      'winter-holiday',
    );
    expect(resolveSeasonTheme(dec4, { slug: 'bfcm-2026', kind: 'seasonal' }, '')).toBe('bfcm');
    expect(resolveSeasonTheme(dec4, { slug: 'new-year-2027', kind: 'seasonal' }, '')).toBe(
      'new-year',
    );
  });

  it('falls back to Beijing calendar windows across year boundary', () => {
    expect(resolveSeasonTheme(new Date('2026-12-04T15:59:00Z'), null, '')).toBe('evergreen');
    expect(resolveSeasonTheme(new Date('2026-12-04T16:00:00Z'), null, '')).toBe('winter-holiday');
    expect(resolveSeasonTheme(new Date('2027-01-05T15:59:00Z'), null, '')).toBe('winter-holiday');
    expect(resolveSeasonTheme(new Date('2027-01-05T16:00:00Z'), null, '')).toBe('new-year');
    expect(resolveSeasonTheme(new Date('2027-01-20T16:00:00Z'), null, '')).toBe('evergreen');
  });

  it('identifies winter atmosphere cleanly', () => {
    expect(isWinterAtmosphere('winter-holiday')).toBe(true);
    expect(isWinterAtmosphere('evergreen')).toBe(false);
    expect(isWinterAtmosphere('bfcm')).toBe(false);
  });
});
