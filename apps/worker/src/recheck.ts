import {
  currentEvent,
  type DealView,
  dealSchema,
  dealState,
  endInstant,
  eventPhase,
  productSchema,
} from '@deals/core';
import {
  and,
  dealVotes,
  desc,
  eq,
  type FieldChange,
  fileProposal,
  listDeals,
  listEvents,
  pageSnapshots,
  priceObservations,
  proposals,
  signalResults,
  sql,
} from '@deals/db';
import { z } from 'zod';
import { extractCandidate, seasonalOffer } from './extract.ts';
import { zodParse } from './llm.ts';
import { RECHECK_SYSTEM, recheckUser } from './prompts.ts';
import { reviewProposal } from './review-proposal.ts';
import { type Ctx, type Job, saveSnapshot, today } from './runtime.ts';
import { translatePayload } from './translate.ts';
import { type Catalog, entryKey, hostOf, isSharedHost, loadCatalog } from './upstream.ts';
import { bump, errorMessage, mapPool, sha256 } from './util.ts';
import {
  codeAppears,
  mergeVolatile,
  numberAppears,
  statesOfferEnded,
  VOLATILE_FIELDS,
  verifyEvidence,
} from './verify.ts';

const LLM_TEXT_CHARS = 40_000;
/** Bot walls answer these; they say nothing about the page being gone. */
const SOFT_STATUSES = new Set([403, 429]);

/** The model writes Chinese only; an unchanged zh keeps its published English because `mergeVolatile` only replaces a field whose zh differs. */
const both = z
  .string()
  .trim()
  .min(1)
  .transform((zh) => ({ zh, en: '' }));
const isoDay = z.iso.date();
const instant = z.iso.datetime({ offset: true });
const zone = z.string().refine((value) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, 'unknown IANA time zone');
const optional = <T extends z.ZodType>(schema: T) => schema.nullish().transform((v) => v ?? null);

const recheckSchema = z.object({
  offerStillValid: z.boolean().catch(true),
  deal: z
    .object({
      priceAmount: optional(z.number()),
      originalAmount: optional(z.number()),
      currency: optional(z.string()),
      discountPercent: optional(z.number()),
      discountAmount: optional(z.number()),
      code: optional(z.string()),
      noCode: optional(z.boolean()),
      startsOn: optional(isoDay),
      endsOn: optional(isoDay),
      startsAt: optional(instant),
      endsAt: optional(instant),
      dateZone: optional(zone),
      benefitSummary: optional(both),
      howToClaim: optional(both),
      estimatedValue: optional(z.number()),
      terms: optional(both),
      renewal: optional(both),
      eligibility: optional(both),
    })
    .nullish()
    .transform((v) => v ?? {}),
  evidence: z
    .array(z.object({ field: z.string(), quote: z.string() }))
    .nullish()
    .transform((v) => v ?? []),
  confidence: z.number().min(0).max(1).catch(0.5),
});

/** Amount fields are only updated when a published value exists to compare against. */
const NO_NEW_AMOUNTS = new Set([
  'priceAmount',
  'originalAmount',
  'currency',
  'discountPercent',
  'discountAmount',
]);

const isDown = (status: number | null, error: string | null) =>
  error !== null &&
  (error === 'timeout' ||
    error.startsWith('network') ||
    (status !== null && status >= 400 && !SOFT_STATUSES.has(status)));

/** Numbers and codes must be written on the page; anything else is only a claim by the model. */
function appearsOnPage(field: string, value: unknown, text: string): boolean {
  if (typeof value === 'number') return numberAppears(value, text);
  if (field === 'code' && typeof value === 'string') return codeAppears(value, text);
  return true;
}

