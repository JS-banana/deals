import type { DealView, Product } from '@deals/core';
import type { AuditInputs } from '@deals/db';
import { load } from 'cheerio';
import { z } from 'zod';
import type { Fetcher, Page } from './fetcher.ts';
import { hostOf, isSharedHost, normalizeName } from './upstream.ts';
import { sha256 } from './util.ts';
import { hasLabel } from './verify.ts';

type Authority = NonNullable<AuditInputs['authority']>;
type Confirmation = {
  product: Product;
  authority?: Authority;
  method: 'catalog' | 'organization' | 'cask';
};

// Names, links and structured data on the submitted site cannot self-certify it.
// Only an independently published product or the registry's own verified data counts.
export function knownPublisher(
  product: Product,
  page: Page,
  history: DealView[],
): Confirmation | undefined {
  const host = hostOf(page.url);
  if (!host || isSharedHost(host) || hostOf(product.website ?? '') !== host) return;
  const seen = new Map<number, DealView['product']>();
  for (const d of history) {
    if (
      d.status !== 'published' ||
      !d.product.website ||
      hostOf(d.product.website) !== host ||
      hostOf(d.merchantUrl) !== host ||
      !hasLabel(d.product.name, page.title ?? '') ||
      !hasLabel(d.product.name, product.name)
    )
      continue;
    if (
      normalizeName(product.name) !== normalizeName(d.product.name) &&
      !product.name.startsWith(`${d.product.name} `)
    )
      continue;
    seen.set(d.product.id, d.product);
  }
  if (seen.size !== 1) return;
  const [entry] = seen.values();
  if (!entry) return;
  const { id: _, ...catalog } = entry;
  return { product: catalog, method: 'catalog' };
}

export function verifiedOrganization(html: string, name: string, domain: string) {
  const $ = load(html);
  const badges = $('details.js-dropdown-details').filter(
    (_, el) =>
      $(el).children('summary[title="Label: Verified"]').length === 1 &&
      !$(el).closest('article,.markdown-body,.user-generated-content').length,
  );
  if (
    badges.length !== 1 ||
    normalizeName(badges.find('p strong').first().text()) !== normalizeName(name) ||
    !/verified that the organization .+ controls the domains?:/i.test(
      badges.find('p').first().text().trim(),
    )
  )
    return;
  const listing = badges
    .find('ul li')
    .toArray()
    .find(
      (el) =>
        $(el).find('svg.octicon-verified').length === 1 &&
        $(el).text().trim().toLowerCase() === domain,
    );
  if (listing) return `${badges.find('p').first().text().trim()} ${domain}`;
}
const cask = z.object({
  token: z.string(),
  tap: z.literal('homebrew/cask'),
  name: z.array(z.string()),
  homepage: z.url(),
  disabled: z.literal(false),
});

export async function registryPublisher(
  product: Product,
  page: Page,
  fetcher: Pick<Fetcher, 'raw'>,
  signal: AbortSignal,
): Promise<Confirmation | undefined> {
  const host = hostOf(page.url);
  if (!host || isSharedHost(host) || hostOf(product.website ?? '') !== host) return;
  const brand = product.name.split(/[^A-Za-z0-9-]/)[0]?.toLowerCase();
  if (
    !brand ||
    !/^[a-z][a-z0-9-]{2,38}$/.test(brand) ||
    !hasLabel(brand, product.name) ||
    !hasLabel(brand, page.title ?? '')
  )
    return;
  const roots = ['https://github.com', 'https://formulae.brew.sh'] as const;
  for (const root of roots) {
    const org = root === roots[0];
    const url = org ? `${root}/${brand}` : `${root}/api/cask/${brand}.json`;
    try {
      const res = await fetcher.raw(url, {
        accept: org ? 'text/html' : 'application/json',
        onlyOrigin: root,
        maxBytes: 1500000,
      });
      if (res.truncated || res.status !== 200 || res.url !== url) continue;
      const body = new TextDecoder().decode(res.body);
      let context: string | undefined;
      let linkUrl = new URL(page.url).origin;
      if (org && /^text\/html\b/i.test(res.contentType))
        context = verifiedOrganization(body, brand, host);
      if (!org && /^application\/json\b/i.test(res.contentType)) {
        const entry = cask.parse(JSON.parse(body));
        const homepage = new URL(entry.homepage);
        if (
          entry.token !== brand ||
          !entry.name.some((n) => normalizeName(n) === normalizeName(product.name)) ||
          homepage.protocol !== 'https:' ||
          homepage.username ||
          homepage.password ||
          homepage.port ||
          hostOf(entry.homepage) !== host
        )
          continue;
        linkUrl = entry.homepage;
        context = JSON.stringify(entry);
      }
      if (context)
        return {
          product,
          method: org ? 'organization' : 'cask',
          authority: {
            authorityUrl: url,
            authorityFinalUrl: res.url,
            linkUrl,
            htmlSha256: sha256(body),
            fetchedAt: new Date().toISOString(),
            context: context.slice(0, 500),
          },
        };
    } catch {
      signal.throwIfAborted();
    }
  }
}
