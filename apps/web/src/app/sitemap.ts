import { CATEGORIES, LOCALES, TOPICS } from '@deals/core';
import type { MetadataRoute } from 'next';
import { getEvents, getProductChanges } from '@/lib/data';
import { languageAlternates, pageUrl } from '@/lib/seo';

export const dynamic = 'force-dynamic';

/** Every public page in both languages, each with its hreflang alternates. */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [products, events] = await Promise.all([getProductChanges(), getEvents()]);
  const lastChanged = new Map(products.map((p) => [`/p/${p.slug}`, p.lastModified]));
  const paths = [
    '/',
    '/events',
    '/privacy',
    '/about',
    ...events.map((e) => `/events/${e.slug}`),
    ...CATEGORIES.map((c) => `/category/${c.slug}`),
    ...TOPICS.map((topic) => `/topics/${topic.slug}`),
    ...lastChanged.keys(),
  ];

  return paths.flatMap((path) =>
    LOCALES.map((locale) => ({
      url: pageUrl(path, locale),
      lastModified: lastChanged.get(path),
      alternates: { languages: languageAlternates(path) },
    })),
  );
}
