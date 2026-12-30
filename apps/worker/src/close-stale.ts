import { isDeepStrictEqual } from 'node:util';
import { type Deal, dealSchema, dealState } from '@deals/core';
import { and, asc, deals, eq, inArray, proposals, rejectProposal, toDeal } from '@deals/db';
import type { Job } from './runtime.ts';
import { bump } from './util.ts';

type Pending = typeof proposals.$inferSelect;

// An approved withdrawal supersedes edits against exactly the withdrawn version.
// A hidden row alone (or another draft for the same product) proves nothing.
export function withdrawnUpdate(
  p: Pending,
  target: typeof deals.$inferSelect | undefined,
  withdrawal: Pending | undefined,
) {
  if (
    p.kind !== 'update' ||
    p.status !== 'pending' ||
    p.reviewNote ||
    !p.payload ||
    !p.snapshotId ||
    !p.changes.length ||
    p.shadowDecision?.action !== 'manual_review' ||
    target?.status !== 'hidden' ||
    p.dealId !== target.id ||
    withdrawal?.kind !== 'flag' ||
    withdrawal.status !== 'approved' ||
    withdrawal.dealId !== target.id ||
    withdrawal.id <= p.id ||
    !withdrawal.reviewedAt ||
    !withdrawal.approvedPayload ||
    !withdrawal.snapshotId ||
    withdrawal.reviewedAt < target.updatedAt ||
    withdrawal.createdAt < p.createdAt ||
    !isDeepStrictEqual(withdrawal.changes, [
      { field: 'status', before: 'published', after: 'hidden' },
    ]) ||
    withdrawal.approvedPayload.product.slug !== p.payload.product.slug ||
    withdrawal.approvedPayload.event !== p.payload.event ||
    withdrawal.sourceRef !== target.merchantUrl ||
    !isDeepStrictEqual(withdrawal.approvedPayload.deal, toDeal(target))
  )
    return false;
  const draft = p.payload.deal;
  if (
    draft.merchantUrl !== target.merchantUrl ||
    draft.offerKey !== target.offerKey ||
    new Set(p.changes.map((c) => c.field)).size !== p.changes.length
  )
    return false;
  return (
    p.changes.every(
      (c) =>
        Object.hasOwn(draft, c.field) && isDeepStrictEqual(draft[c.field as keyof Deal], c.after),
    ) &&
    isDeepStrictEqual(
      { ...draft, ...Object.fromEntries(p.changes.map((c) => [c.field, c.before])) },
      toDeal(target),
    )
  );
}
// Leave a full day for late corrections, including merchants west of the site time zone.
export function staleReason(
  p: Pending,
  current: Deal | undefined,
  newer: Pending | undefined,
  now: Date,
) {
  if (p.status !== 'pending' || p.reviewNote || p.shadowDecision?.action === 'auto_approve') return;
  const cutoff = new Date(now.getTime() - 86400000);
  const expired = (d: Deal) =>
    !!(d.endsAt || d.endsOn) && dealState({ ...d, observedEndedAt: null }, cutoff) === 'ended';
  if (p.kind === 'create')
    return p.payload && expired(p.payload.deal) ? 'expired-create' : undefined;
  if (!current || !p.dealId) return;
  if (p.kind === 'flag') {
    if (expired(current)) return 'expired-flag';
    if (
      newer &&
      newer.id > p.id &&
      newer.status === 'pending' &&
      newer.kind === 'flag' &&
      newer.dealId === p.dealId &&
      newer.reason === p.reason &&
      newer.sourceRef === p.sourceRef &&
      isDeepStrictEqual(p.evidence, newer.evidence)
    )
      return 'duplicate-flag';
    return;
  }
  if (p.kind !== 'update' || !p.payload) return;
  const parsed = dealSchema.safeParse(p.payload.deal);
  if (!parsed.success) return;
  const proposed = parsed.data;
  // A stale instant can otherwise mask a later calendar extension. Require both
  // bounds independently, and never infer expiry from an early-end observation.
  for (const d of [current, proposed]) {
    if (!expired(d) || (d.endsOn && !expired({ ...d, endsAt: null }))) return;
    if (d.startsAt && Date.parse(d.startsAt) > cutoff.getTime()) return;
    if (
      d.endsOn &&
      ((d.startsOn && d.startsOn > d.endsOn) || (d.observedLiveOn && d.observedLiveOn > d.endsOn))
    )
      return;
  }
  if (current.merchantUrl !== proposed.merchantUrl || current.offerKey !== proposed.offerKey)
    return;
  // Reconstruct the exact base the diff was computed from. Even an unlisted
  // field changing while a correction waited for review invalidates this match.
  const seen = new Set<string>();
  for (const { field, before, after } of p.changes) {
    if (
      !Object.hasOwn(current, field) ||
      seen.has(field) ||
      !isDeepStrictEqual(current[field as keyof Deal], before) ||
      !isDeepStrictEqual(proposed[field as keyof Deal], after)
    )
      return;
    seen.add(field);
  }
  if (
    Object.keys(current).some(
      (field) =>
        !seen.has(field) &&
        !isDeepStrictEqual(current[field as keyof Deal], proposed[field as keyof Deal]),
    )
  )
    return;
  return 'expired-update';
}

