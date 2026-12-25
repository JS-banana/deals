import type { Deal } from '@deals/core';
import { describe, expect, it } from 'vitest';
import {
  checkDates,
  codeAppears,
  dropRateAcceptable,
  mergeVolatile,
  numberAppears,
  pickEvent,
  stripUnverified,
  verifyEvidence,
} from './verify.ts';

const page = {
  url: 'https://m.test/bf',
  text: 'Black  Friday\nCode  BF2026 is prefilled.\n$19 one-time (regular $29)\nSolo $1,194 first year',
};
const upstream = {
  url: 'https://gh/L1',
  text: '**$19 USD** one-time, ~~$29~~ code **bf2026**. Nov 18–30, 2026',
};

describe('verifyEvidence', () => {
  it('keeps verbatim quotes, tolerating whitespace and markdown, and records where they came from', () => {
    const { kept, dropped } = verifyEvidence(
      [
        { field: 'code', quote: 'Code BF2026 is prefilled.' },
        { field: 'priceAmount', quote: '$19 USD one-time' },
        { field: 'endsOn', quote: 'Nov 18-30, 2026' },
      ],
      [page, upstream],
    );
    expect(dropped).toBe(0);
    expect(kept.map((e) => e.url)).toEqual([page.url, upstream.url, upstream.url]);
  });

  it('drops paraphrases, invented quotes and trivially short ones', () => {
    const { kept, dropped } = verifyEvidence(
      [
        { field: 'priceAmount', quote: 'Only $19, a steal' },
        { field: 'code', quote: 'BF' },
        { field: 'code', quote: 'Code INVENTED is prefilled' },
        { field: 'code', quote: '  code bf2026 is prefilled  ' },
      ],
      [page, upstream],
    );
    expect(kept).toEqual([{ field: 'code', quote: 'code bf2026 is prefilled', url: page.url }]);
    expect(dropped).toBe(3);
  });

  it('requires substantial, ordered, non-overlapping ellipsis fragments from the same source', () => {
    const quotes = [
      'black friday … prefilled ... solo $1,194',
      'prefilled ... black friday',
      'Black Friday ... never written',
      'Black Friday ... bf',
      'Black Friday ... Nov 18',
      'prefilled ... prefilled',
      '... prefilled ...',
      '...',
    ];
    const result = verifyEvidence(
      quotes.map((quote) => ({ field: 'terms', quote })),
      [page, upstream],
    );
    expect(result.kept).toEqual([{ field: 'terms', quote: quotes[0], url: page.url }]);
    expect(result.dropped).toBe(quotes.length - 1);
  });
});

describe('dropRateAcceptable', () => {
  it.each([
    // kept, dropped, standard, merchant-verified curated, community-sourced curated
    [0, 0, true, true, true],
    [5, 1, false, false, false],
    [6, 1, false, true, true],
    [6, 2, false, true, true],
    [6, 3, false, false, true],
    [7, 4, false, false, false],
    [8, 4, false, false, true],
    [20, 5, false, false, false],
  ] as const)('%i kept and %i dropped', (kept, dropped, standard, verified, community) => {
    expect(dropRateAcceptable(kept, dropped, 'standard')).toBe(standard);
    expect(dropRateAcceptable(kept, dropped, 'curated_verified')).toBe(verified);
    expect(dropRateAcceptable(kept, dropped, 'curated_community')).toBe(community);
  });
});

describe('numberAppears / codeAppears', () => {
  it('matches amounts however they are written, but not inside longer numbers', () => {
    expect(numberAppears(19, page.text)).toBe(true);
    expect(numberAppears(1194, page.text)).toBe(true);
    expect(numberAppears(47.4, 'now $47.40 only')).toBe(true);
    expect(numberAppears(17.7, 'nur 17,70 €')).toBe(true);
    expect(numberAppears(47, 'now $47.40 only')).toBe(false);
    expect(numberAppears(9, page.text)).toBe(false);
    expect(numberAppears(194, page.text)).toBe(false);
  });

  it('matches coupon codes case-insensitively as whole tokens', () => {
    expect(codeAppears('bf2026', page.text)).toBe(true);
    expect(codeAppears('BF26', 'use BF2026 now')).toBe(false);
    expect(codeAppears('SAVE20', 'Use code SAVE20.')).toBe(true);
  });
});

const deal = (over: Partial<Deal> = {}): Deal => ({
  plan: { zh: 'Pro 买断', en: 'Pro lifetime' },
  priceAmount: 19,
  originalAmount: 29,
  currency: 'USD',
  billing: 'one_time',
  discountPercent: null,
  discountAmount: null,
  code: 'BF2026',
  noCode: false,
  startsOn: null,
  endsOn: '2026-11-30',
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
  oneTime: true,
  existingUsers: false,
  terms: { zh: '条款', en: 'Terms' },
  renewal: null,
  eligibility: null,
  cardNote: null,
  merchantUrl: 'https://m.test/bf',
  sourceUrl: null,
  verified: false,
  checkedOn: '2026-11-20',
  ...over,
});