export async function checkDeal(
  ctx: Ctx,
  view: DealView,
  priority: boolean,
  seasons: Awaited<ReturnType<typeof listEvents>>,
): Promise<void> {
  const { db, stats } = ctx;
  const day = today();
  const url = view.merchantUrl;
  const before = dealSchema.parse(view);

  const snapshots = () => db.select().from(pageSnapshots).orderBy(desc(pageSnapshots.id)).limit(1);
  const [[prevAny], [lastObservation]] = await Promise.all([
    snapshots().where(eq(pageSnapshots.url, url)),
    db
      .select()
      .from(priceObservations)
      .where(eq(priceObservations.dealId, view.id))
      .orderBy(desc(priceObservations.id))
      .limit(1),
  ]);

  const previousHash = lastObservation?.snapshotId
    ? (
        await db
          .select({ hash: pageSnapshots.contentHash, url: pageSnapshots.url })
          .from(pageSnapshots)
          .where(eq(pageSnapshots.id, lastObservation.snapshotId))
      )[0]
    : null;
  const page = await ctx.fetcher.page(url);
  const observedEndedAt = new Date().toISOString();
  const changed =
    page.hash !== null &&
    (priority || previousHash?.url !== url || page.hash !== previousHash?.hash);

  const snapshotId = await saveSnapshot(ctx, url, page, changed);
  bump(stats, 'checked');

  const observe = async (priceAmount: number | null, codePresent: boolean | null) => {
    bump(stats, 'observations');
    if (ctx.dryRun) return;
    await db.insert(priceObservations).values({
      dealId: view.id,
      priceAmount,
      currency: before.currency,
      codePresent,
      snapshotId,
    });
  };

  const flag = async (
    reason: string,
    detail: string,
    evidence: Array<{ field: string; quote: string; url: string }> = [],
  ) => {
    const message = `${reason}：${detail}`;
    const [open] = await db
      .select({ id: proposals.id })
      .from(proposals)
      .where(
        and(
          eq(proposals.dealId, view.id),
          eq(proposals.kind, 'flag'),
          eq(proposals.status, 'pending'),
          eq(proposals.sourceRef, url),
          eq(proposals.reason, message),
          // Daily counters or changing review totals do not create a new incident.
          reason === 'offer-ended' ? undefined : eq(proposals.evidence, evidence),
        ),
      )
      .limit(1);
    if (open) {
      bump(stats, 'duplicateFlags');
      return;
    }
    bump(stats, 'flags');
    ctx.log(`${view.product.name}: flag ${reason} (${detail})`);
    if (ctx.dryRun) return;
    await fileProposal(db, {
      kind: 'flag',
      snapshotId,
      dealId: view.id,
      payload: null,
      changes: [],
      evidence,
      reason: message,
      confidence: null,
      dedupeKey: `flag:${view.id}:${reason}:${day}`,
      sourceRef: url,
    });
  };

  if (page.error === 'empty-text') {
    bump(stats, 'emptyText');
    return observe(before.priceAmount, null);
  }
  if (page.error) {
    // Failing twice in a row (this fetch and the previous snapshot) is a signal; once is noise.
    if (
      isDown(page.status, page.error) &&
      isDown(prevAny?.httpStatus ?? null, prevAny?.error ?? null)
    ) {
      await flag('page-unavailable', `${page.error}，上次检查也失败（${prevAny?.error}）`);
    }
    return observe(null, null);
  }

  const codePresent = before.code ? codeAppears(before.code, page.text) : null;
  if (before.code && codePresent === false && (lastObservation?.codePresent === true || priority)) {
    await flag('code-missing', `页面不再出现优惠码 ${before.code}`);
  }
  if (!changed) {
    bump(stats, 'unchanged');
    return observe(before.priceAmount, codePresent);
  }

  bump(stats, 'changed');
  // The model only sees (and writes) the Chinese of the editorial fields.
  const current = Object.fromEntries(
    VOLATILE_FIELDS.map((f) => {
      const value = before[f];
      return [f, value !== null && typeof value === 'object' ? value.zh : value];
    }),
  );
  const result = await ctx.extractLlm.json({
    system: RECHECK_SYSTEM,
    reasoningEffort: 'medium',
    user: recheckUser(
      day,
      {
        ...current,
        plan: before.plan.zh,
        offerType: before.offerType,
        offerKey: before.offerKey,
        billing: before.billing,
        oneTime: before.oneTime,
        existingUsers: before.existingUsers,
      },
      {
        url: page.url,
        title: page.title,
        text: page.text.slice(0, LLM_TEXT_CHARS),
      },
    ),
    parse: zodParse(recheckSchema),
  });
  const delta = mergeVolatile(before, result.deal);
  if (result.offerStillValid && !delta.changes.length) {
    bump(stats, 'noOfferChange');
    return observe(before.priceAmount, codePresent);
  }
  const { kept, dropped } = verifyEvidence(result.evidence, [{ url: page.url, text: page.text }]);

  const notes: string[] = [];
  if (
    ![hostOf(view.merchantUrl), view.product.website && hostOf(view.product.website)].includes(
      hostOf(page.url),
    )
  )
    notes.push('复查跳转至未经确认的商家域名');
  const proposedUpdate = async (
    deal: typeof before,
    changes: FieldChange[],
    reason: string,
    dedupeKey: string,
  ) => {
    const candidate = dealSchema.parse({ ...deal, checkedOn: day });
    const product = productSchema.parse(view.product);
    const finished = await translatePayload(
      ctx,
      product,
      candidate,
      changes.map((c) => c.field),
    );
    const reviewedChanges = changes.map((change) => ({
      ...change,
      after: finished.deal[change.field as keyof typeof before],
    }));
    if (day !== before.checkedOn)
      reviewedChanges.push({ field: 'checkedOn', before: before.checkedOn, after: day });
    const filed = await reviewProposal(
      ctx,
      {
        kind: 'update',
        dealId: view.id,
        snapshotId,
        payload: { product: finished.product, event: view.event.slug, deal: finished.deal },
        changes: reviewedChanges,
        evidence: kept,
        reason,
        confidence: Math.round(Math.max(0.05, result.confidence - 0.1 * dropped) * 100) / 100,
        auditInputs: { merchantUrl: page.url, upstreamText: '', dropped, notes },
        dedupeKey,
        sourceRef: page.url,
      },
      page.text,
      dedupeKey.startsWith('update:') ? 'recheck-update' : undefined,
    );
    bump(stats, filed ? 'proposals' : 'duplicates');
  };

  if (!result.offerStillValid) {
    const proof = kept.find(
      (e) => statesOfferEnded(e.quote) && ['observedEndedAt', 'offerStillValid'].includes(e.field),
    );
    if (proof) {
      proof.field = 'observedEndedAt';
      await proposedUpdate(
        { ...before, observedEndedAt },
        [{ field: 'observedEndedAt', before: before.observedEndedAt, after: observedEndedAt }],
        `商家页明确活动已结束：${proof.quote}`,
        `ended:${view.id}:${page.hash}`,
      );
    } else if (kept.length) {
      await flag('offer-ended', '结束状态需人工核实', kept);
    } else ctx.log(`${view.product.name}: offer-ended claim without a supporting quote ignored`);
    return observe(before.priceAmount, codePresent);
  }

  // Changed values the page does not literally contain are dropped, then the rest is re-merged.
  const accepted = Object.fromEntries(
    delta.changes
      .filter((change) => {
        if (change.before === null && NO_NEW_AMOUNTS.has(change.field)) {
          // Change detection, not first extraction: the model has misread "from $X" prices.
          ctx.log(
            `${view.product.name}: ignored new ${change.field} ${JSON.stringify(change.after)}`,
          );
          notes.push(`未采纳新增报价：${change.field}`);
          return false;
        }
        if (appearsOnPage(change.field, change.after, page.text)) return true;
        notes.push(`商家页未核实：${change.field}`);
        ctx.log(
          `${view.product.name}: ignored ${change.field} -> ${JSON.stringify(change.after)} (not on the page)`,
        );
        return false;
      })
      .map((change) => [change.field, change.after]),
  );
  // Pages localize currency by visitor region; a currency switch with the same amounts is not a deal change.
  if (!['priceAmount', 'originalAmount', 'discountAmount'].some((field) => field in accepted)) {
    if (accepted.currency !== undefined) notes.push('忽略未伴随价格变化的币种变更');
    delete accepted.currency;
  }
  const proposed = mergeVolatile(before, accepted);
  const observedPrice = proposed.deal.priceAmount ?? before.priceAmount;
  if (!proposed.changes.length) return observe(observedPrice, codePresent);
  if (!kept.length) {
    ctx.log(`${view.product.name}: changes without verbatim evidence ignored`);
    bump(stats, 'unverifiedChanges');
    return observe(before.priceAmount, codePresent);
  }

  // A missing old coupon is a signal, not evidence of expiry. Don't attach a new campaign's
  // price or instructions to the old coupon, even if the extractor omitted the new code.
  const now = new Date();
  if (
    before.code &&
    (codePresent === false || accepted.code) &&
    seasons.some((e) => e.id === view.event.id && eventPhase(e, now) === 'ended')
  ) {
    const season = currentEvent(seasons, now);
    if (
      codePresent === false &&
      typeof accepted.discountPercent === 'number' &&
      season?.kind === 'seasonal' &&
      eventPhase(season, now) === 'live'
    ) {
      const fresh = await seasonalOffer(ctx, view, season.slug, page, accepted.discountPercent);
      if (fresh && (!accepted.code || accepted.code === fresh.payload.deal.code)) {
        await fileCampaignSwitch(ctx, view.id, fresh, page.text, snapshotId);
        return observe(before.priceAmount, codePresent);
      }
    }
    if (codePresent === false) await flag('code-missing', `页面不再出现优惠码 ${before.code}`);
    else await flag('campaign-change', '旧专题优惠码或适用活动发生变化，需单独核实', kept);
    return observe(before.priceAmount, codePresent);
  }

  const valid = dealSchema.safeParse({ ...proposed.deal, checkedOn: day });
  if (!valid.success) {
    ctx.log(
      `${view.product.name}: proposed update invalid: ${z.prettifyError(valid.error).slice(0, 200)}`,
    );
    bump(stats, 'unverifiedChanges');
    return observe(before.priceAmount, codePresent);
  }

  const fields = proposed.changes.map((c) => c.field).join('、');
  await proposedUpdate(
    valid.data,
    proposed.changes,
    `商家页变化：${fields}`,
    `update:${view.id}:${sha256(JSON.stringify(proposed.changes)).slice(0, 12)}`,
  );
  return observe(observedPrice, codePresent);
}

