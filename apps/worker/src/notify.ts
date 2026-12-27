import {
  and,
  asc,
  deals,
  desc,
  eq,
  events,
  pipelineRuns,
  products,
  proposals,
  rawSignals,
  signalResults,
  sql,
  syncState,
  webhookSubscriptions,
  withAdvisoryLock,
} from '@deals/db';
import { isOpenAi } from './llm.ts';
import { budgetReport } from './model-budget.ts';
import type { Job } from './runtime.ts';
import { errorMessage } from './util.ts';

export type WebhookKind = 'slack' | 'discord' | 'feishu' | 'wecom' | 'dingtalk';
export function webhookBody(kind: WebhookKind, text: string) {
  switch (kind) {
    case 'discord':
      return { content: text, allowed_mentions: { parse: [] } };
    case 'feishu':
      return { msg_type: 'text', content: { text } };
    case 'wecom':
    case 'dingtalk':
      return { msgtype: 'text', text: { content: text } };
    case 'slack':
      return { text };
  }
}

export async function postWebhook(
  url: string,
  kind: WebhookKind,
  text: string,
  signal: AbortSignal,
) {
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(webhookBody(kind, text.slice(0, 1900))),
  });
  if (!response.ok) throw new Error(`webhook HTTP ${response.status}`);
  if (kind === 'feishu' || kind === 'wecom' || kind === 'dingtalk') {
    const result = (await response.json()) as Record<string, unknown>;
    if ((result.code ?? result.errcode ?? result.StatusCode) !== 0)
      throw new Error('webhook delivery rejected');
  }
}

export const digest: Job = async (ctx) => {
  const since = sql`now() - interval '24 hours'`;
  const [counts] = await ctx.db
    .select({
      created: sql<number>`count(*) filter (where created_at >= ${since} and kind='create')::int`,
      published: sql<number>`count(*) filter (where reviewed_at >= ${since} and kind='create' and status='approved')::int`,
      autoPublished: sql<number>`count(*) filter (where reviewed_at >= ${since} and kind='create' and status='approved' and reviewed_by='ai')::int`,
      reviewed: sql<number>`count(*) filter (where reviewed_at >= ${since} and kind='create' and (shadow_decision ? 'previousDecision') is not true)::int`,
      pending: sql<number>`count(*) filter (where status='pending')::int`,
    })
    .from(proposals);
  Object.assign(ctx.stats, counts);
  const [backlog] = await ctx.db
    .select({
      waiting: sql<number>`count(*) filter(where attempts<3)::int`,
      backlogExhausted: sql<number>`count(*) filter(where attempts>=3)::int`,
      delayed: sql<number>`count(*) filter(where attempts<3 and created_at<${since})::int`,
    })
    .from(rawSignals)
    .where(sql`processed_at is null`);
  Object.assign(ctx.stats, backlog);
  const intake = await ctx.db
    .select({ outcome: signalResults.outcome, count: sql<number>`count(*)::int` })
    .from(signalResults)
    .where(sql`created_at >= ${since}`)
    .groupBy(signalResults.outcome);
  for (const row of intake) ctx.stats[`attempts:${row.outcome}`] = row.count;
  if (counts?.reviewed)
    ctx.stats.approvalPct = Math.round((100 * counts.published) / counts.reviewed);
  if (counts?.published)
    ctx.stats.autoSharePct = Math.round((100 * counts.autoPublished) / counts.published);
  const runs = await ctx.db
    .select({ stats: pipelineRuns.stats })
    .from(pipelineRuns)
    .where(sql`finished_at >= ${since} and job <> 'digest' and stats ? 'llmCalls'`);
  let usd = 0,
    unpriced = 0;
  for (const { stats } of runs) {
    const costs = Object.entries(stats).filter(
      ([k]) => k.startsWith('llm:') && k.endsWith(':estimatedUSD'),
    );
    for (const [, cost] of costs) usd += Number(cost);
    unpriced += Number(stats.unpricedCalls ?? (costs.length ? 0 : stats.llmCalls));
  }
  if (usd > 0 || !unpriced) ctx.stats.estimatedUSD = Number(usd.toFixed(6));
  ctx.stats.unpricedCalls = unpriced;
  if (!unpriced && counts?.published)
    ctx.stats.estimatedUSDPerPublish = Number((usd / counts.published).toFixed(6));
  const config = ctx.config;
  const budget = [config.llm, config.translate, config.review].some((c) =>
    isOpenAi(c.baseUrl ?? ''),
  )
    ? budgetReport(config.budget)
    : null;
  if (budget)
    Object.assign(ctx.stats, {
      budgetDayUSD: budget.dayUSD,
      budgetMonthUSD: budget.monthUSD,
      budgetPreviewMonthUSD: budget.previewMonthUSD,
      budgetReservedMonthUSD: budget.reservedMonthUSD,
      budgetWarning: Number(budget.warning),
    });
  const url = process.env.NOTIFY_WEBHOOK_URL;
  if (!url) return;
  const [queue, failed] = await Promise.all([
    ctx.db
      .select({
        id: proposals.id,
        reason: proposals.reason,
        decision: proposals.shadowDecision,
        note: proposals.reviewNote,
      })
      .from(proposals)
      .where(eq(proposals.status, 'pending'))
      .orderBy(desc(proposals.createdAt))
      .limit(8),
    ctx.db
      .select({
        job: pipelineRuns.job,
        blocked: sql<boolean>`${pipelineRuns.stats} ? 'llmBudgetBlocked'`,
        quota: sql<boolean>`${pipelineRuns.stats} ? 'llmQuotaExhausted'`,
      })
      .from(pipelineRuns)
      .where(
        sql`started_at >= now() - interval '1 day' and (ok = false or coalesce((stats->>'errors')::int,0) > 0 or coalesce((stats->>'failedJobs')::int,0) > 0)`,
      )
      .orderBy(desc(pipelineRuns.startedAt))
      .limit(12),
  ]);
  if (
    !budget?.warning &&
    !queue.length &&
    !failed.length &&
    !backlog?.delayed &&
    !backlog?.backlogExhausted
  )
    return;
  const paused = !config.budget.daily || !config.budget.monthly;
  const message = [
    '好价清单 · 每日异常摘要',
    budget &&
      `OpenAI 预算${paused ? '已暂停' : budget.warning ? '已达 80%' : ''}（含预留，UTC）· 今日 $${budget.dayUSD.toFixed(3)}/$${config.budget.daily / 1e9} · 本月 $${budget.monthUSD.toFixed(3)}/$${config.budget.monthly / 1e9} · 其中试跑 $${budget.previewMonthUSD.toFixed(3)}`,
    backlog &&
      `线索等待 ${backlog.waiting} · 超过一天 ${backlog.delayed} · 耗尽重试 ${backlog.backlogExhausted}`,
    ...queue.map(
      (p) =>
        `#${p.id} ${(p.note || p.decision?.issues[0] || p.decision?.summary || p.reason).slice(0, 120)}`,
    ),
    ...failed.map(
      (r) =>
        `任务异常 · ${r.job}${r.blocked ? ' · 预算保护或试跑权限受限' : r.quota ? ' · 模型 API 额度已耗尽' : ''}`,
    ),
    ctx.config.siteUrl && new URL('/admin', ctx.config.siteUrl).href,
  ]
    .filter(Boolean)
    .join('\n');
  if (ctx.dryRun) {
    ctx.log(message);
    return;
  }
  try {
    const kind = process.env.NOTIFY_WEBHOOK_KIND || 'slack';
    if (!['slack', 'discord', 'feishu', 'wecom', 'dingtalk'].includes(kind))
      throw new Error('unknown webhook kind');
    await postWebhook(url, kind as WebhookKind, message, ctx.signal);
    ctx.stats.sent = 1;
  } catch (error) {
    ctx.stats.notifyFailed = 1;
    ctx.log(`notification failed: ${errorMessage(error)}`);
  }
};