describe('stripUnverified', () => {
  it('clears amounts, percentages and codes the sources do not state', () => {
    const { deal: out, notes } = stripUnverified(
      deal({ priceAmount: 15, discountPercent: 40, code: 'NOPE' }),
      page.text,
    );
    expect(out).toMatchObject({
      priceAmount: null,
      originalAmount: 29,
      discountPercent: null,
      code: null,
    });
    expect(notes).toHaveLength(3);
  });
  it('leaves a fully supported deal untouched', () => {
    expect(stripUnverified(deal(), page.text)).toEqual({ deal: deal(), notes: [] });
  });
});

describe('pickEvent', () => {
  const now = new Date('2026-11-20T12:00:00Z');
  const events = [
    {
      slug: 'evergreen',
      kind: 'evergreen' as const,
      featured: false,
      startsOn: null,
      endsOn: null,
    },
    {
      slug: 'bfcm-2026',
      kind: 'seasonal' as const,
      featured: true,
      startsOn: '2026-11-01',
      endsOn: '2026-12-07',
    },
    {
      slug: 'old',
      kind: 'seasonal' as const,
      featured: true,
      startsOn: '2026-06-01',
      endsOn: '2026-06-20',
    },
  ];
  it('picks the featured, unfinished seasonal event the deal overlaps', () => {
    expect(pickEvent(events, { startsOn: '2026-11-18', endsOn: '2026-11-30' }, now)).toBe(
      'bfcm-2026',
    );
    expect(pickEvent(events, { startsOn: null, endsOn: null }, now, { curated: true })).toBe(
      'bfcm-2026',
    );
    expect(pickEvent(events, { startsOn: '2026-11-20', endsOn: '2026-12-31' }, now)).toBe(
      'bfcm-2026',
    );
  });
  it('assigns undated offers from non-curated sources to evergreen', () => {
    expect(pickEvent(events, { startsOn: null, endsOn: null }, now)).toBe('evergreen');
    expect(pickEvent(events, { startsOn: null, endsOn: null }, now, { curated: false })).toBe(
      'evergreen',
    );
  });
  it('falls back to evergreen when no event overlaps or the event has ended', () => {
    expect(pickEvent(events, { startsOn: '2027-01-10', endsOn: '2027-01-20' }, now)).toBe(
      'evergreen',
    );
    expect(pickEvent(events, { startsOn: '2026-06-05', endsOn: '2026-06-10' }, now)).toBe(
      'evergreen',
    );
  });
  it('keeps assigning offers through the final Pacific calendar day', () => {
    const offer = { startsOn: null, endsOn: null };
    expect(pickEvent(events, offer, new Date('2026-12-07T20:00:00Z'), { curated: true })).toBe(
      'bfcm-2026',
    );
    expect(pickEvent(events, offer, new Date('2026-12-08T08:00:00Z'), { curated: true })).toBe(
      'evergreen',
    );
  });
  it('assigns dated offers to the new live season when the featured one ends', () => {
    const holiday = {
      slug: 'holiday-2026',
      kind: 'seasonal' as const,
      featured: false,
      startsOn: '2026-12-08',
      endsOn: '2027-01-05',
    };
    const handoff = new Date('2026-12-08T08:00:00Z');
    const offer = { startsOn: '2026-12-08', endsOn: '2026-12-25' };
    const seasons = [...events, holiday];
    expect(pickEvent(seasons, offer, handoff)).toBe('holiday-2026');
    expect(pickEvent(seasons, offer, handoff, { event: 'missing' })).toBe('holiday-2026');
    expect(pickEvent(seasons, offer, handoff, { event: 'bfcm-2026' })).toBe('bfcm-2026');
  });
  it('applies an existing source binding to an undated offer', () => {
    const offer = { startsOn: null, endsOn: null };
    expect(pickEvent(events, offer, now, { event: 'bfcm-2026' })).toBe('bfcm-2026');
  });
});

describe('checkDates', () => {
  const now = new Date('2026-11-20T04:00:00Z');
  it('flags ended offers and clears implausible far-future dates', () => {
    expect(checkDates(deal({ endsOn: '2026-11-10' }), now, '2026-11-20').ended).toBe(true);
    expect(checkDates(deal(), now, '2026-11-20').ended).toBe(false);
    const far = checkDates(deal({ endsOn: '2030-01-01' }), now, '2026-11-20');
    expect(far.deal.endsOn).toBeNull();
    expect(far.notes).toHaveLength(1);
  });
});

