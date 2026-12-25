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
import { inspectBlocks } from './evidence-blocks.ts';
import { createFetcher, type Fetcher } from './fetcher.ts';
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

/** Compare triage with the other submitted candidate, never with an implicit discovery URL. */
export async function compareCandidatePages(
  selected: string,
  alternate: string,
  merchantPlan: string | null,
  quotes: { field: string; quote: string }[],
  signal: AbortSignal,
) {
  const pair = z.tuple([merchantLocator, merchantLocator]).safeParse([selected, alternate]);
  if (!pair.success) return { status: 'invalid-url' };
  const [first, second] = pair.data;
  const origin = new URL(first).origin;
  if (new URL(second).origin !== origin) return { status: 'different-origin' };
  if (documentUrl(cleanMerchantUrl(first)) === documentUrl(cleanMerchantUrl(second)))
    return { status: 'same-document' };
  const evidence = quotes.slice(0, 40).flatMap((q) => {
    const parsed = agentQuote.safeParse(q);
    return parsed.success ? [parsed.data] : [];
  });
  if (!evidence.length) return { status: 'no-quotes' };
  const documents = await inspectDocuments(
    [
      { role: 'selected', url: first, evidence },
      { role: 'alternate', url: second, evidence },
    ],
    merchantPlan,
    createFetcher(signal, 1, 1000, { httpsOnly: true, onlyOrigin: origin }),
    signal,
  );
  // Compare the same literal by index. A failure on the selected page isn't a missing quote.
  const [chosen, other] = documents;
  const alternateOnly = other?.fields.flatMap((f, i) =>
    chosen?.fields[i]?.location === 'not_located' &&
    (f.location === 'page_only' || f.location === 'sku_block')
      ? [f.field]
      : [],
  );
  return {
    status: documents.some((d) => 'error' in d) ? 'incomplete' : 'compared',
    alternateOnly: [...new Set(alternateOnly)],
    documents: documents.map((d) => ({
      role: d.role,
      status: d.status,
      ...('error' in d
        ? { error: d.error }
        : { bodyHash: d.bodyHash, structureHash: d.structureHash }),
      fields: d.fields.map((f) => [f.field, f.location]),
    })),
  };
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
