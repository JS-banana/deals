import { type Deal, dealSchema } from '@deals/core';
import type { Evidence } from '@deals/db';
import { describe, expect, it } from 'vitest';
import { recoverCardEvidence, relatedCoverage } from './agent-evidence.ts';
import { type AuditCandidate, type AuditResult, decideProposal, shouldExecute } from './audit.ts';
import { replayMetrics } from './audit-eval.ts';
import { readBlocks } from './evidence-blocks.ts';
import { extractPage } from './fetcher.ts';
import samples from './fixtures/deals-36.json' with { type: 'json' };
import { isProgramPage, matchesProgram, trialFacts } from './programs.ts';
import {
  AUDIT_SYSTEM,
  auditUser,
  DEAL_SCOPE,
  EXTRACT_SYSTEM,
  extractSystem,
  RECHECK_SYSTEM,
  reviewSystem,
  reviseSystem,
  translateSystem,
} from './prompts.ts';
import { loadConfig } from './runtime.ts';
import { sha256 } from './util.ts';
import { hasLabel, matchesTier, missingMerchantEvidence, verifyEvidence } from './verify.ts';

function merchantGaps(item: AuditCandidate, text: string) {
  return missingMerchantEvidence(item.payload.deal, item.changes, item.evidence, {
    url: item.auditInputs.merchantUrl,
    text,
  });
}

const policy = loadConfig({}).auto;
const merchant = 'https://shop.example/sale';
const upstream = 'https://community.example/item';
const evidence: Evidence[] = [
  { field: 'priceAmount', quote: 'Pro now USD 19', url: merchant },
  { field: 'originalAmount', quote: 'regular USD 29', url: merchant },
  { field: 'discountPercent', quote: '34% off', url: merchant },
  { field: 'discountAmount', quote: 'save 10 USD', url: merchant },
  { field: 'code', quote: 'enter SAVE20', url: merchant },
  { field: 'endsOn', quote: 'Ends December 1, 2026', url: merchant },
];
const page = evidence.map((e) => e.quote).join('\n');
const candidate: AuditCandidate = {
  auditInputs: { merchantUrl: merchant, upstreamText: 'Pro USD 300', dropped: 0, notes: [] },
  evidence,
  changes: [],
  confidence: 0.8,
  payload: {
    product: {
      slug: 'pro',
      name: 'Pro',
      website: merchant,
      logoPath: null,
      category: 'ai',
      summary: { zh: '工具', en: '' },
    },
    event: 'evergreen',
    deal: {
      plan: { zh: '专业版', en: '' },
      priceAmount: 19,
      originalAmount: 29,
      currency: 'USD',
      billing: 'other',
      discountPercent: 34,
      discountAmount: 10,
      code: 'SAVE20',
      noCode: false,
      startsOn: null,
      endsOn: '2026-12-01',
      startsAt: null,
      endsAt: null,
      dateZone: null,
      observedLiveOn: null,
      offerKey: 'default',
      offerType: 'discount',
      estimatedValue: null,
      benefitSummary: null,
      howToClaim: null,
      observedEndedAt: null,
      oneTime: false,
      existingUsers: false,
      terms: { zh: '条款', en: '' },
      renewal: null,
      eligibility: null,
      cardNote: null,
      merchantUrl: merchant,
      sourceUrl: upstream,
      verified: false,
      checkedOn: '2026-11-20',
    },
  },
};
const audit: AuditResult = {
  verdict: 'approve',
  score: 85,
  dims: { accuracy: 99, billingAndTerms: 99, relevance: 90, copyQuality: 90 },
  issues: [],
  summary: '核验通过',
};
const decide = (result: AuditResult | null, item = candidate, text = page) =>
  decideProposal(item, text, result, policy);

describe('commercial facts survive even an overconfident reviewer', () => {
  it.each([
    ['contradictory saving', { discountPercent: 20 }, 'discountPercent', '20% off'],
    ['amount in another tier', { plan: { zh: 'Pro', en: '' } }, 'priceAmount', 'Team now USD 19'],
    ['new customers only', { existingUsers: true }, 'existingUsers', 'New customers only.'],
    ['annual vs monthly', { billing: 'year' }, 'billing', 'Billed monthly'],
    [
      'annual price from monthly equivalent',
      { billing: 'first_year' },
      'priceAmount',
      'Pro now USD 19/mo billed annually',
    ],
    [
      'renewing one-time payment',
      { billing: 'month', oneTime: true },
      'billing',
      'Monthly subscription',
    ],
    ['code required', { noCode: true, code: null }, 'noCode', 'Coupon code required.'],
  ] as const)('holds %s', (_, patch, field, quote) => {
    const item: AuditCandidate = {
      ...candidate,
      payload: { ...candidate.payload, deal: { ...candidate.payload.deal, ...patch } },
      evidence: [...evidence.filter((e) => e.field !== field), { field, quote, url: merchant }],
    };
    const text = [page, quote].join('\n');
    if (field === 'priceAmount') expect(merchantGaps(item, text)).toContain(field);
    expect(decide(audit, item, text).action).toBe('manual_review');
  });
  it.each([
    ['billing', { billing: 'one_time' }, 'New Year sale price $19, paid once'],
    ['oneTime', { oneTime: true }, 'A license for life. No subscription.'],
    [
      'existingUsers',
      { existingUsers: true },
      'Upgrade by paying the difference from your current plan.',
    ],
    [
      'existingUsers',
      { existingUsers: true },
      'The discount can be used for purchasing additional seats and upgrades but not for extensions.',
    ],
    ['noCode', { noCode: true, code: null }, 'Coupon code: Auto-applied'],
  ] as const)('keeps unambiguous merchant confirmations of %s', (field, patch, quote) => {
    const item: AuditCandidate = {
      ...candidate,
      payload: { ...candidate.payload, deal: { ...candidate.payload.deal, ...patch } },
      evidence: [...evidence, { field, quote, url: merchant }],
    };
    expect(merchantGaps(item, [page, quote].join('\n'))).not.toContain(field);
  });

  it('does not approve a deadline from a different local calendar day', () => {
    const end = '2026-12-01T23:59:00-08:00';
    const more = [
      { field: 'dateZone', url: merchant, quote: 'UTC' },
      { field: 'endsAt', url: merchant, quote: `Ends ${end}` },
    ];
    const item = {
      ...candidate,
      payload: {
        ...candidate.payload,
        deal: { ...candidate.payload.deal, dateZone: 'UTC', endsAt: end },
      },
      evidence: [...candidate.evidence, ...more],
    };
    const outcome = decide(audit, item, [page, ...more.map((e) => e.quote)].join('\n'));
    expect(outcome.action).toBe('manual_review');
    expect(outcome.issues).toContain('截止日期与商家当地时刻不一致');
  });
  it('holds a standard sale with an explicit end notice', () => {
    expect(decide(audit, candidate, `${page}\nThis offer has ended.`).action).toBe('manual_review');
  });
});

