import { isDeepStrictEqual } from 'node:util';
import { calendarDay, dealState } from '@deals/core';
import {
  and,
  approveProposal,
  type Evidence,
  eq,
  fileProposal,
  inArray,
  proposals,
  rejectProposal,
} from '@deals/db';
import { auditProposal, decideProposal, shouldExecute } from './audit.ts';
import type { Page } from './fetcher.ts';
import { isProgramPage, matchesProgram, trialFacts } from './programs.ts';
import { type Job, saveSnapshot, today } from './runtime.ts';
import { tierQuote } from './storefront.ts';
import { bump, errorMessage, sha256 } from './util.ts';
import { matchesTier, missingMerchantEvidence, statesOfferEnded } from './verify.ts';

const unconfirmed = '商家域名尚未经独立确认';
const official = /^https:\/\/www\.humblebundle\.com\/(?:books|software)\/[\w-]+$/;

// A date-only extension cannot authorize changing the plan, price or any other term.
function supplementDeadline(p: typeof proposals.$inferSelect, page: Page, now: Date) {
  const { payload, auditInputs, confidence, changes } = p;
  const { url, text, oneTimePrice } = page;
  const dates = changes.filter((c) => c.field !== 'checkedOn');
  const end = dates[0];
  if (
    !payload ||
    !auditInputs ||
    !p.dealId ||
    !p.snapshotId ||
    p.reviewNote ||
    p.kind !== 'update' ||
    p.status !== 'pending' ||
    p.shadowDecision?.action !== 'manual_review' ||
    auditInputs.dropped ||
    auditInputs.notes.length ||
    auditInputs.sourceTrust ||
    auditInputs.upstreamText ||
    confidence === null ||
    page.error ||
    page.status !== 200 ||
    url !== p.sourceRef ||
    url !== auditInputs.merchantUrl ||
    !oneTimePrice ||
    !text.split('\n').includes(oneTimePrice) ||
    dates.length !== 1 ||
    end?.field !== 'endsOn' ||
    typeof end.before !== 'string'
  )
    return;
  const { deal } = payload;
  if (
    deal.merchantUrl !== url ||
    deal.offerType !== 'lifetime' ||
    deal.billing !== 'one_time' ||
    !deal.oneTime ||
    deal.currency !== 'USD' ||
    !deal.priceAmount ||
    !deal.originalAmount ||
    deal.endsAt ||
    !deal.endsOn ||
    end.after !== deal.endsOn ||
    end.before >= deal.endsOn ||
    deal.endsOn > calendarDay(new Date(now.getTime() + 90 * 86400000)) ||
    dealState(deal, now) !== 'live' ||
    text.split('\n').some((line) => line.length <= 240 && statesOfferEnded(line))
  )
    return;
  // Never let a second plan's price elsewhere in the old quotes satisfy these fields.
  const fields = ['priceAmount', 'originalAmount', 'billing', 'oneTime'];
  const evidence = p.evidence.filter((e) => !fields.includes(e.field));
  for (const field of fields) evidence.push({ field, quote: oneTimePrice, url });
  const renewal = text
    .split('\n')
    .find((line) => /^Pay once, free updates, no renewal[.!]?$/i.test(line));
  if (deal.renewal && renewal) evidence.push({ field: 'renewal', quote: renewal, url });
  return { payload, evidence, changes, confidence, auditInputs };
}

