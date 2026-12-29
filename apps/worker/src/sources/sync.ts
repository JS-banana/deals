import { readFile } from 'node:fs/promises';
import { eventSchema } from '@deals/core';
import {
  and,
  eq,
  isNull,
  type RawSignal,
  rawSignals,
  type SignalTrace,
  signalResults,
  sql,
  syncState,
  withAdvisoryLock,
} from '@deals/db';
import { z } from 'zod';
import { extractCandidate } from '../extract.ts';
import { LlmQuotaError } from '../llm.ts';
import type { Ctx, Job } from '../runtime.ts';
import { secondLooks, triage } from '../triage.ts';
import {
  type Catalog,
  cleanMerchantUrl,
  entryKey,
  findKnown,
  hostOf,
  isSharedHost,
  loadCatalog,
  UPSTREAM_REPO,
} from '../upstream.ts';
import { bump, errorMessage, sha256 } from '../util.ts';
import { hackerNews, reddit, redditConfigured, searchWeb, webSearch } from './community.ts';
import { githubIssues, githubReadme } from './github-readme.ts';
import { rss } from './rss.ts';
import { httpsLink, type SourceAdapter, type SourceConfig, sourceSwitch } from './types.ts';

const adapters: Partial<Record<RawSignal['sourceType'], SourceAdapter>> = {
  github: githubReadme,
  github_issue: githubIssues,
  rss,
  reddit,
  hn: hackerNews,
  x: rss,
  search: webSearch,
};
const sourceConfig = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    type: z.enum(['github', 'github_issue', 'rss', 'reddit', 'hn', 'x', 'search', 'user_tip']),
    target: z.string(),
    enabled: z.boolean(),
    quota: z.number().int().positive().max(1000),
    curated: z.boolean().optional(),
    event: eventSchema.shape.slug.optional(),
  })
  .refine(
    (s) =>
      !s.curated || (s.id === 'github-bfcm' && s.type === 'github' && s.target === UPSTREAM_REPO),
    'unexpected curated source',
  );
const legacyCursor = z.object({
  sha: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
  processed: z.array(z.string()).optional(),
});
const OFFICIAL_RSS_HOSTS: Record<string, string> = {
  jetbrains: 'jetbrains.com',
  cloudflare: 'cloudflare.com',
  openai: 'openai.com',
};
const fast = new Set(['github_issue', 'reddit', 'hn', 'x', 'user_tip']);
function enabled(source: SourceConfig) {
  const setting = process.env[sourceSwitch(source.id)];
  if (!(setting === undefined || setting === '' ? source.enabled : setting === 'true'))
    return false;
  if (source.type === 'reddit') return redditConfigured();
  if (source.type === 'x') return !!process.env.RSSHUB_BASE_URL;
  if (source.type === 'search')
    return (
      !!process.env.SEARCH_API_KEY &&
      (!process.env.SEARCH_API_PROVIDER || process.env.SEARCH_API_PROVIDER === 'brave')
    );
  return true;
}

