import { isDeepStrictEqual } from 'node:util';
import type { Deal } from '@deals/core';
import {
  and,
  asc,
  type Db,
  deals,
  eq,
  events,
  pageSnapshots,
  products,
  proposals,
  sql,
  toDeal,
  toProduct,
} from '@deals/db';
import { staleReason } from './close-stale.ts';
import type { Job } from './runtime.ts';
import { baseDeal, provenUpdate, repeatRequest, sameFieldFacts } from './update-observations.ts';
import { bump } from './util.ts';

type Proposal = typeof proposals.$inferSelect;
type Target = { deal: Deal; product: object; event: string; published: boolean };
type Entry = { p: Proposal; snapshot: Parameters<typeof provenUpdate>[1] | null };

/** Evidence report only. Deliberately does not infer contradiction from unequal free text. */
export function classifyUpdates(rows: Entry[], current: Target, now: Date) {
  const identities = new Map<string, number[]>();
  const requests = new Map<string, number[]>();
  const fieldIds = new Map<string, number[]>();
  const values = new Map<string, unknown[]>();
  const expired: number[] = [];
  for (const { p, snapshot } of rows) {
    if (staleReason(p, current.deal, undefined, now) === 'expired-update') expired.push(p.id);
    if (
      !p.payload ||
      !p.auditInputs ||
      !p.shadowDecision ||
      !p.sourceRef ||
      !snapshot ||
      !current.published ||
      p.reviewNote ||
      !p.dedupeKey.startsWith('update:')
    )
      continue;
    const draft = {
      ...p,
      payload: p.payload,
      auditInputs: p.auditInputs,
      shadowDecision: p.shadowDecision,
      sourceRef: p.sourceRef,
    };
    if (
      !isDeepStrictEqual(baseDeal(draft), current.deal) ||
      !isDeepStrictEqual(p.payload.product, current.product) ||
      p.payload.event !== current.event
    )
      continue;
    const factId = sameFieldFacts(draft, snapshot);
    const request = repeatRequest(draft, snapshot);
    if (request) requests.set(request, [...(requests.get(request) ?? []), p.id]);
    if (factId !== null) fieldIds.set(factId, [...(fieldIds.get(factId) ?? []), p.id]);
    const id = provenUpdate(draft, snapshot);
    if (id !== null) identities.set(id, [...(identities.get(id) ?? []), p.id]);
    for (const c of p.changes) {
      if (typeof c.after !== 'number' && typeof c.after !== 'boolean') continue;
      values.set(c.field, [...(values.get(c.field) ?? []), c.after]);
    }
  }
  const equivalent = [...identities.values()].filter((ids) => ids.length > 1);
  const conflictingFields = [...values].filter(([, v]) => new Set(v).size > 1).map(([f]) => f);
  return {
    equivalent,
    repeatRequests: [...requests.values()].filter((ids) => ids.length > 1),
    matchingFieldFacts: [...fieldIds.values()].filter((ids) => ids.length > 1),
    conflictingFields,
    expired,
  };
}

/** No writes, including run metadata. Load snapshot bodies one offer at a time. */
export const previewUpdates: Job = async (ctx) => {
  if (!ctx.dryRun) throw new Error('preview-updates is read-only');
  await ctx.db.transaction((tx) => scan(tx, ctx), {
    isolationLevel: 'repeatable read',
    accessMode: 'read only',
  });
};

async function scan(db: Pick<Db, 'select'>, ctx: Parameters<Job>[0]) {
  const groups = await db
    .select({ dealId: proposals.dealId })
    .from(proposals)
    .where(and(eq(proposals.kind, 'update'), eq(proposals.status, 'pending')))
    .groupBy(proposals.dealId)
    .having(sql`count(*) > 1`)
    .orderBy(asc(proposals.dealId));
  for (const { dealId } of groups) {
    if (!dealId) continue;
    ctx.signal.throwIfAborted();
    const [target] = await db
      .select({ deal: deals, product: products, event: events.slug })
      .from(deals)
      .innerJoin(products, eq(products.id, deals.productId))
      .innerJoin(events, eq(events.id, deals.eventId))
      .where(eq(deals.id, dealId));
    if (!target) continue;
    const { id: _, ...product } = toProduct(target.product);
    const rows = await db
      .select({ p: proposals, snapshot: pageSnapshots })
      .from(proposals)
      .leftJoin(pageSnapshots, eq(pageSnapshots.id, proposals.snapshotId))
      .where(
        and(
          eq(proposals.kind, 'update'),
          eq(proposals.status, 'pending'),
          eq(proposals.dealId, dealId),
        ),
      )
      .orderBy(asc(proposals.id));
    if (rows.length < 2) continue;
    const r = classifyUpdates(
      rows,
      {
        deal: toDeal(target.deal),
        product,
        event: target.event,
        published: target.deal.status === 'published',
      },
      new Date(),
    );
    bump(ctx.stats, 'groups');
    bump(ctx.stats, 'drafts', rows.length);
    if (r.equivalent.length) {
      bump(ctx.stats, 'groupsWithEquivalent');
      bump(
        ctx.stats,
        'equivalentExtras',
        r.equivalent.reduce((n, g) => n + g.length - 1, 0),
      );
    }
    if (r.matchingFieldFacts.length) bump(ctx.stats, 'groupsWithMatchingFieldFacts');
    if (r.repeatRequests.length) bump(ctx.stats, 'groupsWithRepeatRequests');
    if (r.conflictingFields.length) bump(ctx.stats, 'groupsWithConflictingScalars');
    if (r.expired.length) {
      bump(ctx.stats, 'groupsWithExpiryCandidates');
      bump(ctx.stats, 'expiryCandidates', r.expired.length);
    }
    if (!r.equivalent.length && !r.conflictingFields.length && !r.expired.length)
      bump(ctx.stats, 'unclassifiedGroups');
    ctx.log(`offer #${dealId} (${rows.length} pending) ${JSON.stringify(r)}`);
  }
}
