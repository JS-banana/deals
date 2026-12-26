import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import type { AgentProposalInput } from './agent-proposal-input.ts';
import type { Fetcher } from './fetcher.ts';
import { httpsLink } from './sources/types.ts';
import { hostOf, isSharedHost, normalizeName } from './upstream.ts';
import { fold } from './verify.ts';

/** Small product-specific registry, reviewed in code. Never grant trust to every link on a host. */
const AUTHORITIES = [
  {
    product: 'AdGuard Mail',
    authorityProduct: 'AdGuard Ad Blocker',
    authorityHost: 'adguard.com',
    path: '/en/blog/adguard-mail.html',
    merchantHost: 'adguard-mail.com',
    productLinkPath: '/welcome.html',
  },
] as const;

export interface IdentityProduct {
  name: string;
  slug: string;
  /** Exact hosts from the known product website and published offers only. */
  hosts: Set<string>;
}

export interface IdentityProof {
  authorityUrl: string;
  linkUrl: string;
  authorityFinalUrl: string | null;
  merchantFinalUrl: string;
  htmlSha256: string | null;
  fetchedAt: string | null;
  href: string | null;
  context: string | null;
  status: 'verified' | 'unsupported' | 'unconfirmed' | 'unavailable';
}

export interface IdentityResult {
  product: string;
  finalHost: string | null;
  status: 'catalog' | 'authority' | 'unconfirmed';
  proofs: IdentityProof[];
}

export function exactProduct<T extends { name: string; slug: string }>(rows: T[], name: string) {
  const normalized = normalizeName(name);
  return rows.filter(
    (p) => normalizeName(p.name) === normalized || normalizeName(p.slug) === normalized,
  );
}

const safeLink = (raw: string, base?: string) => {
  const link = httpsLink(raw, base);
  if (!link || new URL(link).port) return null;
  return link;
};

const authorityPage = (raw: string, path: string, host: string) => {
  const url = new URL(raw);
  return hostOf(raw) === host && url.pathname === path && !url.search && !url.hash;
};

/** Registered authority links are observed on an independently fetched live page. */
export async function verifyIdentity(
  fetcher: Fetcher,
  input: { product: { name: string }; identity: AgentProposalInput['identity'] },
  finalUrl: string,
  catalog: IdentityProduct[],
  known: IdentityProduct | undefined,
): Promise<IdentityResult> {
  const host = hostOf(finalUrl);
  const result: IdentityResult = {
    product: known?.name ?? input.product.name,
    finalHost: host,
    status: host && !isSharedHost(host) && known?.hosts.has(host) ? 'catalog' : 'unconfirmed',
    proofs: [],
  };
  for (const claim of input.identity) {
    const proof: IdentityProof = {
      ...claim,
      authorityFinalUrl: null,
      merchantFinalUrl: finalUrl,
      htmlSha256: null,
      fetchedAt: null,
      href: null,
      context: null,
      status: 'unsupported',
    };
    result.proofs.push(proof);
    const rule = AUTHORITIES.find((r) => {
      const roots = exactProduct(catalog, r.authorityProduct);
      return (
        normalizeName(result.product) === normalizeName(r.product) &&
        host === r.merchantHost &&
        authorityPage(claim.authorityUrl, r.path, r.authorityHost) &&
        safeLink(claim.linkUrl) !== null &&
        hostOf(claim.linkUrl) === r.merchantHost &&
        new URL(claim.linkUrl).pathname === r.productLinkPath &&
        roots.length === 1 &&
        roots[0]?.hosts.has(r.authorityHost)
      );
    });
    // Unknown publishers can still be reviewed as locators; they cannot bootstrap trust.
    if (!rule) continue;
    proof.status = 'unconfirmed';
    try {
      const raw = await fetcher.raw(claim.authorityUrl, {
        onlyOrigin: new URL(claim.authorityUrl).origin,
        accept: 'text/html,application/xhtml+xml',
        maxBytes: 2 * 1024 * 1024,
      });
      proof.fetchedAt = new Date().toISOString();
      proof.authorityFinalUrl = raw.url;
      proof.htmlSha256 = createHash('sha256').update(raw.body).digest('hex');
      if (raw.status !== 200 || raw.truncated || !/html|xml/i.test(raw.contentType)) {
        proof.status = 'unavailable';
        continue;
      }
      if (!safeLink(raw.url) || !authorityPage(raw.url, rule.path, rule.authorityHost)) continue;
      const $ = load(new TextDecoder().decode(raw.body));
      $('script,style,noscript,template,[hidden],iframe,[aria-hidden="true"]').remove();
      const target = safeLink(claim.linkUrl);
      const title = fold(`${$('title').first().text()} ${$('h1').first().text()}`);
      // Require a product-specific official page, not a generic footer link.
      if (!normalizeName(title).includes(normalizeName(rule.product))) continue;
      for (const a of $('a[href]').toArray()) {
        const href = $(a).attr('href');
        if (!href || safeLink(href, raw.url) !== target) continue;
        const context = fold($(a).closest('p,li,div').text() || $(a).text());
        if (
          !normalizeName(context).includes(normalizeName(rule.product)) &&
          !normalizeName($(a).text()).includes(normalizeName(rule.product))
        )
          continue;
        proof.href = href;
        proof.context = context.slice(0, 500);
        proof.status = 'verified';
        if (result.status === 'unconfirmed') result.status = 'authority';
        break;
      }
    } catch {
      proof.status = 'unavailable';
    }
  }
  return result;
}
