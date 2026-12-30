import { billingIssue, calendarDay, discountIssue } from '@deals/core';
import type {
  AuditInputs,
  Evidence,
  FieldChange,
  ProposalPayload,
  ShadowDecision,
} from '@deals/db';
import { eq, pageSnapshots } from '@deals/db';
import { z } from 'zod';
import { endNotice } from './agent-evidence.ts';
import { LlmQuotaError, zodParse } from './llm.ts';
import { AGENT_AUDIT_CHECKS, AUDIT_SYSTEM, auditUser } from './prompts.ts';
import { confirmedCadence } from './renewal-choice.ts';
import { type Config, type Ctx, today } from './runtime.ts';
import { errorMessage } from './util.ts';
import {
  dropRateAcceptable,
  hasBenefitEvidence,
  missingMerchantEvidence,
  prepaidTerms,
  stripUnverified,
  verifyEvidence,
} from './verify.ts';

const score = z.number().min(0).max(100);
const auditSchema = z.object({
  verdict: z.enum(['approve', 'review', 'reject']),
  score,
  dims: z.object({ accuracy: score, billingAndTerms: score, relevance: score, copyQuality: score }),
  issues: z.array(z.string()),
  summary: z.string().trim().min(1),
});
const check = z.enum(['match', 'unknown', 'conflict']);
const agentAuditSchema = auditSchema.extend({
  checks: z.object({ sku: check, terms: check, identity: check }).optional(),
});
export type AuditResult = z.infer<typeof agentAuditSchema>;
export interface AuditCandidate {
  payload: ProposalPayload;
  changes: FieldChange[];
  evidence: Evidence[];
  confidence: number;
  auditInputs: AuditInputs;
}

// A read-only replay must use exactly the second capture reviewed at intake.
export async function relatedText(ctx: Pick<Ctx, 'db'>, ref: AuditInputs['related']) {
  if (!ref?.snapshotId) return undefined;
  const [snapshot] = await ctx.db
    .select({
      text: pageSnapshots.text,
      hash: pageSnapshots.contentHash,
      url: pageSnapshots.finalUrl,
    })
    .from(pageSnapshots)
    .where(eq(pageSnapshots.id, ref.snapshotId));
  if (snapshot?.hash !== ref.hash || snapshot.url !== ref.url) return undefined;
  return snapshot.text ?? undefined;
}

export async function auditProposal(
  ctx: Pick<Ctx, 'reviewLlm' | 'signal' | 'log'>,
  candidate: AuditCandidate,
  pageText: string,
  relatedText?: string,
): Promise<AuditResult | null> {
  const { payload, changes, evidence, auditInputs } = candidate;
  try {
    return await ctx.reviewLlm.json({
      system: auditInputs.autonomous ? [AUDIT_SYSTEM, AGENT_AUDIT_CHECKS].join('\n') : AUDIT_SYSTEM,
      user: auditUser(
        payload,
        changes,
        evidence,
        { url: auditInputs.merchantUrl, text: pageText },
        auditInputs.upstreamText,
        payload.deal.checkedOn || today(),
        auditInputs.sourceTrust,
        auditInputs.related && relatedText
          ? { url: auditInputs.related.url, text: relatedText, role: auditInputs.related.role }
          : undefined,
      ),
      reasoningEffort: 'medium',
      parse: zodParse(auditInputs.autonomous ? agentAuditSchema : auditSchema),
    });
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (auditInputs.autonomous && error instanceof LlmQuotaError) throw error;
    ctx.log(`audit failed: ${errorMessage(error)}`);
    return null;
  }
}

export function decideProposal(
  candidate: AuditCandidate,
  pageText: string,
  audit: AuditResult | null,
  policy: Config['auto'],
): ShadowDecision {
  const decision = assessProposal(candidate, pageText, audit, policy);
  if (candidate.auditInputs.autonomous && audit?.checks) decision.checks = audit.checks;
  return decision;
}