describe('merchant field evidence', () => {
  it('verifies a dated one-time sale and post-sale price without turning renewal into original price', () => {
    const price = '$20.30one-time, solo or per team seat, until 4 Jan; then $29';
    const duration = 'From 2 Dec 2026 until the end of 4 Jan 2027, Pacific time.';
    const claims = ['priceAmount', 'originalAmount', 'endsOn'].map((field) => ({
      field,
      quote: field === 'endsOn' ? duration : price,
      url: merchant,
    }));
    const deal = {
      ...candidate.payload.deal,
      billing: 'one_time' as const,
      oneTime: true,
      endsOn: '2027-01-04',
      priceAmount: 20.3,
      originalAmount: 29,
    };
    const check = (text: string, d: Deal = deal) =>
      missingMerchantEvidence(d, [], claims, {
        url: merchant,
        text: [text, duration].join('\n'),
      }).filter((f) => claims.some((c) => c.field === f));
    expect(check(price)).toEqual([]);
    expect(check(`${price}9`)).toContain('originalAmount');
    expect(check(`${price}/mo`)).toContain('originalAmount');
    expect(check(`CAD ${price}`)).toContain('originalAmount');
    expect(check(price, { ...deal, endsOn: '2027-02-04' })).toContain('priceAmount');
    expect(check(price, { ...deal, billing: 'month' })).toContain('originalAmount');
  });

  it('keeps every positive extraction example consistent with merchant verification', () => {
    const examples = [...EXTRACT_SYSTEM.matchAll(/PAGE: ([^\n]+)\nOUTPUT:\n([^\n]+)/g)];
    expect(examples.length).toBeGreaterThan(0);
    for (const [, text, raw] of examples) {
      const { deal, evidence: quotes } = JSON.parse(raw ?? '{}');
      expect(hasLabel(deal.merchantPlan, deal.plan)).toBe(true);
      expect(
        missingMerchantEvidence(
          deal,
          [],
          quotes.map((e: Evidence) => ({ ...e, url: merchant })),
          { url: merchant, text: text ?? '' },
        ),
      ).toEqual([]);
    }
  });

  it('binds Lizhi UTC countdown, local calendar date and display zone to one instant', () => {
    const url = 'https://lizhi.shop/products/tool';
    const quote = '活动倒计时截止：2026-12-25T15:59:59.000Z (Unix 1798214399)';
    const fields = ['endsOn', 'endsAt', 'dateZone'];
    const deal = {
      ...candidate.payload.deal,
      merchantUrl: url,
      endsAt: '2026-12-25T23:59:59+08:00',
      endsOn: '2026-12-25',
      dateZone: 'Asia/Shanghai',
    };
    const missing = (d: Deal, q: string) =>
      missingMerchantEvidence(
        d,
        [],
        fields.map((field) => ({ url, field, quote: q })),
        { url, text: q },
      ).filter((f) => fields.includes(f));
    expect(missing(deal, quote)).toEqual([]);
    expect(missing(deal, quote.replace('1798214399', '1798214398'))).toHaveLength(3);
    expect(missing({ ...deal, endsOn: '2026-12-26' }, quote)).toHaveLength(3);
    expect(missing({ ...deal, dateZone: 'UTC' }, quote)).toHaveLength(3);
  });

  it('checks the requested Wins tier and Etona first-year price in context', () => {
    const wins =
      '40% OFF\nChristmas Offer\nEnds December 31, 2026\nWins Single\n$19.99 $11.99\nWins Pro\n$39.99 $23.99';
    const fields = ['priceAmount', 'originalAmount'];
    const gaps = (d: Deal, q: string) =>
      missingMerchantEvidence(
        d,
        [],
        fields.map((field) => ({ url: d.merchantUrl, field, quote: q })),
        { url: d.merchantUrl, text: q },
      ).filter((f) => fields.includes(f));
    const deal = {
      ...candidate.payload.deal,
      merchantUrl: 'https://wins.cool/',
      plan: { zh: 'Pro 买断', en: '' },
      discountPercent: 40,
      priceAmount: 23.99,
      originalAmount: 39.99,
    };
    expect(gaps(deal, wins)).toEqual([]);
    expect(gaps({ ...deal, priceAmount: 11.99, originalAmount: 19.99 }, wins)).toHaveLength(2);
    const first: Deal = {
      ...deal,
      merchantUrl: 'https://etona.app/',
      billing: 'first_year',
      priceAmount: 29.99,
      originalAmount: 49.99,
    };
    const q = 'Etona Pro’s first year is $29.99 instead of $49.99';
    expect(gaps(first, q)).toEqual([]);
    expect(gaps({ ...first, priceAmount: 19.99 }, q)).toHaveLength(2);
  });

  it('requires a matching official student plan, duration, discount and exclusions', () => {
    const offer = '6 months of Tower Pro, free';
    const text = [
      offer,
      'Currently enrolled at an accredited college or university',
      'Not eligible: high school or secondary school students.',
    ].join('\n');
    const tower: Deal = {
      ...candidate.payload.deal,
      merchantUrl: 'https://www.git-tower.com/education',
      offerType: 'free_trial',
      eligibility: { zh: '在读学生', en: '' },
      plan: { zh: 'Pro 免费试用 · 6 个月', en: '' },
      benefitSummary: { zh: '经认证的学院或大学在读学生可免费使用 Tower Pro 6 个月。', en: '' },
    };
    expect(isProgramPage(tower.merchantUrl, 'Tower Pro')).toBe(true);
    expect(isProgramPage(tower.merchantUrl, 'Other')).toBe(false);
    expect(isProgramPage(`${tower.merchantUrl}/redirect`, 'Tower Pro')).toBe(false);
    expect(matchesProgram(tower, text, offer)).toBe(true);
    expect(matchesProgram(tower, offer, offer)).toBe(false);
    expect(
      matchesProgram(tower, text.replace('6 months', '3 months'), '3 months of Tower Pro, free'),
    ).toBe(false);
    const pro: Deal = {
      ...tower,
      merchantUrl: 'https://www.raycast.com/pro',
      offerType: 'discount',
      discountPercent: 50,
      code: null,
      benefitSummary: null,
      plan: { zh: 'Pro · 学生优惠', en: '' },
    };
    const quote = 'Yes, Raycast offers a Pro plan 50% discount to verified students.';
    const page = `${quote} This only applies to the Raycast Pro plan, and not the Advanced AI add-on.`;
    expect(matchesProgram(pro, page, quote)).toBe(true);
    expect(matchesProgram(pro, quote, quote)).toBe(false);
    expect(matchesProgram({ ...pro, discountPercent: 5 }, page, quote)).toBe(false);
  });

  it('does not mix startup tiers or change credit amounts or validity periods', () => {
    const offer =
      "Pre-Seed or Seed stage with up to $5M in external funding\nNew customers only\nDuring Year One, you'll receive:\nFree Ultimate license for a year (SaaS or self-managed) up to 20 seats";
    const gitlab: Deal = {
      ...candidate.payload.deal,
      merchantUrl: 'https://about.gitlab.com/solutions/startups/',
      offerType: 'free_trial',
      plan: { zh: 'Ultimate 首年免费 · 最多 20 席', en: '' },
      eligibility: { zh: '外部融资不超过 $5M', en: '' },
      benefitSummary: { zh: '符合融资条件的新客户可免费使用 Ultimate 一年，最多 20 席。', en: '' },
    };
    expect(matchesProgram(gitlab, `\n${offer}\n`, offer)).toBe(true);
    for (const changed of [
      offer.replace('20 seats', '10 seats'),
      offer.replace('Year One', 'Year Two'),
      offer.replace('$5M', '$15M'),
    ])
      expect(matchesProgram(gitlab, `\n${changed}\n`, changed)).toBe(false);
    const github: Deal = {
      ...gitlab,
      merchantUrl: 'https://github.com/enterprise/startups',
      offerType: 'free_credit',
      plan: { zh: '初创企业额度 · 最长 12 个月', en: '' },
      benefitSummary: {
        zh: '符合条件的初创企业可获最高 $10,000 平台额度，有效期最长 12 个月。',
        en: '',
      },
    };
    const quote =
      'Eligible startups receive $10,000 in GitHub credits to use across the full GitHub Enterprise platform for up to 12 months.';
    const check = (q: string) =>
      matchesProgram(
        github,
        `${q}\nApply through a GitHub for Startups partner and be up and running in minutes.`,
        q,
      );
    expect(check(quote)).toBe(true);
    expect(check(quote.replace('$10,000', '$1,000'))).toBe(false);
    expect(check(quote.replace('12 months', '2 months'))).toBe(false);
  });

  it('binds trial duration, existing accounts and eligibility to the same official page', () => {
    const url = 'https://www.notion.com/startups';
    const offer = '3 months free with Notion AI included';
    const account =
      'For non-paying Notion customers with under 100 employees, a valid business website, and a company domain email address.';
    const text = ['Business plan with Notion AI included', offer, account].join('\n');
    const deal: Deal = {
      ...candidate.payload.deal,
      offerType: 'free_trial',
      existingUsers: true,
      merchantUrl: url,
      plan: { zh: 'Business · 免费试用 3 个月', en: '' },
    };
    const facts = trialFacts(deal, text);
    expect(facts?.summary).toContain('3 个月');
    for (const bad of [
      offer,
      `${offer}\nSign in`,
      `${offer}\n6 months free with Notion AI included\n${account}`,
      text.replace('3 months', '13 months'),
      `${text}\n${text}`,
    ]) {
      expect(trialFacts(deal, bad)).toBeUndefined();
    }
    expect(trialFacts({ ...deal, merchantUrl: `${url}.fake` }, text)).toBeUndefined();
    const gaps = (zh: string, quote: string) =>
      missingMerchantEvidence(
        { ...deal, benefitSummary: { zh, en: '' } },
        [],
        [
          { field: 'benefitSummary', quote: offer, url },
          { field: 'existingUsers', quote, url },
        ],
        { url, text },
      );
    expect(gaps(facts?.summary ?? '', account)).not.toContain('benefitSummary');
    expect(gaps('无限期免费', account)).toContain('benefitSummary');
    expect(gaps(facts?.summary ?? '', offer)).toContain('existingUsers');
  });

  it('requires the entire tier, currency and exact sale price rather than a subset or MSRP', () => {
    const deal = {
      ...candidate.payload.deal,
      priceAmount: 5,
      benefitSummary: { zh: '支付 $5 可获得 2 项内容：Book A 和 Book B。', en: '' },
    };
    const quote = 'Humble Bundle | Sale price: USD 5 | 2 items: ["Book A","Book B"]';
    expect(matchesTier(deal, quote)).toBe(true);
    const books = {
      ...deal,
      benefitSummary: { zh: '$5 包含 2 本电子书：《Book A》《Book B》。', en: '' },
    };
    expect(matchesTier(books, quote)).toBe(true);
    expect(matchesTier(books, quote.replace('Book B', 'Book C'))).toBe(false);
    expect(
      matchesTier(
        { ...books, benefitSummary: { zh: '支付 $5，获得 1 本《Book A》。', en: '' } },
        quote,
      ),
    ).toBe(false);
    for (const wrong of ['USD 50', 'CAD 5', 'MSRP USD 5'])
      expect(matchesTier(deal, quote.replace('Sale price: USD 5', wrong))).toBe(false);
    expect(matchesTier(deal, quote.replace('USD 5', 'USD 50'))).toBe(false);
    expect(matchesTier(deal, quote.replace('Book B', 'Book C'))).toBe(false);
    expect(matchesTier(deal, quote.replace('2 items', '3 items'))).toBe(false);
    expect(matchesTier({ ...deal, currency: 'CAD' }, quote)).toBe(false);
    expect(
      matchesTier(
        { ...deal, benefitSummary: { zh: '支付 $5 可获得 3 项内容：Book A 和 Book B。', en: '' } },
        quote,
      ),
    ).toBe(false);
  });
  it('matches the type, value, unit, source and deadline for every populated quote field', () => {
    expect(merchantGaps(candidate, page)).toEqual([]);
    for (const { field } of evidence) {
      const communityOnly = {
        ...candidate,
        evidence: evidence.map((e) => (e.field === field ? { ...e, url: upstream } : e)),
      };
      expect(merchantGaps(communityOnly, page)).toEqual([field]);
      expect(decide(audit, communityOnly).action).toBe('manual_review');
    }
  });
  it.each([
    ['priceAmount', '30-day trial, 19 seats for EUR 19'],
    ['priceAmount', '19 seats for USD 12'],
    ['priceAmount', 'USD 119'],
    ['originalAmount', 'regular EUR 29'],
    ['discountPercent', '20 seats for 5% off'],
    ['discountPercent', 'VAT 20%'],
    ['discountAmount', 'save USD 100'],
    ['code', 'enter SAVE200'],
    ['code', 'enter Save20'],
    ['endsOn', 'Ends December 10, 2026'],
    ['endsOn', 'Sale starts December 1, 2026'],
    ['endsOn', 'Sale starts December 1, 2026 and ends December 31, 2026'],
  ])('a matching quote cannot certify an unrelated or incorrect %s', (field, quote) => {
    const quotes = evidence.map((e) => (e.field === field ? { ...e, quote } : e));
    const item = { ...candidate, evidence: quotes };
    expect(merchantGaps(item, quotes.map((e) => e.quote).join('\n'))).toContain(field);
  });
  it('binds regular and sale prices in the same quote to their respective roles', () => {
    const quote = 'Regular price USD 50. Sale price USD 29.';
    const item = {
      ...candidate,
      evidence: [
        ...candidate.evidence.filter((e) => !['priceAmount', 'originalAmount'].includes(e.field)),
        ...['priceAmount', 'originalAmount'].map((field) => ({ field, quote, url: merchant })),
      ],
      payload: {
        ...candidate.payload,
        deal: { ...candidate.payload.deal, priceAmount: 29, originalAmount: 50 },
      },
    };
    const text = `${page}\n${quote}`;
    expect(merchantGaps(item, text)).toEqual([]);
    expect(
      merchantGaps(
        { ...item, payload: { ...item.payload, deal: { ...item.payload.deal, priceAmount: 50 } } },
        text,
      ),
    ).toContain('priceAmount');
  });
  it('requires the merchant timezone and current availability when publishing an observed start', () => {
    const item = {
      ...candidate,
      payload: {
        ...candidate.payload,
        deal: {
          ...candidate.payload.deal,
          dateZone: 'Pacific/Honolulu',
          observedLiveOn: '2026-11-20',
        },
      },
    };
    expect(merchantGaps(item, page).sort()).toEqual(['dateZone', 'observedLiveOn']);
  });
  it.each([
    'This offer is not over.',
    'Over 50 apps included.',
    'If this offer has ended, contact us.',
  ])('holds ambiguous end evidence: %s', (quote) => {
    const item = {
      ...candidate,
      changes: [{ field: 'observedEndedAt', before: null, after: '2026-12-01T00:00:00Z' }],
      evidence: [...evidence, { field: 'observedEndedAt', quote, url: merchant }],
    };
    expect(merchantGaps(item, `${page}\n${quote}`)).toContain('observedEndedAt');
  });
  it('accepts only an archived Humble end panel for a status-only observation', () => {
    const url = 'https://www.humblebundle.com/software/tools';
    const quote = 'Offer Ended October 15, 2024 - December 3, 2024';
    const after = '2024-12-06T00:00:00.000Z';
    const deal: Deal = {
      ...candidate.payload.deal,
      merchantUrl: url,
      offerType: 'bundle',
      observedEndedAt: after,
    };
    const changes = [{ field: 'observedEndedAt', before: null, after }];
    const check = (text: string, extra = false) =>
      missingMerchantEvidence(
        deal,
        extra ? [...changes, { field: 'priceAmount', before: 30, after: 19 }] : changes,
        [{ field: 'observedEndedAt', url, quote }],
        { url, text },
      );
    expect(check(quote)).toEqual([]);
    expect(check(quote, true)).toContain('priceAmount');
    expect(check(`${quote}\nAdd to Cart`)).toContain('priceAmount');
    expect(check(`If ${quote}`)).toContain('priceAmount');
    expect(check(quote.replace('2024', '2027'))).toContain('observedEndedAt');
  });

  it('checks the exact student grant against the Microsoft account, term and value', () => {
    const url = 'https://azure.microsoft.com/en-us/free/students/';
    const quote = '$ 100 credit\nto use on Azure services within 12 months';
    const text = [
      quote,
      'Available only to full-time university students*',
      'There is a limit of one account per person.',
      'Free (no credit card required) with a $100 credit, which can be used within 12 months on most Azure products.',
    ].join('\n');
    const deal: Deal = {
      ...candidate.payload.deal,
      merchantUrl: url,
      offerType: 'free_credit',
      oneTime: false,
      estimatedValue: 100,
      eligibility: { zh: '全日制大学生', en: '' },
      plan: { zh: '学生额度 · 12 个月 · 每人 1 个账户', en: '' },
      benefitSummary: { zh: '全日制大学生可获得 $100 云服务额度，须在 12 个月内使用。', en: '' },
    };
    expect(matchesProgram(deal, text, quote)).toBe(true);
    expect(matchesProgram(deal, text.replace('full-time', 'part-time'), quote)).toBe(false);
    expect(matchesProgram({ ...deal, estimatedValue: 200 }, text, quote)).toBe(false);
  });

  it('keeps the Mac Toolkit price, four apps and end of Pacific day together', () => {
    const url = 'https://trydeals.online/';
    const deal: Deal = {
      ...candidate.payload.deal,
      merchantUrl: url,
      offerType: 'bundle',
      billing: 'one_time',
      priceAmount: 18.99,
      originalAmount: null,
      benefitSummary: { zh: '含税买断价 $18.99，包含 Lasso、Replay、Glimpse 和 Tomato。', en: '' },
      endsOn: '2027-01-01',
      endsAt: '2027-01-02T00:00:00-08:00',
      dateZone: 'America/Los_Angeles',
    };
    const quote =
      'Lasso, Replay, Glimpse and Tomato for $18.99 once, tax included, instead of $44.98.';
    const end = 'The offer ends at midnight Pacific time after January 1.';
    const text = [
      quote,
      end,
      'Through January 1, 2027 · Pacific time',
      'Paddle checkout · USD · Tax included',
    ].join('\n');
    const check = (d: Deal) =>
      missingMerchantEvidence(
        d,
        [],
        [
          { url, quote, field: 'priceAmount' },
          { url, quote, field: 'benefitSummary' },
          { url, quote: end, field: 'endsAt' },
        ],
        { url, text },
      );
    for (const field of ['priceAmount', 'benefitSummary', 'endsAt'])
      expect(check(deal)).not.toContain(field);
    expect(check({ ...deal, originalAmount: 44.98 })).toContain('priceAmount');
    expect(check({ ...deal, endsAt: '2027-01-01T00:00:00-08:00' })).toContain('endsAt');
  });

  it('does not confuse initial trial credits with the recurring allowance', () => {
    const url = 'https://railway.com/pricing';
    const quote = 'Trial: higher limits and $5 in credits for your first 30 days';
    const check = (zh: string) =>
      missingMerchantEvidence(
        {
          ...candidate.payload.deal,
          merchantUrl: url,
          offerType: 'free_trial',
          benefitSummary: { zh, en: '' },
        },
        [],
        [{ url, quote, field: 'benefitSummary' }],
        { url, text: quote },
      );
    expect(check('前 30 天试用可获 $5 额度和更高的资源上限。')).not.toContain('benefitSummary');
    expect(check('每月可获 $5 额度。')).toContain('benefitSummary');
  });

  it('requires the Granular lifetime amount and last day to agree with the UK cutoff', () => {
    const url = 'https://granular.build/deal/';
    const quote = 'Sunday 3 January 2027 at 23:59 UK time.';
    const deal: Deal = {
      ...candidate.payload.deal,
      merchantUrl: url,
      billing: 'one_time',
      priceAmount: 155.4,
      endsOn: '2027-01-03',
      endsAt: '2027-01-03T23:59:00Z',
      dateZone: 'Europe/London',
    };
    const check = (amount: string) =>
      missingMerchantEvidence(deal, [], [{ url, quote, field: 'endsAt' }], {
        url,
        text: `${quote} Granular Pro | Pro Lifetime | USD ${amount} | priceValidUntil=2027-01-03`,
      });
    expect(check('155.40')).not.toContain('endsAt');
    expect(check('77.40')).toContain('endsAt');
  });

  it('rechecks stored quotes against the snapshot body', () => {
    expect(merchantGaps(candidate, page.replace('USD 19', 'USD 99'))).toContain('priceAmount');
  });
  it('requires merchant evidence for the observed end of this offer and other reviewed changes', () => {
    const item = {
      ...candidate,
      changes: [{ field: 'observedEndedAt', before: null, after: '2026-12-01T00:00:00Z' }],
    };
    expect(merchantGaps(item, page)).toEqual(['observedEndedAt']);
    const quote = 'This Pro offer has ended.';
    expect(
      merchantGaps(
        { ...item, evidence: [...evidence, { field: 'observedEndedAt', quote, url: merchant }] },
        `${page}\n${quote}`,
      ),
    ).toEqual([]);
  });
});

