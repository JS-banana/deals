import type { Deal } from '@deals/core';

// These are exact public claim pages, not trusted domains. The offer AND account
// eligibility must still be present in the merchant snapshot used for this review.
const trials = new Map([
  [
    'https://master.dev/welcome/github-student-developers/',
    {
      product: 'Master.dev Courses',
      offer:
        /^Free ([1-9]\d?) months of Master\.dev for all students enrolled in the GitHub Student Developer Pack\.$/,
      account: 'If you already have a Master.dev account, please login and return to this page.',
      summary: (months: string) =>
        `GitHub Student Developer Pack 学生可免费使用 Master.dev ${months} 个月。`,
    },
  ],
  [
    'https://www.gitkraken.com/github-student-developer-pack-bundle',
    {
      product: 'GitKraken Student',
      offer:
        /^Verified students get the GitKraken Student plan free for ([1-9]\d?) months through the GitHub Student Developer Pack\.$/,
      account:
        'You can use your existing GitKraken account and just connect it to your GitHub account to unlock the student benefits.',
      summary: (months: string) =>
        `通过 GitHub Student Developer Pack 认证的学生可免费使用 GitKraken Student 方案 ${months} 个月。`,
    },
  ],
  [
    'https://www.notion.com/startups',
    {
      product: 'Notion Business with Notion AI',
      offer: /^([1-9]\d?) months free with Notion AI included$/,
      account:
        'For non-paying Notion customers with under 100 employees, a valid business website, and a company domain email address.',
      summary: (months: string) =>
        `符合条件的未付费初创企业可免费试用含 Notion AI 的 Business 方案 ${months} 个月。`,
    },
  ],
]);

export const isTrialPage = (url: string) => trials.has(url);

export function trialFacts(deal: Deal, text: string) {
  const trial = trials.get(deal.merchantUrl);
  if (!trial || deal.offerType !== 'free_trial') return;
  const lines = text.split('\n');
  const matches = lines.flatMap((line, index) => {
    const months = trial.offer.exec(line)?.[1];
    if (!months || !new RegExp(`(?:^|\\D)${months}\\s*个月`).test(deal.plan.zh)) return [];
    // Notion lists multiple durations with different eligibility on adjacent lines.
    if (
      trial.product === 'Notion Business with Notion AI' &&
      (lines[index + 1] !== trial.account ||
        !text.includes('Business plan with Notion AI included'))
    )
      return [];
    return [
      {
        product: trial.product,
        offer: line,
        account: trial.account,
        summary: trial.summary(months),
      },
    ];
  });
  if (
    matches.length === 1 &&
    lines.some(
      (line) =>
        line === trial.account ||
        line.startsWith(`${trial.account} `) ||
        line === `No. ${trial.account}`,
    )
  )
    return matches[0];
}
