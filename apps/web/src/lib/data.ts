import 'server-only';
import type { Locale } from '@deals/core';
import {
  getDb,
  getPriceHistory,
  getProduct,
  listDeals,
  listEvents,
  listProductChanges,
} from '@deals/db';
import { unstable_cache } from 'next/cache';
import { connection } from 'next/server';
import { getLocale } from 'next-intl/server';
import { cache } from 'react';
import { toLocale } from './deal-view';

/** Share public data across requests; keep rendering and the deal clock request-scoped. */
function publicQuery<Args extends unknown[], Result>(
  name: string,
  tags: Array<'deals' | 'events'>,
  query: (...args: Args) => Promise<Result>,
) {
  const cached = unstable_cache(query, [name], {
    revalidate: 60,
    tags,
  });
  return cache(async (...args: Args) => {
    await connection();
    return cached(...args);
  });
}

export const getPublishedDeals = publicQuery('published-deals', ['deals', 'events'], () =>
  listDeals(getDb()),
);
export const getProductChanges = publicQuery('sitemap-products', ['deals', 'events'], () =>
  listProductChanges(getDb()),
);
export const getEvents = publicQuery('events', ['events'], () => listEvents(getDb()));
export const getProductBySlug = publicQuery('product', ['deals'], (slug: string) =>
  getProduct(getDb(), slug),
);
export const getProductDeals = publicQuery('product-deals', ['deals', 'events'], (slug: string) =>
  listDeals(getDb(), { productSlug: slug }),
);

const getObservations = publicQuery('approved-price-history', ['deals'], async (ids: number[]) => {
  const rows = await getPriceHistory(getDb(), ids);
  // Next's Data Cache uses JSON, including on disk. Store the same shape on hits and misses.
  return rows.map((row) => ({ ...row, observedAt: row.observedAt.toISOString() }));
});

/** Approved price changes of every published deal of a product, oldest first. */
export const getProductPriceHistory = cache(async (slug: string) => {
  const deals = await getProductDeals(slug);
  const rows = await getObservations(deals.map((d) => d.id));
  return rows.map((row) => ({ ...row, observedAt: new Date(row.observedAt) }));
});

/** One clock reading per request, so every card on a page agrees about "now". */
export const getNow = cache(() => new Date());

export async function getLang(): Promise<Locale> {
  return toLocale(await getLocale());
}

export function siteUrl(path = '/') {
  return new URL(path, process.env.SITE_URL ?? 'http://localhost:3000').toString();
}
