import { describe, expect, it, vi } from 'vitest';
import { paymentDeals } from '../../test/payment-fixtures';
import { renderFeed } from './feed';

vi.mock('./data', () => ({
  getPublishedDeals: () => {
    const deal = paymentDeals[0];
    if (!deal) throw new Error('Missing fixture');
    const offers = Array.from({ length: 32 }, (_, i) => ({
      ...deal,
      id: i + 1,
      rank: i,
      checkedOn: '2026-12-23',
    }));
    const ai = {
      ...deal,
      id: 80,
      product: { ...deal.product, category: 'ai', name: 'Test & AI' },
      checkedOn: '2026-12-22',
      endsOn: '2099-01-01',
    };
    return [...offers, ai, { ...ai, id: 81, observedEndedAt: '2026-12-23T00:00:00Z' }];
  },
  siteUrl: (path: string) => new URL(path, 'https://example.org').href,
}));
vi.mock('@/i18n/navigation', () => ({
  getPathname: ({ href, locale }: { href: string; locale: string }) =>
    locale === 'zh' ? `/zh${href}` : href,
}));
const request = (q: string) => new Request(`https://example.org/feed.xml?${q}`);
describe('category RSS', () => {
  it('filters before taking 30 and keeps the selected offer and original GUID', async () => {
    const all = await (await renderFeed('en')).text();
    expect(all.match(/<item>/g)).toHaveLength(30);
    expect(all).not.toContain('offer=80');
    for (const locale of ['zh', 'en'] as const) {
      const xml = await (await renderFeed(locale, request('category=ai'))).text();
      const base = `https://example.org${locale === 'zh' ? '/zh' : ''}`;
      expect(xml.match(/<item>/g)).toHaveLength(1);
      expect(xml).toContain(`href="${base}/feed.xml?category=ai"`);
      expect(xml).toContain(`${base}/category/ai</link>`);
      expect(xml).toContain('Test &#38; AI');
      expect(xml).toContain('offer=80</link>');
      expect(xml).toContain('#deal-80</guid>');
      expect(xml).toContain(locale === 'zh' ? '开始时间待确认 · 截止' : 'Start unconfirmed · Ends');
    }
  });
  it('keeps an empty feed undated and rejects unknown or repeated categories', async () => {
    const empty = await (await renderFeed('zh', request('category=cloud'))).text();
    expect(empty).not.toMatch(/<item>|lastBuildDate|1970/);
    for (const q of ['category=', 'category=bogus', 'category=ai&category=ai']) {
      expect((await renderFeed('en', request(q))).status).toBe(400);
    }
  });
});