async function fileCampaignSwitch(
  ctx: Ctx,
  oldId: number,
  fresh: NonNullable<Awaited<ReturnType<typeof seasonalOffer>>>,
  pageText: string,
  snapshotId: number | null,
) {
  const { db, stats } = ctx;
  const { product, event, deal } = fresh.payload;
  const dedupeKey = `create:${event}:${product.slug}:${deal.offerKey}`;
  // Manual drafts may use a different dedupe key. Don't collapse sibling plans sharing a coupon.
  const pending = await db
    .select({ payload: proposals.payload })
    .from(proposals)
    .where(
      and(
        eq(proposals.kind, 'create'),
        eq(proposals.status, 'pending'),
        sql`${proposals.payload}->>'event' = ${event} and ${proposals.payload}->'product'->>'slug' = ${product.slug}`,
      ),
    );
  const published = await listDeals(db, { productSlug: product.slug, eventSlug: event });
  const sameOffer = (d: typeof deal) =>
    d.offerKey === deal.offerKey ||
    (d.code === deal.code &&
      d.billing === deal.billing &&
      d.offerType === deal.offerType &&
      d.plan.zh === deal.plan.zh);
  if (pending.some((p) => p.payload && sameOffer(p.payload.deal)) || published.some(sameOffer)) {
    bump(stats, 'duplicates');
  } else {
    const filed = await reviewProposal(
      ctx,
      {
        ...fresh,
        kind: 'create',
        snapshotId,
        dedupeKey,
        sourceRef: fresh.auditInputs.merchantUrl,
        reason: `跨专题优惠码切换（原报价 #${oldId}）`,
      },
      pageText,
    );
    bump(stats, filed ? 'proposals' : 'duplicates');
  }
}

