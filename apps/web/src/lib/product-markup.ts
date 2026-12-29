import { type DealView, dealState, type Locale, pick } from '@deals/core';

/** Keep unpriced benefits and discounts discoverable without inventing a zero-price offer. */
export function productMarkup(
  deal: DealView,
  now: Date,
  locale: Locale,
  url: string,
  image: string | null,
  description: string,
) {
  const state = dealState(deal, now);
  const page = {
    '@context': 'https://schema.org',
    name: deal.product.name,
    url,
    description,
    ...(image ? { image } : {}),
  };
  if (deal.priceAmount === null || !deal.currency) {
    return { ...page, '@type': 'ItemPage', inLanguage: locale === 'zh' ? 'zh-CN' : 'en' };
  }
  const validUntil = deal.observedEndedAt ? null : (deal.endsAt ?? deal.endsOn);
  // An upcoming promotion need not support preorders. An unknown start cannot establish stock.
  const availability = state === 'ended' ? 'OutOfStock' : state === 'live' ? 'InStock' : null;
  return {
    ...page,
    '@type': 'Product',
    offers: {
      '@type': 'Offer',
      name: pick(deal.plan, locale),
      price: deal.priceAmount,
      priceCurrency: deal.currency,
      ...(validUntil ? { priceValidUntil: validUntil } : {}),
      ...(availability ? { availability: `https://schema.org/${availability}` } : {}),
      url: deal.merchantUrl,
    },
  };
}
