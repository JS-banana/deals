import { dealState, pick } from '@deals/core';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getFormatter, getTranslations } from 'next-intl/server';
import { CommunityVotes } from '@/components/deals/community-votes';
import { DealCard } from '@/components/deals/deal-card';
import { CategoryFeed, EndedNotice } from '@/components/deals/offer-notice';
import {
  DealFacts,
  DealHistory,
  DealPanel,
  PriceHistory,
  ProductHeader,
} from '@/components/deals/product-detail';
import { Breadcrumbs } from '@/components/site/breadcrumbs';
import {
  getLang,
  getNow,
  getProductDeals,
  getProductPriceHistory,
  getPublishedDeals,
  siteUrl,
} from '@/lib/data';
import {
  categoryName,
  liveAlternatives,
  logoSrc,
  mainDeal,
  offerDescription,
} from '@/lib/deal-view';
import { productMarkup } from '@/lib/product-markup';
import { alternatesFor, JsonLd, keywordList, pageUrl } from '@/lib/seo';

export async function generateMetadata(props: PageProps<'/[locale]/p/[slug]'>): Promise<Metadata> {
  const { slug } = await props.params;
  const { offer } = await props.searchParams;
  const [locale, deals, t, td, fmt] = await Promise.all([
    getLang(),
    getProductDeals(slug),
    getTranslations('product'),
    getTranslations('deal'),
    getFormatter(),
  ]);
  const now = getNow();
  const deal = mainDeal(deals, now, offer);
  if (!deal) return {};
  const description = offerDescription(deal, now, locale, td, fmt);
  const name = deal.product.name;
  const event = pick(deal.event.name, locale);
  // Seasonal deals put the sale in the title, matching searches like "TablePro black friday".
  const title =
    deal.event.kind === 'seasonal'
      ? t('metaTitleEvent', { name, event })
      : t('metaTitle', { name });
  return {
    title,
    description,
    keywords: [
      ...keywordList(t('metaKeywords', { name })),
      event,
      categoryName(deal.product.category, locale),
    ],
    // Offer links select a quote for visitors. Search indexes the stable product URL in each locale.
    alternates: alternatesFor(`/p/${slug}`, locale),
    openGraph: { title, description },
  };
}

export default async function ProductPage(props: PageProps<'/[locale]/p/[slug]'>) {
  const { slug } = await props.params;
  const { offer } = await props.searchParams;
  const [locale, deals, allDeals, history, t, tc, td, fmt] = await Promise.all([
    getLang(),
    getProductDeals(slug),
    getPublishedDeals(),
    getProductPriceHistory(slug),
    getTranslations('product'),
    getTranslations('common'),
    getTranslations('deal'),
    getFormatter(),
  ]);
  const now = getNow();
  const deal = mainDeal(deals, now, offer);
  if (!deal) notFound();
  const { product } = deal;

  const points = history
    .filter((o) => o.dealId === deal.id && o.priceAmount !== null && o.currency === deal.currency)
    .map((o) => ({ id: o.id, at: o.observedAt, amount: o.priceAmount ?? 0 }));

  const ended = dealState(deal, now) === 'ended';
  const similar = ended ? [] : liveAlternatives(allDeals, deal, now).similar;
  const logo = logoSrc(product.logoPath);
  const markup = productMarkup(
    deal,
    now,
    locale,
    pageUrl(`/p/${product.slug}`, locale),
    logo ? siteUrl(logo) : null,
    offerDescription(deal, now, locale, td, fmt),
  );

  return (
    <div className="mx-auto max-w-7xl space-y-8 px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
      <Breadcrumbs
        items={[
          { label: tc('home'), href: '/' },
          {
            label: categoryName(product.category, locale),
            href: `/category/${product.category}`,
          },
          { label: product.name, href: `/p/${product.slug}` },
        ]}
      />
      <ProductHeader product={product} />
      {ended && <EndedNotice deal={deal} deals={allDeals} now={now} />}
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_24rem] lg:items-start lg:gap-12">
        <div className="order-2 space-y-8 lg:order-1">
          <section aria-labelledby="facts-title" className="space-y-1">
            <h2 id="facts-title" className="text-lg font-semibold">
              {t('details')}
            </h2>
            <DealFacts deal={deal} now={now} />
          </section>
          <div className="space-y-2">
            {!ended && <CommunityVotes dealId={deal.id} />}
            <CategoryFeed category={product.category} />
          </div>
          <DealHistory deals={deals} currentId={deal.id} now={now} />
          {deal.currency && <PriceHistory points={points} currency={deal.currency} />}
        </div>
        <div className="order-1 lg:sticky lg:top-24 lg:order-2">
          <DealPanel deal={deal} now={now} />
        </div>
      </div>
      {similar.length > 0 && (
        <section aria-labelledby="similar-title" className="space-y-4 pt-4">
          <h2 id="similar-title" className="text-2xl font-semibold">
            {t('similarLive')}
          </h2>
          <ul className="grid gap-x-4 gap-y-5 sm:grid-cols-2 lg:grid-cols-3">
            {similar.map((d) => (
              <li key={d.id} className="min-w-0">
                <DealCard deal={d} now={now} />
              </li>
            ))}
          </ul>
        </section>
      )}
      <JsonLd data={markup} />
    </div>
  );
}