describe('mergeVolatile (field diff)', () => {
  it('does not invent summaries for discounts or lifetime purchases, but keeps real changes', () => {
    const benefitSummary = { zh: '优惠价 15 美元', en: '' };
    for (const offerType of ['discount', 'lifetime'] as const) {
      const { changes } = mergeVolatile(deal({ offerType, priceAmount: 19 }), {
        benefitSummary,
        priceAmount: 15,
      });
      expect(changes.map((c) => c.field)).toEqual(['priceAmount']);
    }
    expect(mergeVolatile(deal({ offerType: 'bundle' }), { benefitSummary }).changes).toHaveLength(
      1,
    );
  });
  it('reports only real changes with before and after', () => {
    const { deal: merged, changes } = mergeVolatile(deal(), {
      priceAmount: 24,
      originalAmount: 29,
      endsOn: '2026-12-02',
    });
    expect(changes).toEqual([
      { field: 'priceAmount', before: 19, after: 24 },
      { field: 'endsOn', before: '2026-11-30', after: '2026-12-02' },
    ]);
    expect(merged).toMatchObject({ priceAmount: 24, endsOn: '2026-12-02' });
  });

  it('never erases a published value with null or undefined', () => {
    expect(mergeVolatile(deal(), { priceAmount: null, code: null }).changes).toEqual([]);
  });

  it('compares instants by time, and localized text by its Chinese source only', () => {
    const before = deal({ endsAt: '2026-12-01T08:00:00.000Z', terms: { zh: '条款', en: '' } });
    const result = mergeVolatile(before, {
      endsAt: '2026-12-01T00:00:00-08:00',
      terms: { zh: '条款', en: 'Terms (reworded)' },
    });
    expect(result.changes).toEqual([]);
  });

  it('keeps the published English when the recheck returns the same zh without English', () => {
    const before = deal({ terms: { zh: '年付 $39。', en: 'Billed annually at $39.' } });
    const result = mergeVolatile(before, { terms: { zh: '年付 $39。', en: '' } });
    expect(result.changes).toEqual([]);
    expect(result.deal.terms.en).toBe('Billed annually at $39.');
  });

  it.each([
    ['eligibility', '仅限新用户', '新老用户均可参加'],
    ['renewal', '首年后自动续费 $99', '首年后不自动续费 $99'],
    ['terms', '仅限个人使用', '允许商业使用'],
    ['terms', '支持 1 台 Mac 和 3 台 Windows', '支持 3 台 Mac 和 1 台 Windows'],
    ['renewal', '首年后自动续费 $99', '首年后自动续费 $129'],
    ['terms', '每月 $39，附 3 个席位', '每年 $39，附 3 个席位'],
    ['terms', '年付 $39，含 3 台设备。', '年付 $39，可在 3 台设备使用。'],
  ] as const)('surfaces a possible %s change from %s to %s for review', (field, oldZh, newZh) => {
    const before = { zh: oldZh, en: 'Published translation' };
    const after = { zh: newZh, en: '' };
    const result = mergeVolatile(deal({ [field]: before }), { [field]: after });
    expect(result.changes).toEqual([{ field, before, after }]);
    expect(result.deal[field]).toEqual(after);
  });

  it.each(['terms', 'renewal', 'eligibility'] as const)(
    'keeps the original %s and translation for whitespace, absent or null input',
    (field) => {
      const before = { zh: '适用 Pro 版', en: 'Applies to Pro' };
      for (const after of [{ zh: ' 适用  Pro\t版 ', en: '' }, undefined, null]) {
        const result = mergeVolatile(deal({ [field]: before }), { [field]: after });
        expect(result.changes).toEqual([]);
        expect(result.deal[field]).toEqual(before);
      }
    },
  );

  it('reports a newly explicit renewal condition instead of treating it as missing', () => {
    const after = { zh: '不自动续费', en: '' };
    expect(mergeVolatile(deal({ renewal: null }), { renewal: after }).changes).toEqual([
      { field: 'renewal', before: null, after },
    ]);
  });

  it('does not treat a missing "no code needed" statement as a change, and keeps code and noCode consistent', () => {
    expect(mergeVolatile(deal({ code: null, noCode: true }), { noCode: false }).changes).toEqual(
      [],
    );
    const { deal: merged, changes } = mergeVolatile(deal({ code: null, noCode: true }), {
      code: 'NEW1',
    });
    expect(merged).toMatchObject({ code: 'NEW1', noCode: false });
    expect(changes.map((c) => c.field).sort()).toEqual(['code', 'noCode']);
    expect(mergeVolatile(deal(), { noCode: true }).changes).toEqual([]);
  });
});
