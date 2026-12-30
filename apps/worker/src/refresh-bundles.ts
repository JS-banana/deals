import { isDeepStrictEqual } from 'node:util';
import { calendarDay, currentEvent, dealSchema, dealState, eventPhase } from '@deals/core';
import {
  and,
  approveProposal,
  deals,
  type Evidence,
  eq,
  events as eventTable,
  fileProposal,
  inArray,
  listDeals,
  listEvents,
  or,
  products,
  proposals,
  rejectProposal,
  toDeal,
} from '@deals/db';
import { auditProposal, decideProposal, shouldExecute } from './audit.ts';
import { offerKeyFor, seasonalOffer } from './extract.ts';
import type { Page } from './fetcher.ts';
import { isProgramPage, matchesProgram, trialFacts } from './programs.ts';
import { type Job, saveSnapshot, today } from './runtime.ts';
import { isSlashtypeCampaign, slashtypeRevision } from './slashtype.ts';
import { tierQuote } from './storefront.ts';
import { translatePayload } from './translate.ts';
import { bump, errorMessage, sha256 } from './util.ts';
import { matchesTier, missingMerchantEvidence, prepaidTerms, statesOfferEnded } from './verify.ts';

const unconfirmed = '商家域名尚未经独立确认';
const lizhi = /^https:\/\/lizhi\.shop\/products\/[\w-]+$/;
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
    dates.length !== 1 ||
    end?.field !== 'endsOn' ||
    typeof end.before !== 'string'
  )
    return;
  if (
    url === 'https://xcloud.host/vps-hosting/' &&
    page.prepaid &&
    text.split('\n').includes(page.prepaid)
  ) {
    const d = payload.deal;
    const sale =
      /Premium NVMe at holiday prices on new servers until (\d{1,2}) Dec (20\d\d)\. Checkout shows what each server renews at\./.exec(
        text,
      );
    const term = prepaidTerms(d, page.prepaid);
    const check = changes.find((c) => c.field === 'checkedOn');
    if (
      !sale ||
      !term ||
      !check ||
      !d.endsOn ||
      d.endsAt ||
      end.after !== d.endsOn ||
      d.merchantUrl !== url ||
      !d.terms.zh.includes(`US$${term.monthly}`) ||
      text.split('\n').some((l) => l.length <= 240 && statesOfferEnded(l))
    )
      return;
    const endsOn = `${sale[2]}-12-${sale[1]?.padStart(2, '0')}`;
    if (
      endsOn <= d.endsOn ||
      endsOn < today() ||
      endsOn > calendarDay(new Date(now.getTime() + 90 * 86400000))
    )
      return;
    const terms = { zh: term.zh, en: '' };
    const deal = dealSchema.parse({ ...d, terms, endsOn, checkedOn: today() });
    const evidence = ['endsOn', 'eligibility', 'renewal'].map((field) => ({
      field,
      quote: sale[0],
      url,
    }));
    for (const field of ['terms', 'priceAmount'])
      evidence.push({ field, quote: page.prepaid, url });
    return {
      payload: { ...payload, deal },
      evidence,
      changes: [
        { ...end, after: endsOn },
        { ...check, after: deal.checkedOn },
        { field: 'terms', before: d.terms, after: terms },
      ],
      confidence,
      auditInputs,
    };
  }
  if (!oneTimePrice || !text.split('\n').includes(oneTimePrice)) return;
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