async function examine(
  ctx: Ctx,
  signal: RawSignal,
  decision: Awaited<ReturnType<typeof triage>>[number],
  catalog: Catalog,
  source: SourceConfig,
  signalId: number | null,
  trace: SignalTrace,
) {
  const agent = source.id === 'agent-collected';
  if (!decision.isDeal) {
    ctx.log(`${source.id} #${signalId ?? 'preview'}: noise (${decision.reason ?? 'other'})`);
    trace.details.triageReason ??= decision.reason ?? 'other';
    return `noise:${decision.reason ?? 'other'}`;
  }
  let url = decision.merchantUrl;
  if (!url && process.env.SEARCH_API_KEY && ['reddit', 'x', 'user_tip'].includes(source.type)) {
    // Ask the classifier to choose among returned links; the search result itself is never evidence.
    const urls = (
      await searchWeb(ctx, `${decision.productName} official ${decision.offerType} promotion`)
    ).map((h) => h.url);
    if (urls.length)
      url = (await triage(ctx, [{ ...signal, candidateUrls: urls }]))[0]?.merchantUrl ?? null;
  }
  if (!url || !httpsLink(cleanMerchantUrl(url))) return 'no-merchant-url';
  if (agent && signal.campaignUrl && signal.candidateUrls.includes(url)) {
    url = signal.candidateUrls.find((link) => link !== signal.campaignUrl) ?? url;
  }
  const host = hostOf(url);
  if (
    !host ||
    /(^|\.)(reddit\.com|redd\.it|news\.ycombinator\.com|x\.com|twitter\.com|t\.co)$/.test(host)
  )
    return 'no-merchant-url';
  const entry = {
    key: signal.signalKey,
    section: signal.sourceName,
    line: 0,
    name: decision.productName,
    url,
    description: signal.title,
    offer: signal.rawText,
    raw: source.curated ? signal.rawText : [signal.title, signal.rawText].join('\n'),
  };
  const known = findKnown(catalog, entry, false);
  const trustedHosts = [...(known?.hosts ?? [])];
  if (source.type === 'github' && source.curated && !isSharedHost(host)) trustedHosts.push(host);
  const officialHost = OFFICIAL_RSS_HOSTS[source.id];
  if (source.type === 'rss' && typeof officialHost === 'string') trustedHosts.push(officialHost);
  const selectedIndex = signal.candidateUrls.indexOf(url);
  trace.details.selectedIndex = selectedIndex;
  const autonomous = agent && ctx.config.agentAutonomousReview === true;
  // Never silently reduce an ambiguous submission to a single trusted listing.
  if (autonomous && (selectedIndex < 0 || signal.candidateUrls.length > 2))
    return 'agent-evidence-incomplete';
  const alternate =
    agent && selectedIndex >= 0 && signal.candidateUrls.length === 2
      ? signal.candidateUrls[1 - selectedIndex]
      : undefined;
  trace.stage = 'fetch';
  const result = await extractCandidate(ctx, {
    entry,
    trace,
    autonomous,
    identity: agent ? signal.identity : undefined,
    related: alternate
      ? { url: alternate, role: signal.campaignUrl ? 'campaign' : 'alternate' }
      : undefined,
    routePreview: ctx.dryRun && alternate ? { signalId, selectedIndex } : undefined,
    sourceUrl: signal.sourceUrl,
    catalog,
    trustedHosts,
    curated: source.type === 'github' && source.curated === true,
    event: source.event,
  });
  if (result.status === 'skip' && result.reason.startsWith('not-html:')) return 'not-html';
  if (result.status === 'retry')
    return result.reason.startsWith('http-') ? result.reason : 'fetch-failed';
  if (result.status === 'skip') {
    const detail = result.reason === 'llm-skip' ? ` (${result.detail})` : '';
    ctx.log(`${source.id} #${signalId ?? 'preview'}: ${result.reason}${detail}`);
  }
  if (result.status === 'skip' && result.reason === 'llm-skip')
    return `llm-skip:${result.detail ?? 'other'}`;
  return result.status === 'proposal' ? (result.filed ? 'proposals' : 'duplicates') : result.reason;
}