const COMMUNITY_WATCH_HOSTS = new Set([
  'reddit.com',
  'news.ycombinator.com',
  'v2ex.com',
  'linux.do',
  'slickdeals.net',
  'ozbargain.com.au',
  'dealabs.com',
]);

const isOfficialWatchHost = (host: string | null): host is string =>
  host !== null &&
  !isSharedHost(host) &&
  ![...COMMUNITY_WATCH_HOSTS].some((h) => host === h || host.endsWith(`.${h}`));

async function watchRenewal(ctx: Ctx, deal: DealView, catalog: Catalog) {
  const candidates = [
    ...(isOfficialWatchHost(hostOf(deal.sourceUrl ?? '')) && deal.sourceUrl
      ? [deal.sourceUrl]
      : []),
    deal.merchantUrl,
    ...(isOfficialWatchHost(hostOf(deal.product.website ?? '')) && deal.product.website
      ? [deal.product.website]
      : []),
  ];
  const watchUrls = [...new Set(candidates)];
  const trustedHosts = [
    ...new Set(watchUrls.map((url) => hostOf(url)).filter(isOfficialWatchHost)),
  ];
  bump(ctx.stats, 'renewalChecked');
  let retryReason: string | null = null;
  for (const watchUrl of watchUrls) {
    const entry = {
      key: entryKey(deal.product.name, watchUrl),
      name: deal.product.name,
      url: watchUrl,
      section: deal.event.slug,
      line: 0,
      description: deal.product.summary.zh,
      offer: JSON.stringify({
        plan: deal.plan.zh,
        offerType: deal.offerType,
        billing: deal.billing,
        priceAmount: deal.priceAmount,
        currency: deal.currency,
        discountPercent: deal.discountPercent,
        code: deal.code,
        endsOn: deal.endsOn,
        endsAt: deal.endsAt,
        observedEndedAt: deal.observedEndedAt,
      }),
      raw: '',
    };
    const result = await extractCandidate(ctx, {
      entry,
      sourceUrl: watchUrl,
      catalog,
      trustedHosts,
      renewal: deal,
    });
    if (result.status === 'proposal') {
      if (result.filed) bump(ctx.stats, 'renewalProposals');
      return;
    }
    if (result.status === 'retry') retryReason = result.reason;
  }
  if (retryReason) throw new Error(retryReason);
}

