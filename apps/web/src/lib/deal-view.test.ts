import { createFormatter, createTranslator } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../messages/en.json';
import zh from '../../messages/zh.json';
import { deadline, isPastEventDay, relativeDay, type T } from './deal-view';

const deal = {
  startsOn: '2026-11-20',
  endsOn: '2026-12-01',
  startsAt: null,
  endsAt: null,
  dateZone: null,
  observedLiveOn: null,
  observedEndedAt: null,
};

describe('deadline', () => {
  it('distinguishes an unknown start from a verified live offer without losing its deadline', () => {
    const t = createTranslator({ locale: 'zh', messages: zh, namespace: 'deal' }) as T;
    const fmt = createFormatter({ locale: 'zh', timeZone: 'Asia/Shanghai' });
    const result = deadline({ ...deal, startsOn: null }, new Date('2026-11-20T00:00:00Z'), t, fmt);
    expect(result.primary).toBe('开始时间待确认');
    expect(result.secondary).toBeTruthy();
  });

  it('counts remaining merchant calendar days and displays the published date alone', () => {
    const t = createTranslator({ locale: 'en', messages: en, namespace: 'deal' }) as T;
    const fmt = createFormatter({ locale: 'en', timeZone: 'UTC' });
    const due = (iso: string) => deadline(deal, new Date(iso), t, fmt);
    expect(due('2026-11-30T20:00:00Z').primary).toBe('1 day left');
    expect(due('2026-12-01T20:00:00Z')).toEqual({
      primary: 'Ends today',
      secondary: 'Dec 1',
      tone: 'urgent',
    });
    expect(due('2026-12-02T08:30:00Z').primary).toBe('Ended');
  });

  it.each([
    { locale: 'en', messages: en, timeZone: 'UTC', time: '20:00' },
    { locale: 'zh', messages: zh, timeZone: 'Asia/Shanghai', time: '04:00' },
  ])('labels precise times in the $locale display zone', ({ locale, messages, timeZone, time }) => {
    const t = createTranslator({ locale, messages, namespace: 'deal' }) as T;
    const fmt = createFormatter({ locale, timeZone });
    const instant = '2026-12-01T20:00:00Z';
    const before = new Date('2026-12-01T19:00:00Z');
    const ending = { ...deal, endsAt: instant };
    const expected = `${time} ${messages.product.zone}`;
    expect(deadline(ending, before, t, fmt).secondary).toContain(expected);
    expect(deadline(ending, new Date(instant), t, fmt).secondary).toContain(expected);
    expect(deadline({ ...deal, startsAt: instant }, before, t, fmt).secondary).toContain(expected);
  });
});

describe('relativeDay', () => {
  it('follows the Pacific calendar used for event phases', () => {
    const t = createTranslator({ locale: 'en', messages: en, namespace: 'dates' }) as unknown as T;
    expect(relativeDay('2026-11-27', new Date('2026-11-27T20:00:00Z'), t)).toBe('Today');
    expect(relativeDay('2026-11-27', new Date('2026-11-28T08:00:00Z'), t)).toBe('Passed');
    expect(isPastEventDay('2026-11-27', new Date('2026-11-27T20:00:00Z'))).toBe(false);
    expect(isPastEventDay('2026-11-27', new Date('2026-11-28T08:00:00Z'))).toBe(true);
  });
});
