import type { DealView } from '@deals/core';
import { createFormatter, createTranslator } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../messages/en.json';
import zh from '../../messages/zh.json';
import { paymentDeals } from '../../test/payment-fixtures';
import {
  compareRow,
  deadline,
  discoveryUrl,
  liveAlternatives,
  mainDeal,
  offerDescription,
  type T,
} from './deal-view';
import { productMarkup } from './product-markup';

const now = new Date('2026-12-29T04:00:00Z');
const fixture = paymentDeals[0];
if (!fixture) throw new Error('Missing fixture');
const live: DealView = { ...fixture, startsOn: '2026-12-22', endsAt: '2026-12-31T18:29:00Z' };
const unknown = { ...live, startsOn: null, id: 20, checkedOn: '2026-12-29' };
const earlyEnd = { ...live, id: 21, observedEndedAt: '2026-12-28T09:00:00Z' };
const upcoming = { ...live, id: 22, startsOn: '2026-12-30' };
const markup = (d: DealView) =>
  productMarkup(d, now, 'en', 'https://example.org/p/a', null, 'Starter deal');

describe('status stays consistent across surfaces', () => {
  it.each([
    ['zh', zh, 'Asia/Shanghai', '截止 2027年1月1日 02:29 北京时间', '12月28日'],
    ['en', en, 'UTC', 'Ends Dec 31, 2026, 18:29 UTC', 'Dec 28'],
  ] as const)(
    'labels the actual deadline and early end in %s',
    (locale, messages, timeZone, end, observed) => {
      const t = createTranslator({ locale, messages, namespace: 'deal' }) as T;
      const fmt = createFormatter({ locale, timeZone });
      expect(deadline(unknown, now, t, fmt)).toMatchObject({
        primary: messages.deal.deadline.unconfirmed,
        secondary: end,
      });
      const description = offerDescription(unknown, now, locale, t, fmt);
      expect(description).toContain(unknown.plan[locale]);
      expect(description).toContain(compareRow(unknown, now, locale, t, fmt).deadline);
      expect(deadline(earlyEnd, now, t, fmt)).toMatchObject({
        primary: messages.deal.deadline.observedEnd,
        secondary: expect.stringContaining(observed),
      });
    },
  );
  it('does not imply stock or preorder from a missing or future start', () => {
    for (const deal of [unknown, upcoming]) {
      expect(markup(deal)).toHaveProperty('offers.price', 5);
      expect(markup(deal)).not.toHaveProperty('offers.availability');
    }
    expect(markup(live)).toHaveProperty('offers.availability', 'https://schema.org/InStock');
    expect(markup(earlyEnd)).toHaveProperty('offers.availability', 'https://schema.org/OutOfStock');
    expect(markup(earlyEnd)).not.toHaveProperty('offers.priceValidUntil');
    expect(markup({ ...live, endsAt: '2026-12-29T04:00:00Z' })).toHaveProperty(
      'offers.availability',
      'https://schema.org/OutOfStock',
    );
  });
  it('can state zero without a logo and never infers it from a trial or discount', () => {
    expect(markup({ ...live, priceAmount: 0 })).toMatchObject({
      '@type': 'Product',
      offers: { price: 0, priceCurrency: 'USD' },
    });
    for (const offerType of ['free_trial', 'free_credit', 'discount'] as const) {
      const description = markup({ ...unknown, offerType, priceAmount: null, discountPercent: 20 });
      expect(description).toMatchObject({
        '@type': 'ItemPage',
        description: expect.stringContaining('Starter deal'),
      });
      expect(description).not.toHaveProperty('offers');
    }
  });
  it('preserves explicit historical links and only recommends distinct live products in the category', () => {
    const sibling = { ...live, id: 23, product: { ...live.product, slug: 'second' } };
    const offers = [unknown, earlyEnd, upcoming, live];
    expect(mainDeal(offers, now, '21')).toBe(earlyEnd);
    expect(mainDeal(offers, now, '404')).toBeUndefined();
    expect(mainDeal(offers, now)).toBe(live);
    expect(
      liveAlternatives(
        [
          ...offers,
          sibling,
          { ...sibling, id: 24 },
          { ...live, id: 25, product: { ...live.product, slug: 'other', category: 'ai' } },
          { ...unknown, id: 26, product: { ...live.product, slug: 'pending' } },
        ],
        earlyEnd,
        now,
      ),
    ).toEqual({ replacement: live, similar: [sibling] });
    expect(liveAlternatives([earlyEnd, unknown, upcoming], earlyEnd, now)).toEqual({
      replacement: undefined,
      similar: [],
    });
  });
  it('links only distinct HTTPS discovery sources without credentials', () => {
    for (const sourceUrl of [
      null,
      live.merchantUrl,
      'http://example.com',
      'https://user:pass@example.com',
      'invalid',
    ]) {
      expect(discoveryUrl({ ...live, sourceUrl })).toBeNull();
    }
    const sourceUrl = 'https://github.com/example/repo/issues/1';
    expect(discoveryUrl({ ...live, sourceUrl })).toBe(sourceUrl);
  });
});
