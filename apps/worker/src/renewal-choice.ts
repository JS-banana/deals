import type { Evidence, FieldChange, ProposalPayload } from '@deals/db';
// A deliberately small, bilingual vocabulary. A sentence with an extra price, negation,
// eligibility, auto-renewal promise, etc. must not match. The merchant must state the choice.
export const cadenceQuote =
  'You can also choose how often your subscription is renewed: once a month or once a year.';
const cadenceZh = new Set([
  '订阅按月或按年续订。',
  '订阅按所选周期每月或每年续订。',
  '订阅可选择每月或每年续订。',
  '订阅可选择按月或按年续订。',
  '订阅可选择按月或按年续费。',
]);
const cadenceEn = new Set([
  'The subscription renews monthly or annually.',
  'The subscription renews monthly or annually, depending on the selected billing period.',
  'Choose whether to renew your subscription monthly or annually.',
  'The subscription can renew monthly or annually.',
  'Choose monthly or annual renewal for your subscription.',
]);

// Only a closed, bilingual vocabulary backed by an exact positive statement.
// In particular this makes no claim about automatic renewal or its price.
export function isCadence(value: unknown, quote: string | undefined) {
  return (
    quote === cadenceQuote &&
    !!value &&
    typeof value === 'object' &&
    'zh' in value &&
    typeof value.zh === 'string' &&
    cadenceZh.has(value.zh) &&
    'en' in value &&
    typeof value.en === 'string' &&
    cadenceEn.has(value.en)
  );
}

export function confirmedCadence(
  payload: ProposalPayload,
  changes: FieldChange[],
  evidence: Evidence[],
  text: string,
) {
  const { deal, product } = payload;
  const diff = changes.filter((c) => c.field !== 'checkedOn');
  const claim = diff[0];
  const quotes = evidence.filter((e) => e.field === 'renewal');
  const plan = deal.plan.zh.split('·')[0]?.trim();
  if (
    !deal.verified ||
    deal.oneTime ||
    !plan ||
    diff.length !== 1 ||
    claim?.field !== 'renewal' ||
    claim.before !== null ||
    !isCadence(claim.after, cadenceQuote) ||
    !isCadence(deal.renewal, cadenceQuote) ||
    quotes.length !== 1 ||
    quotes[0]?.url !== deal.merchantUrl ||
    quotes[0]?.quote !== cadenceQuote ||
    text.split(cadenceQuote).length !== 2
  )
    return false;
  const line = text.split('\n').find((l) => l.includes(cadenceQuote));
  return (
    !!line &&
    line.length <= 600 &&
    line.includes(`${product.name} ${plan} `) &&
    line.includes(`. ${cadenceQuote}`) &&
    !/\b(?:except|only|not|without|cannot|unless|previously|instead)\b|[$€£¥]|excluded|no longer/i.test(
      line,
    )
  );
}
