import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  agentProposalSchema,
  agentQuote,
  MAX_AGENT_LINE_BYTES,
  merchantLocator,
  submissionFingerprint,
} from './agent-proposal-input.ts';
import { readBoundedInput } from './bounded-input.ts';
import { inspectBlocks, locateBlocks } from './evidence-blocks.ts';
import { createFetcher, type Fetcher, type Page } from './fetcher.ts';
import { cleanMerchantUrl } from './upstream.ts';
import { sha256 } from './util.ts';

const contract = z.strictObject({
  // Preserve the exact transport URL: referral parameters can be part of an offer.
  proposal: agentProposalSchema.extend({ merchantUrl: merchantLocator }),
  campaign: z
    .strictObject({ url: merchantLocator, evidence: z.array(agentQuote).min(1).max(40) })
    .optional(),
});
const documentUrl = (value: string) => {
  const url = new URL(value);
  url.hash = '';
  return url.href;
};
export function parsePreflight(text: string) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('invalid JSON');
  }
  const result = contract.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`invalid inspection input: ${issue?.path.join('.') || 'input'}`);
  }
  const { proposal, campaign } = result.data;
  if (
    campaign &&
    (new URL(campaign.url).origin !== new URL(proposal.merchantUrl).origin ||
      documentUrl(cleanMerchantUrl(campaign.url)) ===
        documentUrl(cleanMerchantUrl(proposal.merchantUrl)))
  ) {
    throw new Error('campaign must be a distinct document on the primary HTTPS origin');
  }
  return result.data;
}

/** Pure evidence route. No catalog, model, classification, queue or approval capability. */
export async function inspectAgentEvidence(
  input: ReturnType<typeof parsePreflight>,
  fetcher: Pick<Fetcher, 'raw'>,
  signal: AbortSignal,
) {
  const { proposal, campaign } = input;
  const requests = [
    { role: 'product_plan', url: proposal.merchantUrl, evidence: proposal.evidence },
    ...(campaign ? [{ role: 'campaign', url: campaign.url, evidence: campaign.evidence }] : []),
  ];
  const documents = await inspectDocuments(requests, proposal.merchantPlan, fetcher, signal);
  return {
    version: 1,
    type: 'evidence_preflight',
    dryRun: true,
    fetchOutcome: documents.some((doc) => 'error' in doc) ? 'incomplete' : 'complete',
    decision: 'not_reviewed',
    identity: 'not_checked',
    requestFingerprint: sha256(JSON.stringify(input)),
    proposalFingerprint: submissionFingerprint(agentProposalSchema.parse(proposal)),
    discoveryUrl: proposal.sourceUrl,
    product: proposal.product.name,
    merchantPlan: proposal.merchantPlan,
    documents,
  };
}

async function inspectDocuments(
  requests: { role: string; url: string; evidence: z.infer<typeof agentQuote>[] }[],
  merchantPlan: string | null,
  fetcher: Pick<Fetcher, 'raw'>,
  signal: AbortSignal,
) {
  const seen = new Set<string>();
  const documents = [];
  for (const { role, url, evidence } of requests) {
    signal.throwIfAborted();
    const requestedUrl = documentUrl(url);
    const start = { role, requestedUrl, requestedAt: new Date().toISOString() };
    let fetch = { ...start, finalUrl: null as string | null, status: null as number | null };
    try {
      const res = await fetcher.raw(requestedUrl, {
        accept: 'text/html,application/xhtml+xml',
        maxBytes: 2 * 1024 * 1024,
      });
      signal.throwIfAborted();
      fetch = { ...start, finalUrl: documentUrl(res.url), status: res.status };
      if (new URL(res.url).origin !== new URL(requestedUrl).origin)
        throw new Error('unexpected-origin');
      if (res.status !== 200) throw new Error('not-200');
      if (res.truncated) throw new Error('truncated-html');
      if (!/^(text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(res.contentType))
        throw new Error('not-html');
      const final = documentUrl(res.url);
      if (seen.has(final)) throw new Error('duplicate-final-document');
      seen.add(final);
      const encoding = /charset=["']?([\w-]+)/i.exec(res.contentType)?.[1] ?? 'utf-8';
      let html: string;
      try {
        html = new TextDecoder(encoding, { fatal: true }).decode(res.body);
      } catch {
        throw new Error('unsupported-encoding');
      }
      const analysis = inspectBlocks(html, merchantPlan, evidence);
      documents.push({
        ...fetch,
        observedAt: new Date().toISOString(),
        contentType: res.contentType,
        bodyHash: createHash('sha256').update(res.body).digest('hex'),
        ...analysis,
      });
    } catch (e) {
      signal.throwIfAborted();
      const allow = [
        'unexpected-origin',
        'not-200',
        'truncated-html',
        'not-html',
        'duplicate-final-document',
        'unsupported-encoding',
        'unsupported_structure',
      ];
      const reason = e instanceof Error && allow.includes(e.message) ? e.message : 'fetch-failed';
      documents.push({
        ...fetch,
        observedAt: new Date().toISOString(),
        error: reason,
        fields: evidence.map(({ field, quote }) => ({ field, quote, location: 'unavailable' })),
      });
    }
  }
  return documents;
}

// Report the exact captures used for extraction. Finding an excerpt in the text
// does not assert that it belongs to a particular SKU or applies at checkout.
export function compareCandidatePages(
  selected: Page,
  other: Page | undefined,
  route: string,
  merchantPlan: string | null,
  quotes: { field: string; quote: string }[],
) {
  if (!other || !selected.structure || !other.structure)
    return { status: route === 'different-origin' ? route : 'incomplete' };
  const evidence = quotes.slice(0, 40).flatMap((q) => {
    const item = agentQuote.safeParse(q);
    return item.success ? [item.data] : [];
  });
  if (!evidence.length) return { status: 'no-quotes' };
  const documents = [selected.structure, other.structure].map((structure, index) => ({
    role: index === 0 ? 'selected' : 'alternate',
    status: index === 0 ? selected.status : other.status,
    textHash: index === 0 ? selected.hash : other.hash,
    structureHash: structure.structureHash,
    fields: locateBlocks(structure, merchantPlan, evidence).fields.map((f) => [
      f.field,
      f.location,
    ]),
  }));
  const alternateOnly = [
    ...new Set(
      evidence
        .filter(
          (_, i) =>
            documents[0]?.fields[i]?.[1] === 'not_located' &&
            ['page_only', 'sku_block'].includes(documents[1]?.fields[i]?.[1] ?? ''),
        )
        .map((e) => e.field),
    ),
  ];
  const excerptOnly = [
    ...new Set(
      evidence
        .filter(
          (e) =>
            !selected.text.includes(e.quote) &&
            other.text.includes(e.quote) &&
            !alternateOnly.includes(e.field),
        )
        .map((e) => e.field),
    ),
  ];
  return { status: 'compared', alternateOnly, excerptOnly, documents };
}

export async function runEvidencePreflight(file: string, signal: AbortSignal) {
  const input = parsePreflight(await readBoundedInput(file, signal, MAX_AGENT_LINE_BYTES));
  return inspectAgentEvidence(
    input,
    createFetcher(signal, 1, 1000, {
      httpsOnly: true,
      onlyOrigin: new URL(input.proposal.merchantUrl).origin,
    }),
    signal,
  );
}