describe('shadow decisions and execution', () => {
  it.each([
    ['terms', '仅个人使用', '允许商业使用', 'For personal use only.'],
    ['renewal', '自动续费 $99', '不自动续费 $99', 'Automatically renews at $99.'],
    ['eligibility', '仅新用户', '新老用户均可', 'New customers only.'],
  ])(
    'holds %s updates even when the reviewer trusts a contradictory quote',
    (field, old, zh, quote) => {
      const after = { zh, en: '' };
      const item = {
        ...candidate,
        payload: { ...candidate.payload, deal: { ...candidate.payload.deal, [field]: after } },
        changes: [{ field, before: { zh: old, en: '' }, after }],
        evidence: [...evidence, { field, quote, url: merchant }],
      };
      const text = `${page}\n${quote}`;
      expect(merchantGaps(item, text)).toEqual([]);
      for (const result of [audit, { ...audit, verdict: 'reject' as const, score: 10 }]) {
        const decision = decide(result, item, text);
        expect(decision.action).toBe('manual_review');
        expect(decision.issues.join()).toContain(field);
        expect(shouldExecute('update', decision, { ...policy, update: true, reject: true })).toBe(
          false,
        );
      }
    },
  );

  it('allows only the exact regional terms reconstructed from the prepaid row', () => {
    const url = 'https://xcloud.host/vps-hosting/';
    const quote =
      'Premium NVMe 6 GB | data-t=24 | data-reg=def $9.99/mo $239.76 per 24 mo | data-reg=sg $12.99/mo $311.76 per 24 mo';
    const zh =
      '限新购 Premium NVMe 6 GB。华盛顿特区节点须预付 24 个月 US$239.76，月均 US$9.99。新加坡节点同期预付 US$311.76，月均 US$12.99。';
    const check = (terms: Deal['terms']) => {
      const deal = {
        ...candidate.payload.deal,
        merchantUrl: url,
        terms,
        plan: { zh: 'Premium NVMe 6 GB · 24 个月预付', en: '' },
        priceAmount: 239.76,
        originalAmount: null,
        discountPercent: null,
        discountAmount: null,
        endsOn: null,
        code: null,
      };
      return decide(
        audit,
        {
          ...candidate,
          payload: { ...candidate.payload, deal },
          auditInputs: { ...candidate.auditInputs, merchantUrl: url },
          changes: [{ field: 'terms', before: candidate.payload.deal.terms, after: terms }],
          evidence: ['terms', 'priceAmount'].map((field) => ({ field, quote, url })),
        },
        quote,
      );
    };
    expect(check({ zh, en: '' }).action).toBe('auto_approve');
    expect(check({ zh: zh.replace('311.76', '239.76'), en: '' }).action).toBe('manual_review');
    expect(check({ zh, en: 'Free for life.' }).action).toBe('manual_review');
  });

  it('predicts with all switches off and executes only the enabled operation', () => {
    const decision = decide(audit);
    expect(decision.action).toBe('auto_approve');
    expect(shouldExecute('create', decision, policy)).toBe(false);
    expect(shouldExecute('update', decision, { ...policy, create: true })).toBe(false);
    expect(shouldExecute('create', decision, { ...policy, create: true })).toBe(true);
    expect(shouldExecute('update', decision, { ...policy, update: true })).toBe(true);
    const reject = decide({ ...audit, verdict: 'reject', score: 59 });
    expect(reject.action).toBe('auto_reject');
    expect(shouldExecute('create', reject, { ...policy, create: true })).toBe(false);
    expect(shouldExecute('update', reject, { ...policy, reject: true })).toBe(true);
    expect(shouldExecute('create', decide(null), { ...policy, create: true, reject: true })).toBe(
      false,
    );
  });
  it('honors score boundaries, component caps and the model failure fallback', () => {
    expect(decide({ ...audit, score: 84 }).action).toBe('manual_review');
    expect(decide({ ...audit, dims: { ...audit.dims, accuracy: 73 } })).toMatchObject({
      action: 'manual_review',
      score: 73,
    });
    expect(decide({ ...audit, verdict: 'reject', score: 60 }).action).toBe('manual_review');
    expect(decide({ ...audit, dims: { ...audit.dims, relevance: 49 } }).action).toBe(
      'manual_review',
    );
    expect(decide(null)).toMatchObject({ action: 'manual_review', score: null });
  });
  it('keeps model issues, discarded evidence, deterministic notes and low confidence in review', () => {
    expect(decide({ ...audit, issues: ['计费周期存疑'] }).action).toBe('manual_review');
    expect(decide(audit, { ...candidate, confidence: 0.79 }).action).toBe('manual_review');
    for (const change of [{ dropped: 1 }, { notes: ['原价未核实'] }]) {
      expect(
        decide(audit, { ...candidate, auditInputs: { ...candidate.auditInputs, ...change } })
          .action,
      ).toBe('manual_review');
    }
  });
});