function assessProposal(
  candidate: AuditCandidate,
  pageText: string,
  audit: AuditResult | null,
  policy: Config['auto'],
): ShadowDecision {
  const { dropped, notes, sourceTrust, merchantUrl, upstreamText } = candidate.auditInputs;
  const merchant = { url: merchantUrl, text: pageText };
  const gaps = missingMerchantEvidence(
    candidate.payload.deal,
    candidate.changes,
    candidate.evidence,
    merchant,
    candidate.auditInputs.priceBinding,
  );
  const issues = [...(audit?.issues ?? []), ...notes];
  const scopeConflict = candidate.auditInputs.scope?.some(
    (hit) =>
      hit.location === 'other_block' ||
      hit.location === 'ambiguous_sku' ||
      (hit.field === 'priceAmount' && ['del', 's'].includes(hit.element ?? '')),
  );
  if (scopeConflict) issues.push('商家档位或价格角色冲突');
  if (candidate.auditInputs.related) issues.push('双页取证待复核，需确认同一商品、活动和适用范围');
  if (gaps.length) issues.push(`缺少对应商家原文：${gaps.join('、')}`);
  const curated = sourceTrust === 'curated';
  const curatedCreate = curated && candidate.changes.length === 0;
  const tier = curatedCreate
    ? gaps.length
      ? 'curated_community'
      : 'curated_verified'
    : 'standard';
  const acceptableDrops = dropRateAcceptable(candidate.evidence.length, dropped, tier);
  if (dropped > 0 && !acceptableDrops) issues.push(`${dropped} 条引文未通过原文核验`);
  // Quoting a clause proves its presence, not the meaning of a free-form rewrite.
  // Apply the same hold to initial review, replay and automatic rejection.
  const deal = candidate.payload.deal;
  const contracts = candidate.changes.filter(({ field }) => {
    if (
      field === 'renewal' &&
      candidate.auditInputs.autonomous &&
      candidate.auditInputs.merchantUrl === deal.merchantUrl &&
      confirmedCadence(candidate.payload, candidate.changes, candidate.evidence, pageText)
    )
      return false;
    if (field === 'renewal' || field === 'eligibility') return true;
    if (field !== 'terms') return false;
    return !candidate.evidence.some(
      (e) =>
        e.field === 'terms' &&
        e.url === merchantUrl &&
        merchantUrl === deal.merchantUrl &&
        !deal.terms.en &&
        pageText.split('\n').includes(e.quote) &&
        prepaidTerms(deal, e.quote)?.zh === deal.terms.zh,
    );
  });
  if (!audit) return { action: 'manual_review', score: null, summary: '审校模型不可用', issues };
  const score = Math.min(audit.score, audit.dims.accuracy, audit.dims.billingAndTerms);
  const unresolved =
    candidate.auditInputs.autonomous &&
    (['sku', 'terms', 'identity'] as const).filter((key) => {
      const value = audit.checks?.[key];
      return value !== 'match' && !(audit.verdict === 'reject' && value === 'conflict');
    });
  if (unresolved?.length) issues.push(`独立审校尚未确认：${unresolved.join('、')}`);
  if (contracts.length || scopeConflict || candidate.auditInputs.related || unresolved?.length) {
    if (contracts.length)
      issues.push(`条款变更需人工核对：${contracts.map((c) => c.field).join('、')}`);
    return { action: 'manual_review', score, issues, summary: audit.summary };
  }
  const rejected = audit.verdict === 'reject' && score < policy.rejectBelow;
  if (!dropped && !notes.length && rejected && (curated || !gaps.length)) {
    return { action: 'auto_reject', score, issues, summary: audit.summary };
  }
  if (audit.dims.relevance < 50) {
    issues.push('品类评分过低，需核对收录范围');
    return { action: 'manual_review', score, issues, summary: audit.summary };
  }
  const ended =
    !deal.observedEndedAt &&
    endNotice(pageText, candidate.auditInputs.merchantPlan ?? null) !== null;
  if (ended) issues.push('商家页有结束声明，需核对适用范围');
  const facts = deal.observedEndedAt
    ? []
    : [discountIssue(deal), billingIssue(deal)].filter((issue): issue is string => !!issue);
  // A precise boundary must describe the same local sale date. Exclusive midnight
  // may close the preceding inclusive day; a genuine next-day clock time cannot.
  if (!deal.observedEndedAt && deal.dateZone) {
    for (const [label, date, instant] of [
      ['开始', deal.startsOn, deal.startsAt],
      ['截止', deal.endsOn, deal.endsAt],
    ] as const) {
      if (!date || !instant) continue;
      const at = new Date(instant);
      if (
        calendarDay(at, deal.dateZone) !== date &&
        !(label === '截止' && calendarDay(new Date(at.getTime() - 1), deal.dateZone) === date)
      )
        facts.push(`${label}日期与商家当地时刻不一致`);
    }
  }
  issues.push(...facts);
  if (
    acceptableDrops &&
    !notes.length &&
    !ended &&
    !facts.length &&
    audit.verdict === 'approve' &&
    score >= policy.minScore &&
    candidate.confidence >= 0.8 &&
    !audit.issues.length
  ) {
    const upstream = { url: deal.sourceUrl ?? merchantUrl, text: upstreamText };
    const quotes = verifyEvidence(candidate.evidence, [merchant, upstream]);
    if (quotes.dropped) {
      issues.push('留存引文与审校原文不符');
    } else if (
      !gaps.length ||
      (curatedCreate &&
        quotes.kept.length &&
        !stripUnverified(deal, [pageText, upstreamText].join('\n')).notes.length &&
        hasBenefitEvidence(deal, quotes.kept))
    ) {
      return {
        action: 'auto_approve',
        verified: !gaps.length,
        score,
        issues: [],
        summary: audit.summary,
      };
    }
  }
  return { action: 'manual_review', score, issues, summary: audit.summary };
}

export function shouldExecute(
  kind: 'create' | 'update',
  decision: ShadowDecision,
  policy: Config['auto'],
) {
  if (policy.shadowOnly) return false;
  return decision.action === 'auto_approve'
    ? policy[kind]
    : decision.action === 'auto_reject' && policy.reject;
}