const groupKinds: WebhookKind[] = ['slack', 'discord', 'feishu', 'wecom', 'dingtalk'];
/** Deliver approved, published offers only. Each channel advances its own cursor after acceptance. */
export const notifyOffers: Job = async (ctx) => {
  for (const kind of groupKinds) {
    const secretName = `GROUP_WEBHOOK_${kind.toUpperCase()}_URL`;
    const url = process.env[secretName];
    if (!url) continue;
    try {
      if (!ctx.dryRun)
        await ctx.db
          .insert(webhookSubscriptions)
          .values({ kind, secretName, enabled: true })
          .onConflictDoNothing();
      const [subscription] = await ctx.db
        .select()
        .from(webhookSubscriptions)
        .where(eq(webhookSubscriptions.secretName, secretName));
      if (subscription && !subscription.enabled) continue;
      const key = `group-webhook:${kind}`;
      await withAdvisoryLock(ctx.db, key, async () => {
        const [row] = await ctx.db.select().from(syncState).where(eq(syncState.key, key));
        const cursor = row?.value as { at: string; id: number } | undefined;
        const rows = await ctx.db
          .select({
            id: proposals.id,
            at: sql<string>`${proposals.reviewedAt}::text`,
            slug: products.slug,
            product: products.name,
            deal: deals,
          })
          .from(proposals)
          .innerJoin(deals, eq(proposals.dealId, deals.id))
          .innerJoin(events, eq(events.id, deals.eventId))
          .innerJoin(products, eq(products.id, deals.productId))
          .where(
            and(
              eq(proposals.kind, 'create'),
              eq(proposals.status, 'approved'),
              eq(proposals.reviewedBy, 'ai'),
              eq(deals.status, 'published'),
              sql`((${proposals.shadowDecision}->>'score')::numeric >= 90 or ${events.featured})`,
              cursor
                ? sql`(${proposals.reviewedAt}, ${proposals.id}) > (${cursor.at}::timestamptz,${cursor.id})`
                : sql`${proposals.reviewedAt} >= now()-interval '1 day'`,
            ),
          )
          .orderBy(asc(proposals.reviewedAt), asc(proposals.id))
          .limit(ctx.limit ?? 20);
        if (!ctx.config.siteUrl) throw new Error('SITE_URL is required for group offers');
        for (const item of rows) {
          const link = new URL(`/zh/p/${item.slug}`, ctx.config.siteUrl);
          link.searchParams.set('offer', String(item.deal.id));
          const message = [
            item.product,
            item.deal.benefitSummary?.zh ?? item.deal.plan.zh,
            item.deal.code,
            link.href,
          ]
            .filter(Boolean)
            .join('\n');
          if (ctx.dryRun) {
            ctx.log(message);
            continue;
          }
          await postWebhook(url, kind, message, ctx.signal);
          const value = { at: item.at, id: item.id };
          // Commit the acknowledgement per message even when a later delivery fails.
          await ctx.db
            .insert(syncState)
            .values({ key, value })
            .onConflictDoUpdate({ target: syncState.key, set: { value, updatedAt: new Date() } });
          ctx.stats.sent = (ctx.stats.sent ?? 0) + 1;
        }
      });
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.stats.notifyFailed = (ctx.stats.notifyFailed ?? 0) + 1;
      ctx.log(`${kind}: ${errorMessage(error)}`);
    }
  }
};