describe('curated approvals', () => {
  const curated: AuditCandidate = {
    ...candidate,
    auditInputs: { ...candidate.auditInputs, sourceTrust: 'curated' },
  };
  const curatedRow: AuditCandidate = {
    ...curated,
    auditInputs: { ...curated.auditInputs, upstreamText: page },
    evidence: evidence.map((quote) => ({ ...quote, url: upstream })),
  };
  const merchantText = 'Explore the Pro plan.';

  it('approves verbatim curated-list facts with the community-sourced tier', () => {
    expect(decide(audit, curatedRow, merchantText)).toMatchObject({
      action: 'auto_approve',
      verified: false,
      issues: [],
    });
  });

  it('prefers the merchant-verified tier when all fields have merchant evidence', () => {
    expect(decide(audit, curated)).toMatchObject({ action: 'auto_approve', verified: true });
  });

  it.each([
    { kept: 10, dropped: 1, merchantOnly: true, approve: true },
    { kept: 8, dropped: 4, merchantOnly: false, approve: true },
    { kept: 8, dropped: 4, merchantOnly: true, approve: false },
    { kept: 4, dropped: 3, merchantOnly: false, approve: false },
    { kept: 10, dropped: 5, merchantOnly: false, approve: false },
  ])(
    'checks $kept kept/$dropped dropped with merchantOnly=$merchantOnly',
    ({ kept, dropped, merchantOnly, approve }) => {
      const extra = ['Pro plan', 'Redeem at checkout', 'Online purchase', 'Instant access'];
      const text = [page, ...extra].join('\n');
      const url = merchantOnly ? merchant : upstream;
      const item = {
        ...curated,
        evidence: [
          ...evidence.map((e) => ({ ...e, url })),
          ...extra.map((quote) => ({ field: 'terms', url, quote })),
        ].slice(0, kept),
        auditInputs: { ...curated.auditInputs, dropped, upstreamText: merchantOnly ? '' : text },
      };
      const source = merchantOnly ? text : merchantText;
      const decision = decide(audit, item, source);
      if (approve) {
        expect(decision).toMatchObject({
          action: 'auto_approve',
          verified: merchantOnly,
          issues: [],
        });
        expect(decide({ ...audit, verdict: 'reject', score: 45 }, item, source).action).toBe(
          'manual_review',
        );
        const noted = { ...item, auditInputs: { ...item.auditInputs, notes: ['条款存疑'] } };
        expect(decide(audit, noted, source)).toMatchObject({ action: 'manual_review' });
        expect(decide(audit, noted, source).issues).not.toContain(
          `${dropped} 条引文未通过原文核验`,
        );
      } else {
        expect(decision).toMatchObject({
          action: 'manual_review',
          issues: expect.arrayContaining([`${dropped} 条引文未通过原文核验`]),
        });
      }
    },
  );

  it('requires merchant evidence for ordinary community sources and curated updates', () => {
    const { upstreamText } = curatedRow.auditInputs;
    expect(
      decide(
        audit,
        { ...curatedRow, auditInputs: { ...candidate.auditInputs, upstreamText } },
        merchantText,
      ).action,
    ).toBe('manual_review');
    expect(
      decide(
        audit,
        { ...curatedRow, changes: [{ field: 'priceAmount', before: 25, after: 19 }] },
        merchantText,
      ).action,
    ).toBe('manual_review');
  });

  it.each([
    ['priceAmount', 'Regular price $19. Sale price $12.'],
    ['originalAmount', 'Black Friday $19 → $29'],
    ['priceAmount', 'Black Friday CAD $19'],
    ['endsOn', 'Ends December 1, 2025'],
    ['code', 'Use code Save20'],
  ])(
    'flags contradictory %s evidence in missingMerchantEvidence and holds non-curated verification',
    (field, quote) => {
      const claims = evidence.map((e) => (e.field === field ? { field, quote, url: merchant } : e));
      const text = claims.map((e) => e.quote).join('\n');
      const item = { ...candidate, evidence: claims };
      expect(merchantGaps(item, text)).toContain(field);
      expect(decide(audit, item, text).action).toBe('manual_review');
    },
  );

  it('supports dual-currency quotes, weekday dates, multi-price renewals, usually, and Spanish Tier 2 dates', () => {
    const dualCurrency = {
      ...candidate,
      payload: {
        ...candidate.payload,
        deal: { ...candidate.payload.deal, priceAmount: 22.99, originalAmount: 39 },
      },
      evidence: [
        {
          field: 'priceAmount',
          quote: 'Pro lifetime costs $22.99 / 22,99 € instead of $39 / 39 €',
          url: merchant,
        },
        {
          field: 'originalAmount',
          quote: 'Pro lifetime costs $22.99 / 22,99 € instead of $39 / 39 €',
          url: merchant,
        },
      ],
    };
    const dualText = dualCurrency.evidence[0]?.quote ?? '';
    expect(merchantGaps(dualCurrency, dualText)).not.toEqual(
      expect.arrayContaining(['priceAmount', 'originalAmount']),
    );
    const cadItem = {
      ...candidate,
      evidence: evidence.map((e) =>
        e.field === 'priceAmount' ? { field: 'priceAmount', quote: 'CAD $19', url: merchant } : e,
      ),
    };
    expect(merchantGaps(cadItem, cadItem.evidence.map((e) => e.quote).join('\n'))).toContain(
      'priceAmount',
    );

    const weekday = {
      ...candidate,
      payload: {
        ...candidate.payload,
        deal: { ...candidate.payload.deal, startsOn: '2026-11-09', endsOn: '2026-12-03' },
      },
      evidence: [
        {
          field: 'startsOn',
          quote: 'From Mon Nov 9, 2026 at midnight to Tue Dec 1, 2026',
          url: merchant,
        },
        {
          field: 'endsOn',
          quote: 'ends Thursday, Dec 3, 11:59 pm PT',
          url: merchant,
        },
      ],
    };
    expect(merchantGaps(weekday, weekday.evidence.map((e) => e.quote).join('\n'))).not.toEqual(
      expect.arrayContaining(['startsOn', 'endsOn']),
    );
    const foundedWeekday = {
      ...candidate,
      payload: {
        ...candidate.payload,
        deal: { ...candidate.payload.deal, endsOn: '2026-12-03' },
      },
      evidence: [{ field: 'endsOn', quote: 'Founded Thursday, Dec 3, 2026', url: merchant }],
    };
    expect(merchantGaps(foundedWeekday, 'Founded Thursday, Dec 3, 2026')).toContain('endsOn');

    for (const quote of [
      'Yearly $19.99 → $9.99, then $19.99/yr.',
      '**33% OFF** the first year: ~~$29.99~~ **$19.99**, then $29.99/year.',
    ]) {
      const isArrow = quote.includes('→');
      const sale = isArrow ? 9.99 : 19.99;
      const orig = isArrow ? 19.99 : 29.99;
      const renewalItem = {
        ...candidate,
        payload: {
          ...candidate.payload,
          deal: { ...candidate.payload.deal, priceAmount: sale, originalAmount: orig },
        },
        evidence: [
          { field: 'priceAmount', quote, url: merchant },
          { field: 'originalAmount', quote, url: merchant },
        ],
      };
      expect(merchantGaps(renewalItem, quote)).not.toEqual(
        expect.arrayContaining(['priceAmount', 'originalAmount']),
      );
    }

    const regularLicense = {
      ...candidate,
      payload: {
        ...candidate.payload,
        deal: { ...candidate.payload.deal, priceAmount: 150, originalAmount: 250 },
      },
      evidence: [
        {
          field: 'originalAmount',
          quote: 'the Broadcast Regular License is $150 instead of $250',
          url: merchant,
        },
      ],
    };
    expect(
      merchantGaps(regularLicense, 'the Broadcast Regular License is $150 instead of $250'),
    ).not.toContain('originalAmount');

    const usually = {
      ...candidate,
      payload: {
        ...candidate.payload,
        deal: { ...candidate.payload.deal, priceAmount: 67.5, originalAmount: 90 },
      },
      evidence: [{ field: 'originalAmount', quote: '$67.50 usually $90/year', url: merchant }],
    };
    expect(merchantGaps(usually, '$67.50 usually $90/year')).not.toContain('originalAmount');

    const spanishCurated = {
      ...curatedRow,
      evidence: [
        ...curatedRow.evidence.filter((e) => e.field !== 'endsOn'),
        { field: 'endsOn', quote: 'Hasta el 30 de noviembre', url: merchant },
      ],
      payload: {
        ...curatedRow.payload,
        deal: { ...curatedRow.payload.deal, endsOn: '2026-11-30' },
      },
      auditInputs: {
        ...curatedRow.auditInputs,
        dropped: 1,
        upstreamText: `${curatedRow.auditInputs.upstreamText}\nUntil Nov 30, 2026`,
      },
    };
    expect(decide(audit, spanishCurated, 'Hasta el 30 de noviembre')).toMatchObject({
      action: 'auto_approve',
      verified: false,
      issues: [],
    });
  });

  it('keeps an unlabelled currency-qualified price on a curated list eligible', () => {
    const claims = curatedRow.evidence.map((e) =>
      e.field === 'priceAmount' ? { ...e, quote: 'Pro $19' } : e,
    );
    const item = {
      ...curatedRow,
      evidence: claims,
      auditInputs: {
        ...curatedRow.auditInputs,
        dropped: 1,
        upstreamText: claims.map((e) => e.quote).join('\n'),
      },
    };
    expect(decide(audit, item, merchantText)).toMatchObject({
      action: 'auto_approve',
      verified: false,
    });
  });

  it('allows curated proposals with endsAt timestamps and sibling-supported adjacent strikethrough prices', () => {
    const timed = {
      ...curatedRow,
      payload: {
        ...curatedRow.payload,
        deal: { ...curatedRow.payload.deal, endsAt: '2026-12-01T23:59:00-08:00' },
      },
    };
    expect(decide(audit, timed, merchantText)).toMatchObject({
      action: 'auto_approve',
      verified: false,
      issues: [],
    });

    const mopupClaims: Evidence[] = [
      { field: 'plan', quote: 'Black Friday · Half price $9.99 $19.99', url: merchant },
      { field: 'priceAmount', quote: 'Buy once for $9.99', url: merchant },
      { field: 'originalAmount', quote: '$9.99 $19.99', url: merchant },
      { field: 'discountPercent', quote: '**50% OFF** lifetime', url: upstream },
      { field: 'code', quote: 'code BF2026 applied automatically', url: upstream },
      { field: 'endsOn', quote: 'Back to $19.99 after November 30.', url: merchant },
      { field: 'terms', quote: 'One payment, not a subscription.', url: merchant },
      { field: 'billing', quote: 'One payment, not a subscription.', url: merchant },
      { field: 'oneTime', quote: 'One payment, not a subscription.', url: merchant },
      { field: 'noCode', quote: 'code BF2026 applied automatically', url: upstream },
    ];
    const mopupMerchant = mopupClaims
      .filter((e) => e.url === merchant)
      .map((e) => e.quote)
      .join('\n');
    const mopupUpstream = mopupClaims
      .filter((e) => e.url === upstream)
      .map((e) => e.quote)
      .join('\n');
    const mopup = {
      ...curated,
      evidence: mopupClaims,
      auditInputs: { ...curated.auditInputs, dropped: 1, upstreamText: mopupUpstream },
      payload: {
        ...curated.payload,
        deal: {
          ...curated.payload.deal,
          priceAmount: 9.99,
          originalAmount: 19.99,
          discountPercent: 50,
          discountAmount: null,
          code: 'BF2026',
          noCode: true,
          endsOn: '2026-11-30',
          billing: 'one_time' as const,
          oneTime: true,
        },
      },
    };
    expect(decide(audit, mopup, mopupMerchant)).toMatchObject({
      action: 'auto_approve',
      issues: [],
    });
  });

  it('rechecks extra stored quotes before counting them toward merchant verification', () => {
    const item = {
      ...curated,
      evidence: [
        ...curated.evidence,
        { field: 'terms', quote: 'Invented extra terms', url: merchant },
      ],
      auditInputs: { ...curated.auditInputs, dropped: 1 },
    };
    expect(decide(audit, item).action).toBe('manual_review');
  });

  it('holds curated approvals with an ended page, missing quotes, or unsupported amounts and benefits', () => {
    expect(decide(audit, curatedRow, `${merchantText}\nThis offer has ended.`).action).toBe(
      'manual_review',
    );
    expect(decide(audit, curated, `${page}\nThis offer has ended.`).action).toBe('manual_review');
    for (const item of [
      { ...curatedRow, evidence: [] },
      {
        ...curatedRow,
        evidence: [
          ...curatedRow.evidence,
          { field: 'billing', url: upstream, quote: 'Charged yearly' },
        ],
      },
      {
        ...curatedRow,
        payload: { ...curatedRow.payload, deal: { ...curatedRow.payload.deal, priceAmount: 13 } },
      },
      {
        ...curatedRow,
        payload: {
          ...curatedRow.payload,
          deal: {
            ...curatedRow.payload.deal,
            offerType: 'bundle' as const,
            benefitSummary: { zh: '含 30 天试用', en: '' },
          },
        },
      },
    ]) {
      expect(decide(audit, item, merchantText).action).toBe('manual_review');
    }
  });

  it('allows a clean curated rejection based on an explicit low-scoring reject verdict', () => {
    expect(
      decide({ ...audit, verdict: 'reject', score: 59 }, curatedRow, merchantText).action,
    ).toBe('auto_reject');
    expect(
      decide({ ...audit, dims: { ...audit.dims, relevance: 49 } }, curatedRow, merchantText).action,
    ).toBe('manual_review');
  });
});