// Stock, price and variant must come from a single fetched SKU. A historical
// lead selects the variant, but is never evidence for its current price.
function supplementLizhi(p: typeof proposals.$inferSelect, page: Page, now: Date) {
  const { payload, auditInputs, confidence } = p;
  const { url, text, lizhi: shop } = page;
  if (
    !payload ||
    !shop ||
    !auditInputs ||
    confidence === null ||
    !p.snapshotId ||
    p.reviewNote ||
    p.dealId !== null ||
    p.changes.length ||
    p.shadowDecision?.action !== 'manual_review' ||
    auditInputs.sourceTrust ||
    auditInputs.dropped ||
    !auditInputs.notes.includes(unconfirmed) ||
    new Set(auditInputs.notes).size !== auditInputs.notes.length ||
    auditInputs.notes.some((n) => n !== unconfirmed && n !== '商家未明确标识该方案') ||
    !lizhi.test(url) ||
    page.error ||
    page.status !== 200 ||
    url !== p.sourceRef ||
    url !== auditInputs.merchantUrl
  )
    return;
  const { product, deal } = payload;
  const name = product.name.replace(/ for Mac$/, '');
  if (
    deal.merchantUrl !== url ||
    deal.sourceUrl !== url ||
    !page.title?.startsWith(`${name} - `) ||
    deal.currency !== 'CNY' ||
    !deal.endsAt ||
    !deal.endsOn ||
    dealState(deal, now) === 'ended' ||
    dealState(deal, now) === 'upcoming' ||
    /已售罄|已下架|拼车|共享账号/.test(text) ||
    text.split('\n').some((l) => l.length <= 240 && statesOfferEnded(l))
  )
    return;
  const limit = `限购 ${shop.limit} 件`;
  if (
    !deal.terms.zh.includes(limit) ||
    !deal.eligibility?.zh.includes(limit) ||
    !text.includes(limit) ||
    [...text.matchAll(/限购\s*(\d+)\s*件/g)].some((m) => Number(m[1]) !== shop.limit)
  )
    return;
  const spec = /可选规格『([^』]+)』/
    .exec(auditInputs.upstreamText)?.[1]
    ?.replace(/（\d+ 台）$/, '');
  if (
    !spec?.split('/').every((part) => {
      const token = part.replace(/^版本 /, '');
      const start = deal.plan.zh.indexOf(token);
      return start >= 0 && (!/^\d/.test(token) || !/\d/.test(deal.plan.zh[start - 1] ?? ''));
    })
  )
    return;
  const rows = shop.prices
    .split('\n')
    .slice(1)
    .map((line) => /^SKU \d+ (.+?)：(.+)$/.exec(line))
    .filter((row) => row?.[1]?.replaceAll(' / ', '/') === spec);
  const sku = rows[0];
  const amounts =
    /^售价 CNY ([\d.]+)，原价 CNY ([\d.]+) \(is_selling=true, sku_store_num=(?:-1|[1-9]\d*)\)$/.exec(
      sku?.[2] ?? '',
    );
  if (
    rows.length !== 1 ||
    !sku ||
    !amounts ||
    Number(amounts[1]) !== deal.priceAmount ||
    Number(amounts[2]) !== deal.originalAmount ||
    !text.includes(sku[0]) ||
    !text.includes(shop.deadline)
  )
    return;
  const evidence = p.evidence.filter(
    (e) =>
      !['priceAmount', 'originalAmount', 'endsOn', 'endsAt', 'dateZone', 'merchantPlan'].includes(
        e.field,
      ),
  );
  for (const field of ['priceAmount', 'originalAmount', 'merchantPlan'])
    evidence.push({ field, quote: sku[0], url });
  for (const field of ['endsOn', 'endsAt', 'dateZone'])
    evidence.push({ field, quote: shop.deadline, url });
  // A legacy marketplace homepage is not the publisher website.
  const clean =
    product.website === 'https://lizhi.shop'
      ? { ...payload, product: { ...product, website: null } }
      : payload;
  return {
    payload: clean,
    changes: p.changes,
    evidence,
    confidence: Math.min(1, Math.round((confidence + 0.15 * auditInputs.notes.length) * 100) / 100),
    auditInputs: { ...auditInputs, notes: [] },
  };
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
  const renew = ctx.job === 'refresh-renewals';
  const kind = deadline ? 'update' : 'create';
  const published = renew ? await listDeals(ctx.db) : [];
  const events = renew ? await listEvents(ctx.db) : [];
  const season = currentEvent(events, new Date());
  if ((renew || revise) && !ctx.dryRun && (!ctx.config.auto.create || !ctx.config.auto.reject))
    throw new Error(`${ctx.job} requires AUTO_APPROVE_CREATE=true and AUTO_REJECT_ENABLED=true`);
  const rows = await ctx.db
    .select()
    .from(proposals)
    .where(
      and(
        inArray(proposals.id, ctx.ids),
        eq(proposals.status, 'pending'),
        eq(proposals.kind, renew ? 'update' : kind),
      ),
    );
  ctx.stats.selected = rows.length;
  for (const p of rows) {
    ctx.signal.throwIfAborted();
    try {
      const old = published.find((d) => d.id === p.dealId);
      if (
        renew &&
        (!season ||
          !old ||
          !p.payload ||
          p.reviewNote ||
          !p.snapshotId ||
          !p.auditInputs ||
          p.payload.event !== old.event.slug ||
          !p.payload.deal.endsOn ||
          !old.endsOn ||
          p.payload.deal.endsOn <= old.endsOn ||
          dealState(p.payload.deal, new Date()) === 'ended' ||
          p.shadowDecision?.action !== 'manual_review' ||
          p.payload.product.slug !== old.product.slug ||
          old.merchantUrl !== p.payload.deal.merchantUrl ||
          old.offerKey !== p.payload.deal.offerKey ||
          !p.changes.some(
            (c) =>
              c.field === 'endsOn' && c.before === old.endsOn && c.after === p.payload?.deal.endsOn,
          ) ||
          !events.some((e) => e.id === old.event.id && eventPhase(e, new Date()) === 'ended') ||
          dealState(old, new Date()) !== 'ended' ||
          published.some(
            (d) =>
              (d.product.id === old.product.id || d.merchantUrl === old.merchantUrl) &&
              (d.event.id === season.id || dealState(d, new Date()) !== 'ended'),
          ))
      ) {
        ctx.log(`#${p.id}: not eligible or already covered`);
        bump(ctx.stats, 'unsupported');
        continue;
      }
      const url = p.payload?.deal.merchantUrl;
      const maker = revise && ctx.config.agentAutonomousReview && url && isSlashtypeCampaign(url);
      if (
        !url ||
        (!maker &&
          !deadline &&
          !renew &&
          !official.test(url) &&
          !(revise && p.payload && (lizhi.test(url) || isProgramPage(url, p.payload.product.name))))
      ) {
        bump(ctx.stats, 'unsupported');
        continue;
      }
      const revision = maker ? await slashtypeRevision(p, ctx.fetcher, new Date()) : undefined;
      if (
        maker &&
        (!revision ||
          revision.candidate.payload.deal.offerKey !==
            offerKeyFor(
              revision.candidate.payload.deal,
              revision.candidate.auditInputs.merchantPlan,
            ))
      ) {
        ctx.log(`#${p.id}: merchant campaign or SKU not confirmed`);
        bump(ctx.stats, 'unmatched');
        continue;
      }
      let page = revision?.page ?? (await ctx.fetcher.page(url));
      const candidate =
        revision?.candidate ??
        (renew && old && season
          ? await seasonalOffer(ctx, old, season.slug, page)
          : deadline
            ? supplementDeadline(p, page, new Date())
            : revise && lizhi.test(url)
              ? supplementLizhi(p, page, new Date())
              : prepare(p, page, new Date(), revise));
      if (!candidate) {
        ctx.log(
          `#${p.id}: not eligible for automatic supplementation (${page.error ?? 'check merchant, tier and dates'})`,
        );
        bump(ctx.stats, 'unmatched');
        continue;
      }
      if (revision || renew || (deadline && !isDeepStrictEqual(candidate.payload, p.payload)))
        ctx.log(`#${p.id}: ${JSON.stringify(candidate.payload.deal)}`);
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
      if (revision && !ctx.dryRun && !ctx.config.auto.shadowOnly) {
        const { product, deal } = candidate.payload;
        Object.assign(candidate.payload, await translatePayload(ctx, product, deal));
      }
      const revised = !isDeepStrictEqual(candidate.payload, p.payload);
      if (!renew && revised)
        ctx.log(
          `#${p.id}: ${candidate.payload.deal.benefitSummary?.zh ?? candidate.payload.product.name}`,
        );
      if (revised && deadline && !ctx.dryRun && !ctx.config.auto.reject)
        throw new Error('revised update requires AUTO_REJECT_ENABLED=true');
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
        if (renew && old && season) {
          await tx.select().from(products).where(eq(products.id, old.product.id)).for('update');
          const [target] = await tx.select().from(deals).where(eq(deals.id, old.id)).for('update');
          const [exists] = await tx
            .select({ id: deals.id })
            .from(deals)
            .where(
              and(
                or(eq(deals.productId, old.product.id), eq(deals.merchantUrl, old.merchantUrl)),
                eq(deals.eventId, season.id),
              ),
            );
          if (
            target?.status !== 'published' ||
            target.productId !== old.product.id ||
            target.eventId !== old.event.id ||
            !isDeepStrictEqual(toDeal(target), dealSchema.parse(old)) ||
            exists ||
            eventPhase(season, new Date()) !== 'live'
          )
            throw new Error('renewal changed or already covered');
        }
        if (revision) {
          const [event] = await tx
            .select()
            .from(eventTable)
            .where(eq(eventTable.slug, candidate.payload.event))
            .for('share');
          if (!event || eventPhase(event, new Date()) !== 'live')
            throw new Error('inactive campaign');
          const [existing] = await tx
            .select({ id: deals.id })
            .from(deals)
            .innerJoin(products, eq(products.id, deals.productId))
            .where(
              and(
                eq(deals.eventId, event.id),
                or(eq(products.slug, candidate.payload.product.slug), eq(deals.merchantUrl, url)),
              ),
            )
            .limit(1);
          if (existing) throw new Error('campaign already covered');
        }
        const snapshotId = await saveSnapshot({ ...ctx, db: tx }, page.url, page);
        if (!snapshotId) throw new Error('missing refreshed snapshot');
        if (revised) {
          // AI approval must always publish the exact payload filed for independent review.
          const replacement = await fileProposal(tx, {
            ...candidate,
            kind,
            ...(deadline ? { dealId: p.dealId } : {}),
            sourceRef: revision ? p.sourceRef : page.url,
            snapshotId,
            dedupeKey: renew
              ? `create:${candidate.payload.event}:${candidate.payload.product.slug}:${candidate.payload.deal.offerKey}`
              : `revision:${p.id}`,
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
