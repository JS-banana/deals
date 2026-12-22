import { isDeepStrictEqual } from 'node:util';
import { dealState } from '@deals/core';
import { and, approveProposal, type Evidence, eq, inArray, proposals } from '@deals/db';
import { auditProposal, decideProposal, shouldExecute } from './audit.ts';
import type { Page } from './fetcher.ts';
import { type Job, saveSnapshot } from './runtime.ts';
import { tierQuote } from './storefront.ts';
import { bump, errorMessage } from './util.ts';
import { matchesTier, missingMerchantEvidence, statesOfferEnded } from './verify.ts';

const unconfirmed = '商家域名尚未经独立确认';
const official = /^https:\/\/www\.humblebundle\.com\/(?:books|software)\/[\w-]+$/;

/** Supplement an unchanged entry tier, never replace it with a different price, tier or campaign. */
export function supplementBundle(p: typeof proposals.$inferSelect, page: Page, now: Date) {
  const { payload, auditInputs, confidence } = p;
  const { tier, url, text } = page;
  if (
    !payload ||
    !auditInputs ||
    !tier ||
    page.error ||
    page.status !== 200 ||
    p.kind !== 'create' ||
    p.status !== 'pending' ||
    !p.snapshotId ||
    p.changes.length ||
    p.shadowDecision?.action !== 'manual_review' ||
    auditInputs.sourceTrust ||
    auditInputs.dropped ||
    auditInputs.notes.length !== 1 ||
    auditInputs.notes[0] !== unconfirmed ||
    confidence === null ||
    !official.test(url) ||
    url !== p.sourceRef ||
    url !== auditInputs.merchantUrl
  )
    return;
  const { deal, product } = payload;
  const lines = text.split('\n');
  const window = `bundlePage: startDate=${tier.startDate} endDate=${tier.endDate}`;
  const quote = tierQuote(tier);
  if (
    deal.merchantUrl !== url ||
    deal.sourceUrl !== url ||
    deal.offerType !== 'bundle' ||
    deal.currency !== 'USD' ||
    deal.priceAmount !== tier.amount ||
    deal.originalAmount !== null ||
    !deal.startsAt ||
    !deal.endsAt ||
    Date.parse(deal.startsAt) !== Date.parse(tier.startDate) ||
    Date.parse(deal.endsAt) !== Date.parse(tier.endDate) ||
    dealState(deal, now) !== 'live' ||
    ![tier.title, tier.title.replace(/^Humble (?:Tech Book|Software|Book) Bundle: /i, '')].some(
      (name) => name.toLowerCase() === product.name.toLowerCase(),
    ) ||
    !lines.includes(quote) ||
    !matchesTier(deal, quote) ||
    !lines.includes(window) ||
    deal.startsOn !== tier.startDate.slice(0, 10) ||
    deal.endsOn !== tier.endDate.slice(0, 10) ||
    !new RegExp(`(?:^|[^0-9])${tier.items.length}\\s*(?:项|本)`).test(deal.plan.zh) ||
    !lines.includes(`${tier.items.length} items for $${tier.amount.toFixed(2)}`) ||
    lines.some((line) => line.length <= 240 && statesOfferEnded(line))
  )
    return;

  const evidence: Evidence[] = [...p.evidence];
  for (const field of ['startsOn', 'endsOn', 'startsAt', 'endsAt'])
    evidence.push({ field, quote: window, url });
  evidence.push(
    { field: 'priceAmount', quote: `Sale price: USD ${tier.amount}`, url },
    { field: 'benefitSummary', quote, url },
  );
  // Reverse only the exact domain penalty charged in extractCandidate. No curated trust or drop waiver.
  return {
    payload,
    evidence,
    changes: p.changes,
    confidence: Math.min(1, Math.round((confidence + 0.15) * 100) / 100),
    auditInputs: { ...auditInputs, notes: [] },
  };
}

export const refreshBundles: Job = async (ctx) => {
  if (!ctx.ids?.length) throw new Error('explicit proposal IDs required');
  const rows = await ctx.db
    .select()
    .from(proposals)
    .where(
      and(
        inArray(proposals.id, ctx.ids),
        eq(proposals.status, 'pending'),
        eq(proposals.kind, 'create'),
      ),
    );
  ctx.stats.selected = rows.length;
  for (const p of rows) {
    ctx.signal.throwIfAborted();
    try {
      const url = p.payload?.deal.merchantUrl;
      if (!url || !official.test(url)) {
        bump(ctx.stats, 'unsupported');
        continue;
      }
      const page = await ctx.fetcher.page(url);
      const candidate = supplementBundle(p, page, new Date());
      if (!candidate) {
        ctx.log(
          `#${p.id}: not eligible for automatic supplementation (${page.error ?? 'check merchant, tier and dates'})`,
        );
        bump(ctx.stats, 'unmatched');
        continue;
      }
      const gaps = missingMerchantEvidence(candidate.payload.deal, [], candidate.evidence, page);
      if (gaps.length || candidate.confidence < 0.8) {
        ctx.log(
          `#${p.id}: manual_review (confidence=${candidate.confidence}, missing=${gaps.join(',')})`,
        );
        bump(ctx.stats, 'incomplete');
        continue;
      }
      const audit = await auditProposal(ctx, candidate, page.text);
      const decision = decideProposal(candidate, page.text, audit, ctx.config.auto);
      ctx.log(
        `#${p.id}: ${decision.action} (${decision.score}) ${[decision.summary, ...decision.issues].join('；')}`,
      );
      bump(ctx.stats, `shadow:${decision.action}`);
      if (
        ctx.dryRun ||
        decision.action !== 'auto_approve' ||
        !decision.verified ||
        !shouldExecute('create', decision, ctx.config.auto)
      )
        continue;
      await ctx.db.transaction(async (tx) => {
        const [locked] = await tx
          .select()
          .from(proposals)
          .where(and(eq(proposals.id, p.id), eq(proposals.status, 'pending')))
          .for('update');
        if (
          !locked ||
          !isDeepStrictEqual(locked, p) ||
          dealState(candidate.payload.deal, new Date()) !== 'live'
        )
          throw new Error('proposal changed or expired');
        const snapshotId = await saveSnapshot({ ...ctx, db: tx }, url, page);
        if (!snapshotId) throw new Error('missing refreshed snapshot');
        const supplement = {
          snapshotId,
          evidence: candidate.evidence,
          confidence: candidate.confidence,
          auditInputs: candidate.auditInputs,
          previousDecision: p.shadowDecision,
        };
        await tx
          .update(proposals)
          .set({ shadowDecision: { ...decision, supplement } })
          .where(eq(proposals.id, p.id));
        const result = await approveProposal(
          tx,
          p.id,
          undefined,
          `商家补证 #${snapshotId}：${decision.summary}`,
          'ai',
        );
        if (result.conflict || !result.dealId)
          throw new Error(result.conflict ?? 'approval failed');
      });
      bump(ctx.stats, 'autoApproved');
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.log(`#${p.id}: ${errorMessage(error)}`);
      bump(ctx.stats, 'errors');
    }
  }
};