it('measures edited approvals, rejected good offers and abstentions with separate denominators', () => {
  expect(
    replayMetrics([
      { decision: 'auto_approve', approved: true, edited: true },
      { decision: 'auto_approve', approved: true, edited: false },
      { decision: 'auto_reject', approved: true, edited: true },
      { decision: 'manual_review', approved: false, edited: false },
    ]),
  ).toEqual({
    replayable: 4,
    falseApprovals: { errors: 1, total: 2, rate: 0.5 },
    falseRejections: { errors: 1, total: 1, rate: 1 },
    manual: 1,
  });
  expect(replayMetrics([]).falseApprovals.rate).toBeNull();
});

it('includes JSON in every json_object system prompt and documents default-false flags in audit', () => {
  for (const prompt of [
    EXTRACT_SYSTEM,
    extractSystem(true),
    RECHECK_SYSTEM,
    AUDIT_SYSTEM,
    translateSystem(''),
    reviseSystem(''),
    reviewSystem(''),
  ]) {
    expect(prompt).toMatch(/\bjson\b/i);
  }
  expect(AUDIT_SYSTEM).toContain('noCode, oneTime, existingUsers');
  expect(AUDIT_SYSTEM).toContain('default to false when unstated');
  expect(AUDIT_SYSTEM).toContain('The "today" field');
  expect(AUDIT_SYSTEM).toContain('up to 60 characters');
  expect(AUDIT_SYSTEM).toContain('leave issues empty whenever verdict is "approve"');
  const userMsg = JSON.parse(
    auditUser(candidate.payload, [], evidence, { url: merchant, text: page }, '', '2026-11-24'),
  );
  expect(userMsg.today).toBe('2026-11-24 (Asia/Shanghai)');
  expect(userMsg).not.toHaveProperty('sourceTrust');
  expect(
    JSON.parse(
      auditUser(
        candidate.payload,
        [],
        evidence,
        { url: merchant, text: page },
        '',
        '2026-11-24',
        'curated',
      ),
    ).sourceTrust,
  ).toBe('curated');
  expect(extractSystem(false)).toBe(EXTRACT_SYSTEM);
});

