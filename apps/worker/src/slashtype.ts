import { calendarDay, type Deal, dealSchema, dealState } from '@deals/core';
import type { Evidence, proposals } from '@deals/db';
import { load } from 'cheerio';
import { z } from 'zod';
import type { AuditCandidate } from './audit.ts';
import { removeHiddenContent } from './evidence-blocks.ts';
import { extractPage, type Fetcher, type Page } from './fetcher.ts';
import { sha256 } from './util.ts';

const origin = 'https://slashtype.co';
const plan = 'Personal Lifetime';
export const freeUpgrade = (code: string) =>
  `Download the notarized Mac app above and start with a free library (20 snippets on 1 Mac, no credit card). Upgrade with code ${code} whenever you want unlimited snippets or sync across up to 5 computers.`;
export const freeEligibility = '免费版用户可使用优惠码升级。';
const campaign = z.object({
  deal: z.object({
    venue: z.string().regex(/^[a-z0-9-]+$/),
    code: z.string().regex(/^[A-Z0-9_-]{3,40}$/),
    couponId: z.string().regex(/^slashtype-partner-lifetime-\d{4}$/),
    amountOffCents: z.number().int().positive(),
    currency: z.literal('usd'),
    endsAt: z.iso.datetime(),
    endsLabel: z.string(),
    headline: z.string(),
    summary: z.string(),
  }),
  isActive: z.literal(true),
  lifetime: z.object({ amount: z.number().int().positive(), currency: z.literal('usd') }),
});

export const isSlashtypeCampaign = (url: string) =>
  /^https:\/\/slashtype\.co\/deal\/[a-z0-9-]+$/.test(url);

// Record the merchant's data fields separately from visible copy. Both come from
// one HTTP response. The annual Team price next to lifetime is never an input.
export function lifetimeRecord(d: Deal) {
  if (
    d.priceAmount == null ||
    d.originalAmount == null ||
    d.currency !== 'USD' ||
    !d.oneTime ||
    d.billing !== 'one_time' ||
    d.offerType !== 'lifetime' ||
    !d.code ||
    !d.endsAt
  )
    return null;
  return `Slashtype Flight: ${JSON.stringify({
    deal: {
      code: d.code,
      amountOffCents: Math.round((d.originalAmount - d.priceAmount) * 100),
      currency: 'usd',
      endsAt: d.endsAt,
    },
    isActive: true,
    lifetime: { amount: Math.round(d.originalAmount * 100), currency: 'usd' },
  })}`;
}