/** Keep offer identity, price, tier and campaign fixed for both review modes. */
function prepare(p: typeof proposals.$inferSelect, page: Page, now: Date, revise: boolean) {
  const { payload, auditInputs, confidence } = p;
  const { tier, url, text } = page;
  if (
    !payload ||
    !auditInputs ||
    p.reviewNote ||
    p.dealId !== null ||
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
    payload.deal.merchantUrl !== url ||
    payload.deal.sourceUrl !== url ||
    url !== p.sourceRef ||
    url !== auditInputs.merchantUrl
  )
    return;
  const { product } = payload;
  let { deal } = payload;
  if (dealState(deal, now) === 'ended' || dealState(deal, now) === 'upcoming') return;
  const lines = text.split('\n');
  if (lines.some((line) => line.length <= 240 && statesOfferEnded(line))) return;
  // Reverse only the domain penalty. No curated trust or quote-drop waiver.
  const common = {
    changes: p.changes,
    confidence: Math.min(1, Math.round((confidence + 0.15) * 100) / 100),
    auditInputs: { ...auditInputs, notes: [] },
  };
  if (revise && isProgramPage(url, product.name)) {
    if (
      !deal.eligibility ||
      !p.evidence.some(
        (e) => e.field === 'eligibility' && e.url === url && text.includes(e.quote),
      ) ||
      deal.oneTime
    )
      return;
    const trial = trialFacts(deal, text);
    if (!trial) {
      const field = deal.offerType === 'discount' ? 'discountPercent' : 'benefitSummary';
      if (
        !p.evidence.some(
          (e) => e.url === url && e.field === field && matchesProgram(deal, text, e.quote),
        )
      )
        return;
      return { ...common, payload, evidence: p.evidence };
    }
    if (
      !p.evidence.some(
        (e) => e.field === 'benefitSummary' && e.quote === trial.offer && e.url === url,
      )
    )
      return;
    // An invitation to sign up is not a dated observation of a live sale.
    const corrected = {
      ...deal,
      checkedOn: today(),
      observedLiveOn: null,
      existingUsers: true,
      benefitSummary: { zh: trial.summary, en: '' },
    };
    const evidence = p.evidence.filter(
      (e) => !['existingUsers', 'benefitSummary', 'observedLiveOn'].includes(e.field),
    );
    evidence.push(
      { field: 'benefitSummary', quote: trial.offer, url },
      { field: 'existingUsers', quote: trial.account, url },
    );
    return { ...common, payload: { ...payload, deal: corrected }, evidence };
  }
  if (!tier || !official.test(url)) return;
  const window = `bundlePage: startDate=${tier.startDate} endDate=${tier.endDate}`;
  const quote = tierQuote(tier);
  if (revise) {
    // The old lead fixes the membership; only the fresh matching storefront tier is proof.
    if (
      matchesTier(deal, quote) ||
      !auditInputs.upstreamText.endsWith(`该档完整清单：${tier.items.join('；')}`)
    )
      return;
    deal = {
      ...deal,
      checkedOn: today(),
      // The exact sale window proves liveness without inferring it from an old CTA.
      observedLiveOn: null,
      benefitSummary: {
        zh: `支付 $${tier.amount} 可获得 ${tier.items.length} 项内容：${tier.items.join('、')}。`,
        en: '',
      },
    };
  }
  if (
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
    !lines.includes(`${tier.items.length} items for $${tier.amount.toFixed(2)}`)
  )
    return;

  const evidence: Evidence[] = revise
    ? p.evidence.filter((e) => !['benefitSummary', 'observedLiveOn'].includes(e.field))
    : [...p.evidence];
  for (const field of ['startsOn', 'endsOn', 'startsAt', 'endsAt'])
    evidence.push({ field, quote: window, url });
  evidence.push(
    { field: 'priceAmount', quote: `Sale price: USD ${tier.amount}`, url },
    { field: 'benefitSummary', quote, url },
  );
  return { ...common, payload: { ...payload, deal }, evidence };
}

