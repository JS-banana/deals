import { currentEvent, dealState, parseFilters, pick } from '@deals/core';
import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { Discovery, parsePage } from '@/components/deals/discovery';
import { Hero } from '@/components/home/hero';
import { SnowField } from '@/components/home/winter-scene';
import { getEvents, getLang, getNow, getPublishedDeals } from '@/lib/data';
import { isWinterAtmosphere, resolveSeasonTheme } from '@/lib/season-theme';
import { alternatesFor, JsonLd, pageUrl } from '@/lib/seo';

/**
 * Filtered views get noindex. `page` is not a filter: infinite scroll rewrites the URL to `?page=2`
 * as soon as the list end is near, which in Google's tall render viewport happens on load, and a
 * noindex there would drop the home page itself. Paged URLs already canonicalize to `/`.
 */
const FILTER_KEYS = ['category', 'status', 'q', 'existing', 'lifetime', 'sort'];

export async function generateMetadata(props: PageProps<'/[locale]'>): Promise<Metadata> {
  const [locale, params, events, t] = await Promise.all([
    getLang(),
    props.searchParams,
    getEvents(),
    getTranslations('meta'),
  ]);
  // Filtered views are shareable but should not compete with the main page in search results.
  const filtered = FILTER_KEYS.some((key) => key in params);
  // Keep seasonal search context in the document title while the headline stays evergreen.
  const season = currentEvent(events, getNow());
  return {
    title:
      season?.kind === 'seasonal'
        ? t('seasonTitle', { event: pick(season.name, locale) })
        : undefined,
    alternates: alternatesFor('/', locale),
    robots: filtered ? { index: false, follow: true } : undefined,
  };
}

export default async function HomePage(props: PageProps<'/[locale]'>) {
  const [params, deals, events, locale, t] = await Promise.all([
    props.searchParams,
    getPublishedDeals(),
    getEvents(),
    getLang(),
    getTranslations(),
  ]);
  const now = getNow();
  const event = currentEvent(events, now);
  const winter = isWinterAtmosphere(resolveSeasonTheme(now, event));
  const filters = parseFilters(params);
  const states = deals.map((d) => dealState(d, now));
  const activeCount = states.filter((state) => state !== 'ended').length;
  const liveCount = states.filter((state) => state === 'live').length;
  const home = pageUrl('/', locale);

  return (
    <>
      <Hero
        event={event}
        filters={filters}
        activeCount={activeCount}
        liveCount={liveCount}
        now={now}
        winter={winter}
      />
      {/* In winter the catalog is a snowfield rising out of the sky; the page snow piles up on
          its top edge (see globals.css and WinterCanvas). */}
      <div
        className={winter ? 'catalog-sheet' : undefined}
        data-snow-ground={winter ? '' : undefined}
      >
        {winter && <SnowField />}
        <section
          id="catalog"
          aria-labelledby="deals-title"
          className="mx-auto max-w-7xl scroll-mt-20 px-4 pt-5 sm:px-6 sm:pt-7 lg:px-8"
        >
          <h2 id="deals-title" className="sr-only">
            {t('discover.title')}
          </h2>
          <Discovery
            deals={deals}
            filters={filters}
            page={parsePage(params.page)}
            basePath="/"
            hideSearch
            now={now}
          />
        </section>
      </div>
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@type': 'WebSite',
          name: t('meta.siteName'),
          url: home,
          inLanguage: locale === 'zh' ? 'zh-CN' : 'en',
        }}
      />
    </>
  );
}
