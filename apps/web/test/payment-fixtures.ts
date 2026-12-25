import type { DealView, Localized } from '@deals/core';

const label = (en: string, zh: string): Localized => ({ en, zh });

const paymentExamples = [
  {
    slug: 'annual-access',
    plan: label('Solo Maker: one year', 'Solo Maker：一年使用权'),
    price: 5,
  },
  { slug: 'credit-pack', plan: label('450 credits', '450 点数'), price: 1.99 },
  { slug: 'perpetual', plan: label('Lifetime license', '终身买断授权'), price: 19 },
  { slug: 'recurring', plan: label('Subscription', '自动续费订阅'), price: 29 },
] as const;

export const paymentDeals: DealView[] = paymentExamples.map(({ slug, plan, price }, index) => ({
  id: index + 1,
  rank: index + 1,
  product: {
    id: index + 1,
    slug,
    name: slug,
    category: 'developer',
    website: null,
    summary: label('Test product', '测试产品'),
    logoPath: null,
  },
  event: { id: 1, slug: 'evergreen', kind: 'evergreen', name: label('Always on', '长期活动') },
  status: 'published',
  offerKey: 'default',
  // A perpetual entitlement can also be a discount, not just offerType=lifetime.
  offerType: slug === 'annual-access' ? 'bundle' : 'discount',
  benefitSummary: slug === 'annual-access' ? label('Starter bundle', '入门组合包') : null,
  plan,
  priceAmount: price,
  currency: 'USD',
  billing: slug === 'recurring' ? 'year' : 'one_time',
  oneTime: slug !== 'recurring',
  terms: plan,
  merchantUrl: 'https://example.com',
  sourceUrl: null,
  checkedOn: '2026-12-24',
  verified: true,
  originalAmount: null,
  discountPercent: null,
  discountAmount: null,
  code: null,
  noCode: true,
  estimatedValue: null,
  howToClaim: null,
  existingUsers: false,
  startsOn: null,
  endsOn: null,
  startsAt: null,
  endsAt: null,
  dateZone: null,
  observedLiveOn: null,
  observedEndedAt: null,
  renewal: null,
  eligibility: null,
  cardNote: null,
}));