export const refreshBundles: Job = async (ctx) => {
  if (!ctx.ids?.length) throw new Error('explicit proposal IDs required');
  const revise = ctx.job === 'revise-pending';
  const deadline = ctx.job === 'refresh-deadlines';
  const kind = deadline ? 'update' : 'create';
  if (revise && !ctx.dryRun && (!ctx.config.auto.create || !ctx.config.auto.reject))
    throw new Error(
      'revise-pending requires AUTO_APPROVE_CREATE=true and AUTO_REJECT_ENABLED=true',
    );
  const rows = await ctx.db
    .select()
    .from(proposals)
    .where(
      and(
        inArray(proposals.id, ctx.ids),
        eq(proposals.status, 'pending'),
        eq(proposals.kind, kind),
      ),
    );
  ctx.stats.selected = rows.length;
  for (const p of rows) {
    ctx.signal.throwIfAborted();
    try {
      const url = p.payload?.deal.merchantUrl;
      if (
        !url ||
        (!deadline &&
          !official.test(url) &&
          !(revise && p.payload && isProgramPage(url, p.payload.product.name)))
      ) {
        bump(ctx.stats, 'unsupported');
        continue;
      }
      let page = await ctx.fetcher.page(url);
      const candidate = deadline
        ? supplementDeadline(p, page, new Date())
        : prepare(p, page, new Date(), revise);
      if (!candidate) {
        ctx.log(
          `#${p.id}: not eligible for automatic supplementation (${page.error ?? 'check merchant, tier and dates'})`,
        );
        bump(ctx.stats, 'unmatched');
        continue;
      }
      const gaps = missingMerchantEvidence(
        candidate.payload.deal,
        candidate.changes,
        candidate.evidence,
        page,
      );
      if (gaps.length || candidate.confidence < 0.8) {
        ctx.log(
          `#${p.id}: manual_review (confidence=${candidate.confidence}, missing=${gaps.join(',')})`,
        );
        bump(ctx.stats, 'incomplete');
        continue;
      }
      // Check pricing and the deadline against the sales page alone. Only the
      // licence and refund policy come from this separate, fixed merchant URL.
      if (deadline && url === 'https://yado.house/') {
        const helpUrl = 'https://yado.house/help';
        const help = await ctx.fetcher.page(helpUrl);
        const licence = 'One license works on two Macs.';
        const refund =
          'Within 14 days of buying, write to hi@yado.house from the email you paid with for a full refund, after which the key stops working.';
        if (
          help.error ||
          help.status !== 200 ||
          help.url !== helpUrl ||
          !help.text.includes(licence) ||
          !help.text.includes(refund) ||
          page.text.length + help.text.length + 100 > 40000
        ) {
          ctx.log(`#${p.id}: manual_review (missing licence or refund terms)`);
          bump(ctx.stats, 'incomplete');
          continue;
        }
        candidate.evidence.push(
          { field: 'plan', quote: licence, url: helpUrl },
          { field: 'cardNote', quote: refund, url: helpUrl },
        );
        const text = `${page.text}\n\nMerchant help: ${helpUrl}\n${help.text}`;
        page = { ...page, text, hash: sha256(text) };
      }
      const revised = !isDeepStrictEqual(candidate.payload, p.payload);
      if (revised) ctx.log(`#${p.id}: ${candidate.payload.deal.benefitSummary?.zh}`);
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
        !shouldExecute(kind, decision, ctx.config.auto)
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
          ['ended', 'upcoming'].includes(dealState(candidate.payload.deal, new Date()))
        )
          throw new Error('proposal changed or expired');
        const snapshotId = await saveSnapshot({ ...ctx, db: tx }, url, page);
        if (!snapshotId) throw new Error('missing refreshed snapshot');
        if (revised) {
          // AI approval must always publish the exact payload filed for independent review.
          const replacement = await fileProposal(tx, {
            ...candidate,
            kind: 'create',
            sourceRef: url,
            snapshotId,
            dedupeKey: `revision:${p.id}`,
            reason: `商家补证修订原提案 #${p.id}`,
            shadowDecision: decision,
          });
          if (!replacement) throw new Error('revision already exists');
          const published = await approveProposal(
            tx,
            replacement,
            undefined,
            decision.summary,
            'ai',
          );
          if (!published.dealId || published.conflict)
            throw new Error(published.conflict ?? 'approval failed');
          const summary = `已由补证提案 #${replacement} 发布为报价 #${published.dealId}`;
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
            throw new Error('revision conflict');
          return;
        }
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