it('keeps digital scope independent of the curated evidence exception', () => {
  for (const prompt of [EXTRACT_SYSTEM, extractSystem(true), AUDIT_SYSTEM]) {
    expect(prompt).toContain(DEAL_SCOPE);
    expect(prompt).not.toMatch(
      /only software is relevant|not a software deal|product is not software/i,
    );
  }
  expect(EXTRACT_SYSTEM).toContain('not merchant verification');
  expect(EXTRACT_SYSTEM).not.toContain('take it from the curated UPSTREAM');
  expect(extractSystem(true)).toContain('take it from the curated UPSTREAM');
});

describe('refined merchant quote matchers', () => {
  function gapsForQuote(fields: Partial<Deal>, quote: string, source = quote) {
    const item = {
      ...candidate,
      payload: { ...candidate.payload, deal: { ...candidate.payload.deal, ...fields } },
      evidence: [
        ...evidence.filter((e) => !Object.hasOwn(fields, e.field)),
        ...Object.keys(fields).map((field) => ({ field, quote, url: merchant })),
      ],
    };
    return merchantGaps(item, `${page}\n${source}`);
  }

  it.each(['Buy once for $9.99', 'Get lifetime for $9.99', 'Promo price $9.99', '黑五价 $9.99'])(
    'accepts a merchant sale price in “%s”',
    (quote) => {
      expect(gapsForQuote({ priceAmount: 9.99 }, quote)).toEqual([]);
    },
  );

  const prices = { priceAmount: 9.99, originalAmount: 19.99 };
  it('checks the source text behind changes of case, omissions and shortened quotes', () => {
    expect(gapsForQuote({ code: 'SAVE20' }, 'Code SAVE20', 'Code save20')).toEqual(['code']);
    expect(
      gapsForQuote({ priceAmount: 19 }, 'Sale price … $19', 'Sale price $12. Regular price $19'),
    ).toEqual(['priceAmount']);
    expect(
      gapsForQuote({ priceAmount: 19 }, 'Sale price … $19', 'Sale price for Pro is $19'),
    ).toEqual([]);
    expect(gapsForQuote({ priceAmount: 19 }, 'Buy once for $19', 'Buy once for $199')).toEqual([
      'priceAmount',
    ]);
    expect(
      gapsForQuote({ endsOn: '2026-11-30' }, 'until November 30', 'until November 30, 2025'),
    ).toEqual(['endsOn']);
  });
  it.each(['Regular lifetime price $19', 'Regular one-time price $19'])(
    'retains the regular role in “%s”',
    (quote) => {
      expect(gapsForQuote({ priceAmount: 19 }, quote)).toEqual(['priceAmount']);
    },
  );
  it.each(['Black Friday · Half price $9.99 $19.99', 'Half price $19.99 $9.99'])(
    'recovers both adjacent prices in “%s”',
    (quote) => {
      expect(gapsForQuote(prices, quote)).toEqual([]);
    },
  );
  it.each([
    'Prices $9.99 $19.99',
    'Sale CAD $19.99 $9.99',
    'Half price $9.99 19.99',
    'Regular price $9.99. Sale price $19.99.',
    'Black Friday $9.99 → $19.99',
    'Sale price $9.99 -> Regular price $19.99',
    'Black Friday: Regular price $9.99 $19.99',
    'Sale price $19.99 $9.99',
    'Black Friday CAD $19.99 → $9.99',
    'Black Friday USD $19.99 → CAD $9.99',
    'Half price $9.99 per seat, other plan $19.99',
  ])('holds unbound, contradictory, or foreign pairs in “%s”', (quote) => {
    expect(gapsForQuote(prices, quote)).toEqual(['priceAmount', 'originalAmount']);
  });

  it.each([
    ['Nov 24 - Dec 1, 2026', '2026-11-24', '2026-12-01'],
    ['November 24–December 1', '2026-11-24', '2026-12-01'],
    ['Nov 18-30, 2026', '2026-11-18', '2026-11-30'],
    ['11月24日至12月1日', '2026-11-24', '2026-12-01'],
    ['Nov 18th ~ Nov 30th', '2026-11-18', '2026-11-30'],
  ])('binds both endpoints of “%s”', (quote, startsOn, endsOn) => {
    expect(gapsForQuote({ startsOn, endsOn }, quote)).toEqual([]);
    expect(gapsForQuote({ startsOn: endsOn, endsOn: startsOn }, quote)).toEqual([
      'startsOn',
      'endsOn',
    ]);
  });
  it.each([
    'Back to $19.99 after November 30.',
    'until November 30',
    'Ends Nov 30th',
    'Expires on November 30th, 2026',
    '30 Nov 2026 ends',
    '截止至 11 月 30 日',
    '截至2026年11月30日',
    'Founded November 30. Offer ends November 30.',
  ])('binds a dated or yearless deadline in “%s”', (quote) => {
    expect(gapsForQuote({ endsOn: '2026-11-30' }, quote)).toEqual([]);
  });
  it.each([
    'Founded November 30, 2026',
    'until November 30, 2025',
    'In 2026, previously valid until November 30',
    'until November 30, 2025. Updated in 2026.',
    'Dec 18-30, 2026',
    'Nov 18-30, 2025',
    '截至2025年11月30日',
  ])('holds an unrelated or incorrect deadline in “%s”', (quote) => {
    expect(gapsForQuote({ endsOn: '2026-11-30' }, quote)).toEqual(['endsOn']);
  });
  it('requires a start role for a standalone date and the full instant for a timed deadline', () => {
    expect(gapsForQuote({ startsOn: '2026-11-24' }, 'Updated Nov 24')).toEqual(['startsOn']);
    expect(gapsForQuote({ endsAt: '2026-11-30T00:00:00Z' }, 'until November 30')).toEqual([
      'endsAt',
    ]);
  });

  it('accepts natural timezone phrases while rejecting unrelated zones', () => {
    const quote = 'ends Dec 1 at 11:59 pm Pacific';
    const item = {
      ...candidate,
      evidence: [...evidence, { field: 'dateZone', quote, url: merchant }],
      payload: {
        ...candidate.payload,
        deal: { ...candidate.payload.deal, dateZone: 'America/Los_Angeles' },
      },
    };
    expect(merchantGaps(item, `${page}\n${quote}`)).toEqual([]);
    expect(
      merchantGaps(
        {
          ...item,
          payload: {
            ...candidate.payload,
            deal: { ...candidate.payload.deal, dateZone: 'Pacific/Honolulu' },
          },
        },
        `${page}\n${quote}`,
      ),
    ).toContain('dateZone');
  });

  it('accepts price transitions and bare USD symbols while rejecting swapped or foreign currencies', () => {
    const arrowQuote = 'Code BLACKFRIDAY26 at checkout: $29 → $20.30';
    const arrowItem: AuditCandidate = {
      ...candidate,
      evidence: [
        ...evidence.filter((e) => !['priceAmount', 'originalAmount'].includes(e.field)),
        { field: 'priceAmount', quote: arrowQuote, url: merchant },
        { field: 'originalAmount', quote: arrowQuote, url: merchant },
      ],
      payload: {
        ...candidate.payload,
        deal: { ...candidate.payload.deal, priceAmount: 20.3, originalAmount: 29 },
      },
    };
    expect(merchantGaps(arrowItem, `${page}\n${arrowQuote}`)).toEqual([]);
    expect(
      merchantGaps(arrowItem, `${page}\nCode BLACKFRIDAY26 at checkout: $20.30 → $29`),
    ).toEqual(expect.arrayContaining(['priceAmount', 'originalAmount']));
    expect(
      merchantGaps(arrowItem, `${page}\nCode BLACKFRIDAY26 at checkout: CAD $29 → $20.30`),
    ).toEqual(expect.arrayContaining(['priceAmount', 'originalAmount']));

    const bareUsd = 'Sale price $19';
    const bareItem: AuditCandidate = {
      ...candidate,
      evidence: evidence.map((e) => (e.field === 'priceAmount' ? { ...e, quote: bareUsd } : e)),
    };
    expect(merchantGaps(bareItem, `${page}\n${bareUsd}`)).toEqual([]);
    for (const bad of [
      'Sale price CAD $19',
      'Sale price CA$19',
      'Regular price $19. Sale price $12.',
    ]) {
      expect(
        merchantGaps(
          {
            ...bareItem,
            evidence: evidence.map((e) => (e.field === 'priceAmount' ? { ...e, quote: bad } : e)),
          },
          `${page}\n${bad}`,
        ),
      ).toContain('priceAmount');
    }

    const insteadQuote = 'The Basic plan is only $29.50 instead of $59.';
    const saveQuote = 'save 50% on all yearly Superlist subscriptions';
    const phraseItem: AuditCandidate = {
      ...candidate,
      evidence: [
        ...evidence.filter(
          (e) => !['priceAmount', 'originalAmount', 'discountPercent'].includes(e.field),
        ),
        { field: 'priceAmount', quote: insteadQuote, url: merchant },
        { field: 'originalAmount', quote: insteadQuote, url: merchant },
        { field: 'discountPercent', quote: saveQuote, url: merchant },
      ],
      payload: {
        ...candidate.payload,
        deal: {
          ...candidate.payload.deal,
          priceAmount: 29.5,
          originalAmount: 59,
          discountPercent: 50,
        },
      },
    };
    expect(merchantGaps(phraseItem, `${page}\n${insteadQuote}\n${saveQuote}`)).toEqual([]);
    expect(
      merchantGaps(
        {
          ...phraseItem,
          payload: {
            ...candidate.payload,
            deal: {
              ...candidate.payload.deal,
              priceAmount: 59,
              originalAmount: 29.5,
              discountPercent: 50,
            },
          },
        },
        `${page}\n${insteadQuote}\n${saveQuote}`,
      ),
    ).toEqual(expect.arrayContaining(['priceAmount', 'originalAmount']));
  });
});

