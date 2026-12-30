import { isDeepStrictEqual } from 'node:util';
import { productSchema } from '@deals/core';
import {
  type AuditInputs,
  and,
  asc,
  type Db,
  deals,
  type Evidence,
  eq,
  events,
  type FieldChange,
  type ProposalPayload,
  pageSnapshots,
  products,
  proposals,
  type ShadowDecision,
  sql,
  toDeal,
  updateObservations,
} from '@deals/db';
import { isCadence } from './renewal-choice.ts';
import { sha256 } from './util.ts';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type RecheckDraft = {
  payload: ProposalPayload;
  confidence: number | null;
  sourceRef: string;
  changes: FieldChange[];
  evidence: Evidence[];
  auditInputs: AuditInputs;
  shadowDecision: ShadowDecision;
};
type Snapshot = Pick<
  typeof pageSnapshots.$inferSelect,
  'url' | 'contentHash' | 'text' | 'error' | 'httpStatus'
>;

/** Stable object keys; arrays retain order unless the caller explicitly treats them as a set. */
function stable(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

export function baseDeal(draft: RecheckDraft) {
  return {
    ...draft.payload.deal,
    ...Object.fromEntries(draft.changes.map((c) => [c.field, c.before])),
  };
}

/** Return no identity unless every proposed field has direct, unchanged merchant evidence. */
function updateIdentity(
  draft: RecheckDraft,
  snapshot: Snapshot,
  mode: 'full' | 'fields' | 'request',
) {
  const { shadowDecision: decision, auditInputs, payload } = draft;
  if (
    decision.action !== 'manual_review' ||
    decision.score === null ||
    draft.confidence === null ||
    decision.supplement ||
    decision.previousDecision ||
    auditInputs.dropped ||
    auditInputs.notes.length ||
    snapshot.error ||
    snapshot.httpStatus !== 200 ||
    !snapshot.text ||
    !snapshot.contentHash ||
    snapshot.url !== draft.sourceRef ||
    draft.sourceRef !== auditInputs.merchantUrl ||
    snapshot.url !== payload.deal.merchantUrl
  )
    return null;
  const fields = draft.changes
    .filter((c) => c.field !== 'checkedOn')
    .sort((a, b) => a.field.localeCompare(b.field));
  if (!fields.length || new Set(draft.changes.map((c) => c.field)).size !== draft.changes.length)
    return null;
  const text = snapshot.text;
  const scopeQuote = (quote: string) => {
    const start = text.indexOf(quote);
    if (start < 0 || !quote || start !== text.lastIndexOf(quote)) return null;
    const end = start + quote.length;
    const lineEnd = text.indexOf('\n', end);
    return {
      quote,
      context: text.slice(
        Math.min(text.lastIndexOf('\n', start) + 1, Math.max(start - 320, 0)),
        Math.max(lineEnd < 0 ? text.length : lineEnd, Math.min(end + 320, text.length)),
      ),
    };
  };
  const facts = [];
  for (const change of fields) {
    if (
      !Object.hasOwn(payload.deal, change.field) ||
      !isDeepStrictEqual(change.after, payload.deal[change.field as keyof typeof payload.deal])
    )
      return null;
    const evidence = draft.evidence.filter((e) => e.field === change.field);
    if (
      !evidence.length ||
      evidence.some(
        (e) => e.url !== draft.sourceRef || !e.quote || !snapshot.text?.includes(e.quote),
      )
    )
      return null;
    const quotes = [...new Set(evidence.map((e) => e.quote))].sort();
    // A shared price/FAQ sentence can occur under different tiers. Keep both local textual
    // context and the full containing lines; reject ambiguous repeated quote locations.
    const scoped = quotes.map(scopeQuote);
    if (scoped.includes(null)) return null;
    const after = change.after;
    const cadence =
      change.field === 'renewal' && quotes.length === 1 && isCadence(after, quotes[0]);
    facts.push({
      field: change.field,
      after: cadence ? { cadenceChoice: ['month', 'year'] } : after,
      scoped,
    });
  }
  const evidence =
    mode === 'fields'
      ? []
      : draft.evidence.map((e) => {
          const scope = scopeQuote(e.quote);
          return scope && e.url === draft.sourceRef
            ? { field: e.field, url: e.url, ...scope }
            : null;
        });
  if (evidence.includes(null)) return null;
  return stable({
    evidence,
    confidence: mode !== 'full' ? undefined : Math.fround(draft.confidence),
    summary: mode !== 'full' ? undefined : decision.summary,
    product: payload.product,
    event: payload.event,
    baseline: baseDeal(draft),
    facts,
    sourceRef: draft.sourceRef,
    auditInputs,
    action: decision.action,
    score: mode === 'request' ? undefined : decision.score,
    verified: decision.verified,
    issues: [...decision.issues].sort(),
  });
}

export const provenUpdate = (d: RecheckDraft, s: Snapshot) => updateIdentity(d, s, 'full');
/** Reporting only; equal change facts do NOT establish equal proposals. */
export const sameFieldFacts = (d: RecheckDraft, s: Snapshot) => updateIdentity(d, s, 'fields');

// Identical, independently audited requests can have different prose summaries.
// This key only routes a new observation, never closes or approves a draft.
export function repeatRequest(d: RecheckDraft, s: Snapshot) {
  const decision = d.shadowDecision;
  if (
    decision.action !== 'manual_review' ||
    (decision.score ?? 0) < 85 ||
    (d.confidence ?? 0) < 0.8 ||
    decision.checks ||
    d.auditInputs.related ||
    d.auditInputs.sourceTrust ||
    !decision.issues.length ||
    !decision.issues.every((issue) =>
      /^(?:缺少对应商家原文|条款变更需人工核对)：[a-zA-Z]+(?:、[a-zA-Z]+)*$/.test(issue),
    )
  )
    return null;
  const ordered = [...d.evidence].sort((a, b) => stable(a).localeCompare(stable(b)));
  return updateIdentity({ ...d, evidence: ordered }, s, 'request');
}

/**
 * Only the persistence phase is serialized. New pages have already been independently audited.
 * Order: pending proposals -> live deal (same order as approval). No network/model I/O under lock.
 */
export async function reconcileRecheck(
  tx: Tx,
  draft: RecheckDraft & {
    dealId: number;
    snapshotId: number;
    confidence: number;
  },
): Promise<{ observed: boolean; key: string }> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`recheck-update:${draft.dealId}`}, 0))`,
  );
  const [snapshot] = await tx
    .select()
    .from(pageSnapshots)
    .where(eq(pageSnapshots.id, draft.snapshotId));
  if (!snapshot) throw new Error('recheck snapshot missing');
  // No conflict with a different baseline, page, audit result or evidence, even if the text diff
  // is byte-identical. A retry of the same assessment still gets the same key.
  const key = `update:v2:${draft.dealId}:${sha256(
    stable({
      payload: draft.payload,
      source: draft.sourceRef,
      changes: draft.changes,
      evidence: draft.evidence,
      auditInputs: draft.auditInputs,
      decision: draft.shadowDecision,
      confidence: Math.fround(draft.confidence),
      hash: snapshot.contentHash,
    }),
  )}`;
  const identity = provenUpdate(draft, snapshot);
  if (identity === null) return { observed: false, key };
  const request = repeatRequest(draft, snapshot);
  const rows = await tx
    .select({ proposal: proposals, snapshot: pageSnapshots })
    .from(proposals)
    .innerJoin(pageSnapshots, eq(pageSnapshots.id, proposals.snapshotId))
    .where(
      and(
        eq(proposals.dealId, draft.dealId),
        eq(proposals.kind, 'update'),
        eq(proposals.status, 'pending'),
        eq(proposals.sourceRef, draft.sourceRef),
      ),
    )
    .orderBy(asc(proposals.id))
    .for('update', { of: proposals });
  for (const { proposal: p, snapshot: old } of rows) {
    if (
      !p.sourceRef ||
      !p.dedupeKey.startsWith(`update:`) ||
      p.reviewNote ||
      !p.payload ||
      !p.auditInputs ||
      !p.shadowDecision
    )
      continue;
    const prior = {
      ...p,
      sourceRef: p.sourceRef,
      payload: p.payload,
      auditInputs: p.auditInputs,
      shadowDecision: p.shadowDecision,
    };
    if (
      provenUpdate(prior, old) !== identity &&
      (!request || repeatRequest(prior, old) !== request)
    )
      continue;
    const [current] = await tx
      .select({ deal: deals, product: products, event: events.slug })
      .from(deals)
      .innerJoin(products, eq(products.id, deals.productId))
      .innerJoin(events, eq(events.id, deals.eventId))
      .where(eq(deals.id, draft.dealId))
      .for('share', { of: [products, events] });
    const [live] = await tx.select().from(deals).where(eq(deals.id, draft.dealId)).for('share');
    if (
      !current ||
      live?.status !== 'published' ||
      current.deal.productId !== live.productId ||
      current.deal.eventId !== live.eventId ||
      current.event !== draft.payload.event ||
      !isDeepStrictEqual(productSchema.parse(current.product), draft.payload.product) ||
      !isDeepStrictEqual(toDeal(live), baseDeal(draft))
    )
      break;
    if (p.snapshotId === draft.snapshotId) {
      // A single capture can be reinterpreted. A second wording on that *same* snapshot
      // is a version, not an unrecorded observation of a different fetch.
      if (
        !isDeepStrictEqual(p.changes, draft.changes) ||
        !isDeepStrictEqual(p.evidence, draft.evidence) ||
        !isDeepStrictEqual(p.shadowDecision, draft.shadowDecision)
      )
        return { observed: false, key };
    } else {
      const receipt = {
        proposalId: p.id,
        snapshotId: draft.snapshotId,
        changes: draft.changes,
        evidence: draft.evidence,
        auditInputs: draft.auditInputs,
        decision: draft.shadowDecision,
        confidence: draft.confidence,
      };
      const [inserted] = await tx
        .insert(updateObservations)
        .values(receipt)
        .onConflictDoNothing({ target: updateObservations.snapshotId })
        .returning({ id: updateObservations.snapshotId });
      if (!inserted) {
        const [existing] = await tx
          .select()
          .from(updateObservations)
          .where(eq(updateObservations.snapshotId, draft.snapshotId));
        if (
          !existing ||
          !isDeepStrictEqual(
            { ...existing, confidence: Math.fround(existing.confidence) },
            { ...receipt, confidence: Math.fround(receipt.confidence) },
          )
        )
          return { observed: false, key };
      }
    }
    return { observed: true, key };
  }
  return { observed: false, key };
}