export async function syncSource(ctx: Ctx, source: SourceConfig, catalog: Catalog) {
  const key = `source:${source.id}`;
  const limit = ctx.limit ?? source.quota;
  const [state] = await ctx.db.select().from(syncState).where(eq(syncState.key, key));
  const cursor = typeof state?.value === 'string' ? state.value : null;
  let legacy: z.infer<typeof legacyCursor> | undefined;
  if (source.id === 'github-bfcm' && cursor === null) {
    const [row] = await ctx.db
      .select()
      .from(syncState)
      .where(eq(syncState.key, 'upstream:awesome-bfcm'));
    const parsed = legacyCursor.safeParse(row?.value);
    if (parsed.success) legacy = parsed.data;
  }
  const effectiveCursor = cursor ?? legacy?.sha ?? null;
  const legacyProcessed = new Set(legacy?.processed ?? []);
  const isLegacyProcessed = (signal: RawSignal) =>
    legacyProcessed.size > 0 &&
    legacyProcessed.has(entryKey(signal.title, signal.candidateUrls[0] ?? ''));
  const adapter = adapters[source.type];
  let fresh: RawSignal[] = [];
  if (adapter) {
    // A feed outage must not prevent processing the backlog already captured for this source.
    try {
      const batch = await adapter(ctx, source, effectiveCursor);
      fresh = batch.signals;
      if (!ctx.dryRun && (fresh.length || batch.cursor !== cursor)) {
        await ctx.db.transaction(async (tx) => {
          for (let start = 0; start < fresh.length; start += 100) {
            const values = fresh.slice(start, start + 100).map((signal) => ({
              sourceId: source.id,
              signalKey: signal.signalKey,
              fingerprint: fingerprint(signal),
              signal,
              processedAt: isLegacyProcessed(signal) ? new Date() : null,
            }));
            await tx.insert(rawSignals).values(values).onConflictDoNothing();
          }
          await tx
            .insert(syncState)
            .values({ key, value: batch.cursor })
            .onConflictDoUpdate({
              target: syncState.key,
              set: { value: batch.cursor, updatedAt: new Date() },
            });
        });
      }
    } catch (error) {
      ctx.signal.throwIfAborted();
      bump(ctx.stats, 'errors');
      ctx.log(`${source.id}: ${errorMessage(error)}`);
    }
  }
  const queue = await ctx.db
    .select()
    .from(rawSignals)
    .where(
      and(eq(rawSignals.sourceId, source.id), isNull(rawSignals.processedAt), sql`attempts < 3`),
    )
    .orderBy(rawSignals.attempts, rawSignals.id)
    .limit(limit);
  const pending: Array<{ id: number | null; signal: RawSignal; attempts: number }> = [...queue];
  if (ctx.dryRun && fresh.length && pending.length < limit) {
    const stored = await ctx.db
      .select({ key: rawSignals.signalKey, hash: rawSignals.fingerprint })
      .from(rawSignals)
      .where(eq(rawSignals.sourceId, source.id));
    const seen = new Set(stored.map((s) => `${s.key}:${s.hash}`));
    for (const signal of fresh) {
      if (isLegacyProcessed(signal)) continue;
      const k = `${signal.signalKey}:${fingerprint(signal)}`;
      if (!seen.has(k)) {
        pending.push({ id: null, signal, attempts: 0 });
        seen.add(k);
      }
      if (pending.length >= limit) break;
    }
  }
  ctx.stats[`queued:${source.id}`] = pending.length;
  for (let i = 0; i < pending.length; i += 18) {
    ctx.signal.throwIfAborted();
    const rows = pending.slice(i, i + 18);
    // Provider-wide failures retry the batch next run; per-signal failures have a bounded retry count.
    const batch = rows.map((r) => r.signal);
    const decisions =
      source.curated === true && source.type === 'github'
        ? rows.map(({ signal }, index) => ({
            id: index,
            isDeal: true,
            reason: null,
            productName: signal.title,
            offerType: 'discount' as const,
            merchantUrl: signal.candidateUrls[0] ?? null,
          }))
        : await triage(ctx, batch)
            .catch(async (error) => {
              ctx.signal.throwIfAborted();
              if (!ctx.triageLlm || error instanceof LlmQuotaError) throw error;
              bump(ctx.stats, 'triageFallback');
              return triage({ ...ctx, triageLlm: undefined }, batch);
            })
            .catch(async (error) => {
              ctx.signal.throwIfAborted();
              // Provider outages must not spend the individual signal retry budget.
              if (!ctx.dryRun) {
                const failed = rows.flatMap((row) =>
                  row.id === null
                    ? []
                    : [
                        {
                          signalId: row.id,
                          stage: 'triage' as const,
                          outcome: 'retry' as const,
                          reason:
                            error instanceof LlmQuotaError
                              ? 'llm-quota-exhausted'
                              : 'triage-unavailable',
                        },
                      ],
                );
                if (failed.length) await ctx.db.insert(signalResults).values(failed);
              }
              throw error;
            });
    const reviews =
      source.id === 'agent-collected' || source.type === 'github_issue'
        ? await secondLooks(ctx, batch, decisions)
        : undefined;
    for (const [index, row] of rows.entries()) {
      ctx.signal.throwIfAborted();
      const trace: SignalTrace = {
        signalId: row.id,
        stage: 'triage',
        snapshotId: null,
        relatedSnapshotId: null,
        proposalId: null,
        details: {},
      };
      let reason: string;
      let outcome: (typeof signalResults.$inferSelect)['outcome'];
      try {
        const decision = decisions[index];
        if (!decision) throw new Error('missing triage result');
        const review = reviews?.get(index);
        if (review) {
          trace.details.triageReason = decision.isDeal
            ? 'no-merchant-url'
            : (decision.reason ?? 'other');
          if (review instanceof Error) throw review;
          bump(ctx.stats, 'secondLook');
          if (review.isDeal && review.merchantUrl) {
            trace.details.recovered = true;
            bump(ctx.stats, 'recovered');
          }
        }
        reason = await examine(ctx, row.signal, review ?? decision, catalog, source, row.id, trace);
        bump(ctx.stats, reason.split(':')[0] ?? reason);
        if (reason === 'proposals') outcome = 'proposal';
        else if (['duplicates', 'existing-offer', 'existing-proposal'].includes(reason))
          outcome = 'duplicate';
        else if (
          [
            'fetch-failed',
            'http-429',
            'http-408',
            'empty-text',
            'llm-skip:unavailable',
            'agent-audit-unavailable',
          ].includes(reason) ||
          /^http-5/.test(reason)
        )
          outcome = 'retry';
        else if (
          [
            'ended',
            'bad-url',
            'llm-skip:unsafe',
            'llm-skip:ended',
            'llm-skip:out-of-scope',
            'llm-skip:no-offer',
          ].includes(reason) ||
          (reason.startsWith('noise:') && reason !== 'noise:other')
        )
          outcome = 'excluded';
        else outcome = 'needs_evidence';
        if (reason.startsWith('noise:')) reason = reason.slice(6);
      } catch (error) {
        ctx.signal.throwIfAborted();
        trace.proposalId = null;
        if (!(error instanceof LlmQuotaError)) {
          bump(ctx.stats, 'errors');
          ctx.log(`${source.id} #${row.id ?? 'preview'}: ${errorMessage(error)}`);
        }
        // A provider outage in either triage pass must not consume a merchant retry.
        if (error instanceof LlmQuotaError || reviews?.get(index) instanceof Error) {
          if (row.id !== null && !ctx.dryRun)
            await ctx.db.insert(signalResults).values({
              ...trace,
              signalId: row.id,
              outcome: 'retry',
              reason: error instanceof LlmQuotaError ? 'llm-quota-exhausted' : 'triage-unavailable',
            });
          if (error instanceof LlmQuotaError) throw error;
          continue;
        }
        reason = 'processing-error';
        outcome = 'retry';
      }
      if (outcome === 'retry' && row.attempts >= 2) outcome = 'failed';
      if (outcome === 'failed') bump(ctx.stats, 'exhausted');
      bump(ctx.stats, `outcome:${outcome}`);
      // A filed proposal (including an insert race) already wrote its receipt atomically.
      if (row.id !== null && !ctx.dryRun && !(trace.proposalId && trace.stage === 'review')) {
        const signalId = row.id;
        await ctx.db.transaction(async (tx) => {
          const retry = outcome === 'retry' || outcome === 'failed';
          const [changed] = await tx
            .update(rawSignals)
            .set(retry ? { attempts: sql`attempts+1` } : { processedAt: new Date() })
            .where(
              and(
                eq(rawSignals.id, signalId),
                isNull(rawSignals.processedAt),
                eq(rawSignals.attempts, row.attempts),
              ),
            )
            .returning({ id: rawSignals.id });
          if (changed)
            await tx.insert(signalResults).values({ ...trace, signalId, reason, outcome });
        });
      }
    }
  }
}
export function fingerprint(s: RawSignal) {
  const basis = [s.title, s.rawText, ...(s.campaignUrl ? [s.campaignUrl] : []), s.candidateUrls];
  return sha256(JSON.stringify(s.identity?.length ? [...basis, s.identity] : basis));
}
export function syncSources(tier: 'fast' | 'slow' | 'upstream'): Job {
  return async (ctx) => {
    const entries = z
      .array(z.unknown())
      .parse(JSON.parse(await readFile(new URL('./registry.json', import.meta.url), 'utf8')));
    const sources: SourceConfig[] = [];
    for (const entry of entries) {
      const result = sourceConfig.safeParse(entry);
      if (!result.success || sources.some((s) => s.id === result.data.id)) {
        bump(ctx.stats, 'errors');
        ctx.log('invalid or duplicate registry entry');
        continue;
      }
      sources.push(result.data);
    }
    const catalog = await loadCatalog(ctx, sources.find((s) => s.id === 'github-bfcm')?.event);
    for (const source of sources.filter((s) =>
      tier === 'upstream' ? s.id === 'github-bfcm' : fast.has(s.type) === (tier === 'fast'),
    )) {
      if (!enabled(source)) continue;
      ctx.signal.throwIfAborted();
      try {
        // Serialise cron and one-off invocations for a source without locking other sources.
        await withAdvisoryLock(ctx.db, `source:${source.id}`, () =>
          syncSource(ctx, source, catalog),
        );
      } catch (error) {
        ctx.signal.throwIfAborted();
        bump(ctx.stats, 'errors');
        ctx.log(`${source.id}: ${errorMessage(error)}`);
      }
    }
  };
}
