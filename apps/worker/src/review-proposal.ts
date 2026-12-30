import {
  and,
  approveProposal,
  eq,
  fileProposal,
  isNull,
  proposals,
  rawSignals,
  rejectProposal,
  type SignalTrace,
  signalResults,
} from '@deals/db';
import { type AuditCandidate, auditProposal, decideProposal, shouldExecute } from './audit.ts';
import type { Ctx } from './runtime.ts';
import { translatePayload } from './translate.ts';
import { reconcileRecheck } from './update-observations.ts';
import { bump } from './util.ts';

type Submission = AuditCandidate & {
  kind: 'create' | 'update';
  snapshotId: number | null;
  dealId?: number;
  reason: string;
  dedupeKey: string;
  sourceRef: string;
};

/** Persist the exact inputs and shadow decision together before attempting a real transition. */
export async function reviewProposal(
  ctx: Ctx,
  proposal: Submission,
  pageText: string,
  origin?: 'recheck-update' | { trace: SignalTrace; relatedText?: string },
): Promise<boolean> {
  const intake = typeof origin === 'object' ? origin : undefined;
  const audit = await auditProposal(ctx, proposal, pageText, intake?.relatedText);
  const decision = decideProposal(proposal, pageText, audit, ctx.config.auto);
  if (intake) intake.trace.details.decision = decision.action;
  ctx.log(
    `${proposal.payload.product.name}: ${decision.action} (${decision.score ?? '—'}) ${[decision.summary, ...decision.issues].join('；')}`,
  );
  bump(ctx.stats, `shadow:${decision.action}`);
  // A hold is a signal receipt, never an approval or a rejection. syncSource commits
  // it with the signal claim so a changed submission can try the same offer key later.
  if (
    intake &&
    proposal.kind === 'create' &&
    proposal.auditInputs.autonomous &&
    decision.action === 'manual_review'
  ) {
    if (!ctx.dryRun && !proposal.snapshotId)
      throw new Error('agent hold requires a stored snapshot');
    const { details } = intake.trace;
    const { payload, evidence, confidence, auditInputs } = proposal;
    let reason = 'agent-audit-hold';
    if (details.route === 'different-origin') reason = 'agent-cross-origin';
    else if (details.route) reason = 'agent-related-hold';
    else if (details.gaps?.length || auditInputs.notes.length || auditInputs.dropped)
      reason = 'agent-evidence-incomplete';
    else if (!audit) reason = 'agent-audit-unavailable';
    else if (!audit.checks || Object.values(audit.checks).some((v) => v !== 'match'))
      reason = 'agent-scope-unconfirmed';
    details.agentHold = {
      reason,
      payload,
      evidence,
      confidence,
      auditInputs,
      verdict: audit?.verdict ?? null,
      decision,
    };
    return false;
  }
  if (ctx.dryRun) return true;
  if (!proposal.snapshotId) throw new Error('proposal requires a stored merchant snapshot');
  const execute = shouldExecute(proposal.kind, decision, ctx.config.auto);
  let payload = proposal.payload;
  if (execute && proposal.kind === 'create' && decision.action === 'auto_approve') {
    const translated = await translatePayload(ctx, payload.product, payload.deal);
    payload = { ...payload, product: translated.product, deal: translated.deal };
  }
  const result = await ctx.db.transaction(async (tx) => {
    let dedupeKey = proposal.dedupeKey;
    // Never version a real auto-transition using a nondeterministic model summary: the legacy
    // fact key still makes repeated auto-approval/rejection attempts idempotent.
    if (
      origin === 'recheck-update' &&
      decision.action === 'manual_review' &&
      decision.score !== null &&
      proposal.dealId &&
      proposal.snapshotId
    ) {
      const match = await reconcileRecheck(tx, {
        ...proposal,
        dealId: proposal.dealId,
        snapshotId: proposal.snapshotId,
        shadowDecision: decision,
      });
      if (match.observed) return 'repeatUpdateObservations';
      dedupeKey = match.key;
    }
    const id = await fileProposal(tx, {
      ...proposal,
      payload,
      dedupeKey,
      shadowDecision: decision,
    });
    if (intake) {
      if (id === null) {
        const [prior] = await tx
          .select({ id: proposals.id })
          .from(proposals)
          .where(eq(proposals.dedupeKey, dedupeKey));
        intake.trace.proposalId = prior?.id ?? null;
      } else intake.trace.proposalId = id;
      const { signalId } = intake.trace;
      if (signalId !== null) {
        // Prevent a successful publication from losing its originating signal on worker restart.
        const [claimed] = await tx
          .update(rawSignals)
          .set({ processedAt: new Date() })
          .where(and(eq(rawSignals.id, signalId), isNull(rawSignals.processedAt)))
          .returning({ id: rawSignals.id });
        if (!claimed || !intake.trace.proposalId)
          throw new Error('signal or proposal changed during review');
        await tx.insert(signalResults).values({
          ...intake.trace,
          signalId,
          outcome: id === null ? 'duplicate' : 'proposal',
          reason: id === null ? 'duplicates' : 'proposals',
        });
      }
    }
    if (id === null) return null;
    if (!execute) return 'pendingReview';
    if (decision.action === 'auto_reject') {
      if (!(await rejectProposal(tx, id, decision.summary, 'ai')))
        throw new Error('proposal rejection failed');
      return 'autoRejected';
    }
    const published = await approveProposal(tx, id, undefined, decision.summary, 'ai');
    return published.conflict ? 'pendingReview' : 'autoApproved';
  });
  if (result === null) return false;
  bump(ctx.stats, result);
  return result !== 'repeatUpdateObservations';
}