export async function slashtypeRevision(
  p: typeof proposals.$inferSelect,
  fetcher: Pick<Fetcher, 'raw'>,
  now: Date,
): Promise<{ page: Page; candidate: AuditCandidate } | undefined> {
  const { payload, auditInputs: a, confidence, sourceRef } = p;
  if (
    !payload ||
    !a ||
    !sourceRef ||
    !/^https:\/\/github\.com\/JS-banana\/deals\/issues\/[1-9]\d*$/.test(sourceRef) ||
    p.kind !== 'create' ||
    p.status !== 'pending' ||
    p.dealId !== null ||
    p.reviewNote ||
    !p.snapshotId ||
    p.changes.length ||
    p.shadowDecision?.action !== 'manual_review' ||
    a.sourceTrust ||
    a.related ||
    a.dropped ||
    a.dropPenaltyWaived ||
    confidence === null ||
    a.notes.length !== 1 ||
    a.notes[0] !== '商家域名尚未经独立确认' ||
    a.merchantPlan !== plan
  )
    return;
  const { product, deal: old } = payload;
  const url = old.merchantUrl;
  if (
    !isSlashtypeCampaign(url) ||
    a.merchantUrl !== url ||
    old.sourceUrl !== sourceRef ||
    product.slug !== 'slashtype' ||
    product.name !== 'Slashtype' ||
    product.website !== origin ||
    product.logoPath ||
    old.offerType !== 'lifetime' ||
    old.billing !== 'one_time' ||
    !old.oneTime ||
    !/^Personal Lifetime(?: 买断)?\s*·\s*最多 5 台电脑$/.test(old.plan.zh) ||
    old.noCode ||
    !old.code ||
    old.dateZone ||
    old.startsOn ||
    old.startsAt ||
    old.observedEndedAt ||
    dealState(old, now) === 'ended' ||
    !p.evidence.some((e) => e.url === url && e.field === 'plan' && e.quote.includes(plan))
  )
    return;

  const res = await fetcher.raw(url, {
    onlyOrigin: origin,
    accept: 'text/html',
    maxBytes: 2 * 1024 * 1024,
  });
  if (
    res.url !== url ||
    res.status !== 200 ||
    res.truncated ||
    !/^text\/html(?:;|$)/i.test(res.contentType)
  )
    return;
  const html = new TextDecoder('utf-8', { fatal: true }).decode(res.body);
  const $ = load(html);
  if ($('link[rel=canonical]').length !== 1 || $('link[rel=canonical]').attr('href') !== url)
    return;
  const scripts = $('script:not([src])')
    .toArray()
    .map((el) => $(el).text().trim())
    .filter((s) => s.includes('amountOffCents'));
  const script = scripts[0];
  const prefix = 'self.__next_f.push(';
  if (!script || scripts.length !== 1 || !script.startsWith(prefix) || !script.endsWith(')'))
    return;
  let props: unknown;
  try {
    // Read one complete Flight record as JSON. Never execute the script or resolve references.
    const chunk = JSON.parse(script.slice(prefix.length, -1));
    if (chunk?.[0] !== 1 || typeof chunk[1] !== 'string') return;
    const line = chunk[1].trim();
    if (!/^[0-9a-f]+:\[/.test(line) || line.split('"amountOffCents":').length !== 2) return;
    const root = JSON.parse(line.slice(line.indexOf(':') + 1));
    props = root?.[3]?.children?.[0]?.[3]?.children?.[1]?.[3];
  } catch {
    return;
  }
  const parsed = campaign.safeParse(props);
  if (!parsed.success) return;
  const { deal: promo, lifetime } = parsed.data;
  const { code, endsAt, endsLabel, summary } = promo;
  const original = lifetime.amount / 100;
  const price = (lifetime.amount - promo.amountOffCents) / 100;
  const percent = Math.round((100 * promo.amountOffCents) / lifetime.amount);
  const end = new Date(endsAt);
  const endsOn = calendarDay(end, 'America/Los_Angeles');
  if (
    url !== `${origin}/deal/${promo.venue}` ||
    price <= 0 ||
    end <= now ||
    endsLabel !==
      end.toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', dateStyle: 'long' }) ||
    code !== old.code ||
    endsOn !== old.endsOn ||
    (old.endsAt && Date.parse(old.endsAt) !== end.getTime()) ||
    (old.currency && old.currency !== 'USD') ||
    (old.priceAmount !== null && old.priceAmount !== price) ||
    (old.originalAmount !== null && old.originalAmount !== original) ||
    (old.discountPercent !== null && old.discountPercent !== percent) ||
    old.discountAmount !== null
  )
    return;

  removeHiddenContent($);
  const cta = `Get Personal Lifetime for $${price} (code applied)`;
  const button = $('button').filter((_, el) => $(el).text().trim().includes(plan));
  const discount = `${percent}% off with the code ${code}, through ${endsLabel}.`;
  const payment = `Pay once ($${price} instead of $${original}) and use as many snippets as you like on up to 5 computers. No subscription.`;
  const card = `$${price} $${original} once, for life (up to 5 Macs or PCs) Code ${code}`;
  const eligibility = freeUpgrade(code);
  const panel = button
    .parent()
    .parent()
    .find('*')
    .contents()
    .toArray()
    .flatMap((n) => (n.type === 'text' ? [n.data.trim()] : []))
    .filter(Boolean)
    .join(' ');
  const pageData = extractPage(html, url);
  if (
    button.length !== 1 ||
    button.is('[disabled],[aria-disabled="true"]') ||
    button.text().trim() !== cta ||
    !panel.includes(card) ||
    $('h1').length !== 1 ||
    $('h1').text().trim() !== promo.headline ||
    !promo.headline.includes(`Slashtype for life, $${price} once`) ||
    !$('p')
      .toArray()
      .some((el) => $(el).text().trim() === summary) ||
    !summary.startsWith(discount) ||
    !summary.endsWith(payment) ||
    !summary.includes('Mac or Windows PC') ||
    !pageData.text.split('\n').includes(eligibility) ||
    !$('p')
      .toArray()
      .some((el) => $(el).text().trim() === eligibility) ||
    !pageData.text.includes(cta) ||
    /sold out|sale has ended|no longer available/i.test(pageData.text)
  )
    return;

  const zh = (value: string) => ({ zh: value, en: '' });
  const checkedOn = calendarDay(now);
  const deal = dealSchema.parse({
    ...old,
    plan: zh('Personal Lifetime · 最多 5 台电脑'),
    priceAmount: price,
    originalAmount: original,
    currency: 'USD',
    discountPercent: percent,
    existingUsers: true,
    endsAt,
    checkedOn,
    observedLiveOn: checkedOn,
    verified: false,
    terms: zh(
      '可在最多 5 台 Mac 或 Windows 电脑上同步不限数量的文本片段。活动页购买按钮已应用优惠码。',
    ),
    eligibility: zh(freeEligibility),
    renewal: zh('一次性付款，无需续费。'),
    benefitSummary: null,
    estimatedValue: null,
    cardNote: null,
    howToClaim: null,
  });
  // Keep a projection of the parsed merchant record. Replay reconstructs the
  // same projection independently from the proposal and requires an exact match.
  const record = `Slashtype Flight: ${JSON.stringify({
    deal: {
      code: promo.code,
      amountOffCents: promo.amountOffCents,
      currency: promo.currency,
      endsAt: promo.endsAt,
    },
    isActive: parsed.data.isActive,
    lifetime,
  })}`;
  if (record !== lifetimeRecord(deal)) return;
  const text = `${pageData.text}\n${record}`;
  if (text.length > 40000) return;
  const cite = (quote: string, ...fields: string[]): Evidence[] =>
    fields.map((field) => ({ field, quote, url }));
  const evidence = [
    ...cite(cta, 'plan', 'terms'),
    ...cite(payment, 'priceAmount', 'originalAmount', 'billing', 'oneTime', 'renewal', 'terms'),
    ...cite(discount, 'code', 'discountPercent', 'endsOn'),
    ...cite(eligibility, 'eligibility', 'existingUsers'),
    ...cite(record, 'currency', 'endsAt', 'observedLiveOn'),
  ];
  return {
    page: {
      url,
      status: 200,
      title: pageData.title,
      icons: pageData.icons,
      error: null,
      text,
      hash: sha256(text),
    },
    candidate: {
      payload: {
        ...payload,
        product: {
          ...product,
          category: 'productivity',
          summary: zh('在 Mac 和 Windows 上输入快捷短语即可展开常用文本。'),
        },
        deal,
      },
      evidence,
      changes: [],
      confidence: Math.min(1, Math.round((confidence + 0.15) * 100) / 100),
      auditInputs: {
        merchantUrl: url,
        merchantPlan: plan,
        autonomous: true,
        dropped: 0,
        notes: [],
        upstreamText: a.upstreamText,
      },
    },
  };
}
