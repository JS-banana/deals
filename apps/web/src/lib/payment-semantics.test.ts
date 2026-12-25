import { filterDeals, parseFilters, TOPICS } from '@deals/core';
import { createFormatter, createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import en from '../../messages/en.json';
import zh from '../../messages/zh.json';
import { paymentDeals } from '../../test/payment-fixtures';
import { compareRow, priceParts, type T } from './deal-view';
import { renderFeed } from './feed';

vi.mock('./data', () => ({
  getPublishedDeals: () => paymentDeals,
  siteUrl: (path: string) => new URL(path, 'https://example.com').href,
}));
vi.mock('./seo', () => ({
  localePath: (path: string, locale: string) => (locale === 'zh' ? `/zh${path}` : path),
  feedPath: () => '/feed.xml',
}));

const now = new Date('2026-12-24T00:00:00Z');
const topic = TOPICS.find((entry) => entry.slug === 'lifetime');

describe('payment frequency is independent of entitlement', () => {
  it('keeps old filter and topic URLs selecting all and only one-time payments', () => {
    const slugs = (deals: typeof paymentDeals) => deals.map(({ product }) => product.slug);
    const expected = ['annual-access', 'credit-pack', 'perpetual'];
    expect(slugs(filterDeals(paymentDeals, parseFilters({ lifetime: '1' }), now))).toEqual(
      expected,
    );
    expect(topic && slugs(paymentDeals.filter(topic.match))).toEqual(expected);
  });

  for (const locale of ['en', 'zh'] as const) {
    const messages = locale === 'en' ? en : zh;
    const t = createTranslator({ locale, messages, namespace: 'deal' }) as T;
    const fmt = createFormatter({ locale, timeZone: 'UTC' });
    const oneTime = locale === 'en' ? 'one-time payment' : '一次性付费';
    const yearly = locale === 'en' ? '/ year' : '/ 年';

    it(`presents the filter and quick link as payment choices (${locale})`, () => {
      expect(messages.discover.lifetime.toLowerCase()).toBe(oneTime);
      expect(messages.hero.quick.lifetime).toBe(
        locale === 'en' ? 'One-time purchases' : '一次性付费',
      );
      expect(topic?.title[locale]).toBe(locale === 'en' ? 'One-time purchases' : '一次性付费优惠');
    });

    it(`preserves each plan, price and billing frequency in shared views and RSS (${locale})`, async () => {
      const rss = await (await renderFeed(locale)).text();
      const items = rss.match(/<item>[\s\S]*?<\/item>/g);
      expect(items).toHaveLength(4);
      for (const d of paymentDeals) {
        const unit = d.product.slug === 'recurring' ? yearly : oneTime;
        const money = `$${d.priceAmount}`;
        expect(priceParts(d, locale, t)).toMatchObject({ price: money, unit });
        expect(compareRow(d, now, locale, t, fmt)).toMatchObject({
          plan: d.plan[locale],
          price: expect.stringContaining(`${money} ${unit}`),
        });
        const item = items?.find((xml) => xml.includes(`/p/${d.product.slug}?`));
        expect(item).toContain(`${money} ${unit}`);
        expect(item).toContain(d.plan[locale]);
        if (d.product.slug !== 'perpetual') expect(item).not.toMatch(/\blifetime\b|买断/i);
      }
    });
  }
});