export const recheck: Job = async (ctx) => {
  const now = new Date();
  const [published, events] = await Promise.all([
    listDeals(ctx.db, { statuses: ['published'] }),
    listEvents(ctx.db),
  ]);
  const active = published.filter((d) => dealState(d, now) !== 'ended');
  // Longest-unchecked first so a capped run rotates through the catalog.
  const last = await ctx.db
    .select({
      dealId: priceObservations.dealId,
      at: sql`max(${priceObservations.observedAt})`.mapWith(priceObservations.observedAt),
    })
    .from(priceObservations)
    .groupBy(priceObservations.dealId);
  const lastAt = new Map(last.map((r) => [r.dealId, r.at.getTime()]));
  const reports = await ctx.db
    .select({
      id: dealVotes.dealId,
      at: sql`max(${dealVotes.createdAt})`.mapWith(dealVotes.createdAt),
    })
    .from(dealVotes)
    .where(sql`not ${dealVotes.valid} and ${dealVotes.createdAt} > now() - interval '30 days'`)
    .groupBy(dealVotes.dealId);
  const priority = new Set(
    reports.filter((r) => r.at.getTime() > (lastAt.get(r.id) ?? 0)).map((r) => r.id),
  );
  // A new lead about a known offer can request a fresh check, never change published facts.
  const leads = await ctx.db
    .select({ details: signalResults.details, at: signalResults.createdAt })
    .from(signalResults)
    .where(
      sql`${signalResults.reason}='existing-offer-change' and ${signalResults.createdAt} > now() - interval '7 days'`,
    );
  for (const { details, at } of leads) {
    if (details.dealId && at.getTime() > (lastAt.get(details.dealId) ?? 0))
      priority.add(details.dealId);
  }
  active.sort(
    (a, b) =>
      Number(priority.has(b.id)) - Number(priority.has(a.id)) ||
      (lastAt.get(a.id) ?? 0) - (lastAt.get(b.id) ?? 0) ||
      a.id - b.id,
  );
  const batch = ctx.limit ? active.slice(0, ctx.limit) : active;
  ctx.log(`${batch.length} of ${active.length} active deals to check`);
  await mapPool(
    batch,
    3,
    ctx.signal,
    (deal) => checkDeal(ctx, deal, priority.has(deal.id), events),
    (deal, error) => {
      bump(ctx.stats, 'errors');
      ctx.log(`${deal.product.name}: ${errorMessage(error)}`);
    },
  );

  const remaining = ctx.limit === undefined ? undefined : ctx.limit - batch.length;
  if (remaining === 0) return;
  const seasonal = new Set(
    events.filter((e) => e.kind === 'seasonal' && eventPhase(e, now) !== 'ended').map((e) => e.id),
  );
  const groups = new Map<string, DealView[]>();
  for (const deal of published) {
    if (!seasonal.has(deal.event.id)) continue;
    const key = `${deal.product.id}:${deal.event.id}`;
    const group = groups.get(key);
    if (group) group.push(deal);
    else groups.set(key, [deal]);
  }
  const endedAt = (deal: DealView) =>
    deal.observedEndedAt ? Date.parse(deal.observedEndedAt) : endInstant(deal);
  const renewals = [...groups.values()]
    .filter(
      (group) =>
        group.some((deal) => deal.rank <= 50) &&
        group.every((deal) => dealState(deal, now) === 'ended'),
    )
    .flatMap((group) => group.sort((a, b) => endedAt(b) - endedAt(a) || b.id - a.id).slice(0, 1))
    .slice(0, remaining);
  if (!renewals.length) return;
  const catalog = await loadCatalog(ctx);
  ctx.log(`${renewals.length} featured seasonal products to watch for renewals`);
  await mapPool(
    renewals,
    3,
    ctx.signal,
    (deal) => watchRenewal(ctx, deal, catalog),
    (deal, error) => {
      bump(ctx.stats, 'errors');
      ctx.log(`${deal.product.name}: renewal watch failed: ${errorMessage(error)}`);
    },
  );
};