it('compacts repeated audit quotes only within the exact source and text', () => {
  const quote = 'Pro $19 through December 1';
  const entries = [
    { field: 'priceAmount', url: merchant, quote },
    { field: 'endsOn', url: merchant, quote },
    { field: 'code', url: upstream, quote },
    { field: 'plan', url: merchant, quote: quote.toLowerCase() },
  ];
  const original = structuredClone(entries);
  const input = JSON.parse(
    auditUser(candidate.payload, [], entries, { url: merchant, text: page }, '', '2026-11-24'),
  );
  expect(input.evidence).toEqual([
    { url: merchant, quote, fields: ['priceAmount', 'endsOn'] },
    { url: upstream, quote, fields: ['code'] },
    { url: merchant, quote: quote.toLowerCase(), fields: ['plan'] },
  ]);
  expect(input.PAGE.text).toBe(page);
  expect(entries).toEqual(original);
});

describe('Deals #36 · autonomous intake', () => {
  const checks = { sku: 'match', terms: 'match', identity: 'match' } as const;
  const perfect: AuditResult = {
    ...audit,
    score: 100,
    dims: { accuracy: 100, billingAndTerms: 100, relevance: 100, copyQuality: 100 },
    checks,
  };
  const agent = {
    ...candidate,
    auditInputs: { ...candidate.auditInputs, autonomous: true as const },
  };
  it('requires explicit independent checks and preserves all rollout switches', () => {
    expect(loadConfig({}).agentAutonomousReview).toBe(false);
    expect(decide(audit, agent).action).toBe('manual_review');
    expect(decide(perfect, agent).action).toBe('auto_approve');
    expect(
      shouldExecute('create', decide(perfect, agent), {
        ...policy,
        create: true,
        shadowOnly: true,
      }),
    ).toBe(false);
    expect(decide({ ...perfect, score: 84 }, agent).action).toBe('manual_review');
    expect(decide(perfect, { ...agent, confidence: 0.79 }).action).toBe('manual_review');
    expect(
      decide(perfect, { ...agent, auditInputs: { ...agent.auditInputs, dropped: 1 } }).action,
    ).toBe('manual_review');
    for (const key of ['sku', 'terms', 'identity']) {
      for (const result of ['unknown', 'conflict']) {
        const v = { ...perfect, checks: { ...checks, [key]: result } };
        expect(decide(v, agent).action).toBe('manual_review');
        if (result === 'unknown')
          expect(decide({ ...v, verdict: 'reject', score: 5 }, agent).action).toBe('manual_review');
      }
    }
  });
  it.each(samples.cases)('$name · distinct snapshots and no cross-page approval', (c) => {
    const { product, campaign, expected } = c;
    const deal = dealSchema.parse({
      ...candidate.payload.deal,
      priceAmount: null,
      originalAmount: null,
      discountAmount: null,
      code: null,
      endsOn: null,
      currency: c.currency,
      plan: { zh: c.plan, en: '' },
      terms: { zh: c.role, en: '' },
      checkedOn: samples.asOf.slice(0, 10),
      merchantUrl: product.url,
      sourceUrl: upstream,
      ...c.claims,
    });
    const quotes = Object.entries(c.quotes).map(([field, quote]) => ({ field, quote }));
    const primary = verifyEvidence(quotes, [product]).kept;
    const gaps = missingMerchantEvidence(deal, [], primary, product);
    const sameOrigin = new URL(product.url).origin === new URL(campaign.url).origin;
    expect(sameOrigin).toBe(expected.sameOrigin);
    const coverage = relatedCoverage(deal, gaps, quotes, campaign);
    for (const [actual, want] of [
      [gaps, expected.gaps],
      [coverage.located, expected.located],
      [coverage.supported, expected.supported],
    ] as const)
      expect([...actual].sort()).toEqual([...want].sort());
    const input: AuditCandidate = {
      ...agent,
      evidence: primary,
      payload: { ...agent.payload, product: { ...agent.payload.product, name: c.name }, deal },
      auditInputs: {
        autonomous: true,
        merchantUrl: product.url,
        merchantPlan: c.plan,
        upstreamText: '',
        dropped: 0,
        notes: sameOrigin ? [] : ['第二候选页未完成独立核对'],
        related: sameOrigin
          ? {
              role: 'campaign',
              url: campaign.url,
              snapshotId: 2,
              hash: sha256(campaign.text),
              ...coverage,
            }
          : undefined,
      },
    };
    for (const result of [perfect, { ...perfect, verdict: 'reject' as const, score: 1 }])
      expect(decide(result, input, product.text).action).toBe('manual_review');
    if (c.name === 'DEVONthink') {
      expect([gaps.length, coverage.located.length, coverage.supported.length]).toEqual([10, 9, 6]);
      const expanded = quotes.map((e) =>
        e.field === 'existingUsers'
          ? { ...e, quote: 'used for purchasing additional seats and upgrades' }
          : e,
      );
      expect(relatedCoverage(deal, gaps, expanded, campaign).supported).toEqual(
        expect.arrayContaining([...coverage.supported, 'existingUsers']),
      );
    }
  });
  it.each([
    ['month', 'mo', true],
    ['month', 'year', false],
    ['year', 'yr', true],
    ['year', 'month', false],
    ['one_time', 'yr', false],
  ] as const)('checks billing when recovering %s from /%s', (billing, unit, ok) => {
    const quote = `now USD 19/${unit}`;
    const html = `<article><h2>Pro</h2><p>${quote}</p></article>`;
    const recovered = recoverCardEvidence(
      { ...candidate.payload.deal, billing },
      'Pro',
      {
        url: merchant,
        status: 200,
        hash: sha256(html),
        error: null,
        title: null,
        icons: [],
        structure: readBlocks(html),
        text: extractPage(html, merchant).text,
      },
      ['priceAmount'],
    );
    expect(recovered).toEqual(ok ? [{ field: 'priceAmount', quote, url: merchant }] : []);
  });
  it.each([
    ['one card', '<p>now USD 19</p>', true],
    ['struck', '<p><del>now USD 19</del></p>', false],
    ['sibling', '</article><article><h2>Team</h2><p>now USD 19</p>', false],
    ['two prices', '<p>now USD 19</p><p>now USD 29</p>', false],
    ['unparsed price', '<p>now USD 19</p><div>now USD 29</div>', false],
    ['bare price', '<p>now USD 19</p>now USD 29', false],
    ['monthly rate without billing', '<p>now USD 19/month</p>', false],
    ['separate annual rate', '<p>now USD 19</p><p>billed annually</p>', false],
    ['separate monthly rate', '<p>now USD 19</p><p>每月</p>', false],
    [
      'other card is independent',
      '<p>now USD 19</p></article><article><h2>Team</h2><div>now USD 29</div>',
      true,
    ],
    ['duplicate label', '<p>now USD 19</p></article><article><h2>Pro</h2>', false],
    ['shared line', '<p>now USD 19</p></article><article><h2>Team</h2><p>now USD 19</p>', false],
    ['ended', '<p>now USD 19</p><p>Sale has ended</p>', false],
    ['currency', '<p>now CAD 19</p>', false],
    ['wrong role', '<p>regular USD 19</p>', false],
  ] as const)('bounded card recovery: %s', (_, body, ok) => {
    const html = `<article><h2>Pro</h2>${body}</article>`;
    const actual = recoverCardEvidence(
      candidate.payload.deal,
      'Pro',
      {
        url: merchant,
        status: 200,
        hash: sha256(html),
        error: null,
        title: null,
        icons: [],
        structure: readBlocks(html),
        text: extractPage(html, merchant).text,
      },
      ['priceAmount', 'code', 'endsOn', 'eligibility'],
    );
    expect(actual).toEqual(
      ok ? [{ field: 'priceAmount', quote: 'now USD 19', url: merchant }] : [],
    );
  });
});
