import type { ProposalStatus } from '@deals/db';
import {
  and,
  asc,
  count,
  deals,
  desc,
  eq,
  events,
  getDb,
  ne,
  pageSnapshots,
  pipelineRuns,
  products,
  proposals,
  rawSignals,
  signalResults,
  sql,
  updateObservations,
} from '@deals/db';

export const PROPOSAL_STATUSES = ['pending', 'approved', 'rejected'] as const;

export async function pendingCount() {
  const [row] = await getDb()
    .select({ n: count() })
    .from(proposals)
    .where(eq(proposals.status, 'pending'));
  return row?.n ?? 0;
}

export async function proposalCounts() {
  const rows = await getDb()
    .select({ status: proposals.status, n: count() })
    .from(proposals)
    .groupBy(proposals.status);
  return Object.fromEntries(rows.map((r) => [r.status, r.n])) as Partial<
    Record<ProposalStatus, number>
  >;
}

const newestFirst = [desc(proposals.createdAt), desc(proposals.id)] as const;

export const PAGE_SIZE = 50;
export const queueFilters = {
  all: '全部',
  create: '新增',
  update: '更新',
  flag: '提醒',
  domain: '商家身份',
  evidence: '字段缺证',
  related: '双页复核',
  unavailable: '审校失败',
};
export function pageNumber(value: unknown) {
  return typeof value === 'string' && /^[1-9]\d{0,5}$/.test(value) ? Number(value) : 1;
}

export async function listProposals(
  status: ProposalStatus,
  filter: keyof typeof queueFilters,
  page: number,
) {
  const filters = {
    all: undefined,
    create: eq(proposals.kind, 'create'),
    update: eq(proposals.kind, 'update'),
    flag: eq(proposals.kind, 'flag'),
    domain: sql`${proposals.auditInputs}->'notes' ? '商家域名尚未经独立确认'`,
    evidence: sql`${proposals.shadowDecision}->>'issues' like '%缺少对应商家原文：%'`,
    related: sql`${proposals.auditInputs} ? 'related'`,
    unavailable: sql`${proposals.shadowDecision}->'score' = 'null'::jsonb`,
  };
  return getDb()
    .select({
      id: proposals.id,
      kind: proposals.kind,
      reason: proposals.reason,
      shadowDecision: proposals.shadowDecision,
      reviewedBy: proposals.reviewedBy,
      reviewNote: proposals.reviewNote,
      dealId: proposals.dealId,
      confidence: proposals.confidence,
      createdAt: proposals.createdAt,
      changeCount: sql<number>`jsonb_array_length(${proposals.changes})`,
      evidenceCount: sql<number>`jsonb_array_length(${proposals.evidence})`,
      productName: sql<
        string | null
      >`coalesce(${proposals.payload}->'product'->>'name',${products.name})`,
      eventName: sql<string | null>`coalesce(${events.name}->>'zh',${proposals.payload}->>'event')`,
    })
    .from(proposals)
    .leftJoin(deals, eq(proposals.dealId, deals.id))
    .leftJoin(products, eq(deals.productId, products.id))
    .leftJoin(
      events,
      sql`case when ${proposals.payload}->>'event' is null then ${events.id}=${deals.eventId}
      else ${events.slug}=${proposals.payload}->>'event' end`,
    )
    .where(and(eq(proposals.status, status), filters[filter]))
    .orderBy(...newestFirst)
    .offset((page - 1) * PAGE_SIZE)
    .limit(PAGE_SIZE + 1);
}

export const signalFilters = {
  all: '全部',
  needs_evidence: '需补证',
  retry: '等待重试',
  failed: '重试耗尽',
  excluded: '排除',
  duplicate: '重复',
  proposal: '已提案',
};
export async function listSignalResults(filter: keyof typeof signalFilters, page: number) {
  return getDb()
    .select({
      id: signalResults.id,
      signalId: signalResults.signalId,
      createdAt: signalResults.createdAt,
      stage: signalResults.stage,
      outcome: signalResults.outcome,
      reason: signalResults.reason,
      details: signalResults.details,
      snapshotId: signalResults.snapshotId,
      relatedSnapshotId: signalResults.relatedSnapshotId,
      proposalId: signalResults.proposalId,
      source: rawSignals.sourceId,
      title: sql<string>`${rawSignals.signal}->>'title'`,
    })
    .from(signalResults)
    .innerJoin(rawSignals, eq(rawSignals.id, signalResults.signalId))
    .where(
      and(
        filter === 'all' ? undefined : eq(signalResults.outcome, filter),
        sql`not exists(select 1 from signal_results newer where newer.signal_id=${signalResults.signalId} and newer.id>${signalResults.id})`,
      ),
    )
    .orderBy(desc(signalResults.id))
    .offset((page - 1) * PAGE_SIZE)
    .limit(PAGE_SIZE + 1);
}

export async function nextPendingId(exceptId: number) {
  const [row] = await getDb()
    .select({ id: proposals.id })
    .from(proposals)
    .where(and(eq(proposals.status, 'pending'), ne(proposals.id, exceptId)))
    .orderBy(...newestFirst)
    .limit(1);
  return row?.id ?? null;
}

export async function getProposal(id: number) {
  const [row] = await getDb().select().from(proposals).where(eq(proposals.id, id));
  return row;
}

/** Current state of a deal with its product and event, for flag review. */
export async function getDealWithRefs(id: number) {
  const [row] = await getDb()
    .select({ deal: deals, product: products, event: events })
    .from(deals)
    .innerJoin(products, eq(deals.productId, products.id))
    .innerJoin(events, eq(deals.eventId, events.id))
    .where(eq(deals.id, id));
  return row ?? null;
}

/** All deals (any status) with product and event, in editorial order. */
export async function listAdminDeals() {
  return getDb()
    .select({ deal: deals, product: products, event: events })
    .from(deals)
    .innerJoin(products, eq(deals.productId, products.id))
    .innerJoin(events, eq(deals.eventId, events.id))
    .orderBy(asc(deals.rank), asc(deals.id));
}

export async function listAdminEvents() {
  return getDb().select().from(events).orderBy(asc(events.id));
}

export async function getEventRow(id: number) {
  const [row] = await getDb().select().from(events).where(eq(events.id, id));
  return row;
}

export async function listRuns() {
  return getDb().select().from(pipelineRuns).orderBy(desc(pipelineRuns.startedAt)).limit(50);
}

/** Read-only provenance for repeated observations; never load raw merchant page bodies in the UI. */
export async function recentUpdateObservations(id: number) {
  return getDb()
    .select({
      snapshotId: updateObservations.snapshotId,
      at: pageSnapshots.fetchedAt,
      changes: updateObservations.changes,
      decision: updateObservations.decision,
      evidence: updateObservations.evidence,
    })
    .from(updateObservations)
    .innerJoin(pageSnapshots, eq(pageSnapshots.id, updateObservations.snapshotId))
    .where(eq(updateObservations.proposalId, id))
    .orderBy(desc(pageSnapshots.fetchedAt), desc(pageSnapshots.id))
    .limit(20);
}