/** Explicit maintenance only. Lock the proposal and re-read its target before making a decision. */
export const closeStale: Job = async (ctx) => {
  if (!ctx.dryRun && (!ctx.ids?.length || !ctx.config.auto.reject))
    throw new Error('close-stale requires --ids and AUTO_REJECT_ENABLED=true');
  const rows = await ctx.db
    .select()
    .from(proposals)
    .where(eq(proposals.status, 'pending'))
    .orderBy(asc(proposals.id));
  const targets = ctx.ids ? rows.filter((p) => ctx.ids?.includes(p.id)) : rows;
  const ids = [...new Set(targets.flatMap((p) => (p.dealId ? [p.dealId] : [])))];
  const current = new Map(
    (await ctx.db.select().from(deals).where(inArray(deals.id, ids))).map((d) => [d.id, d]),
  );
  const withdrawals = new Map(
    (
      await ctx.db
        .select()
        .from(proposals)
        .where(
          and(
            eq(proposals.kind, 'flag'),
            eq(proposals.status, 'approved'),
            inArray(proposals.dealId, ids),
          ),
        )
        .orderBy(asc(proposals.id))
    ).map((p) => [p.dealId, p]),
  );
  const now = new Date();
  for (const p of targets) {
    ctx.signal.throwIfAborted();
    const newer =
      p.kind === 'flag'
        ? rows.findLast(
            (n) =>
              n.kind === 'flag' &&
              n.dealId === p.dealId &&
              n.sourceRef === p.sourceRef &&
              n.reason === p.reason,
          )
        : undefined;
    const record = current.get(p.dealId ?? 0);
    const withdrawal = withdrawals.get(p.dealId);
    const reason = withdrawnUpdate(p, record, withdrawal)
      ? 'withdrawn-update'
      : staleReason(p, record && toDeal(record), newer, now);
    if (!reason) continue;
    const summary =
      reason === 'withdrawn-update'
        ? `withdrawn-update · 旧基线已由下架提案 #${withdrawal?.id} 撤回`
        : reason === 'duplicate-flag'
          ? `${reason} → #${newer?.id}`
          : reason === 'expired-update'
            ? `${reason} · 报价 #${p.dealId} 与拟议时间均已过期至少 24 小时`
            : `${reason} · 原活动已过截止日至少 24 小时`;
    ctx.log(`#${p.id} ${summary}`);
    bump(ctx.stats, reason);
    if (ctx.dryRun) continue;
    await ctx.db.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(proposals)
        .where(eq(proposals.id, p.id))
        .for('update');
      if (!isDeepStrictEqual(locked, p)) throw new Error(`proposal #${p.id} changed`);
      const [target] = p.dealId
        ? await tx.select().from(deals).where(eq(deals.id, p.dealId)).for('share')
        : [];
      const [replacement] =
        reason === 'duplicate-flag' && newer
          ? await tx
              .select()
              .from(proposals)
              .where(and(eq(proposals.id, newer.id), eq(proposals.status, 'pending')))
              .for('share')
          : [];
      const [approved] =
        reason === 'withdrawn-update' && withdrawal
          ? await tx.select().from(proposals).where(eq(proposals.id, withdrawal.id)).for('share')
          : [];
      if (
        reason === 'withdrawn-update'
          ? !withdrawnUpdate(p, target, approved)
          : staleReason(p, target && toDeal(target), replacement, new Date()) !== reason
      )
        throw new Error(`stale check changed #${p.id}`);
      await tx
        .update(proposals)
        .set({
          shadowDecision: {
            action: 'auto_reject',
            score: null,
            issues: [],
            summary,
            previousDecision: p.shadowDecision,
          },
        })
        .where(eq(proposals.id, p.id));
      if (!(await rejectProposal(tx, p.id, summary, 'ai')))
        throw new Error(`rejection conflict #${p.id}`);
    });
    bump(ctx.stats, 'closed');
  }
};
