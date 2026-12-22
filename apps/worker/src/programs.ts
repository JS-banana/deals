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

// Compare both languages against the same complete program clause. Reject changed
// amounts, eligibility or time units instead of transplanting a new offer into a draft.
const azure = 'https://azure.microsoft.com/en-us/free/students/';
const tower = 'https://www.git-tower.com/education';
const raycast = 'https://www.raycast.com/pro';
const gitlab = 'https://about.gitlab.com/solutions/startups/';
const github = 'https://github.com/enterprise/startups';

const programs = new Map([
  [azure, 'Azure for Students'],
  [tower, 'Tower Pro'],
  [raycast, 'Raycast Pro'],
  [gitlab, 'GitLab Ultimate'],
  [github, 'GitHub Enterprise'],
]);
export const isProgramPage = (url: string, product: string) =>
  (trials.get(url)?.product ?? programs.get(url)) === product;

export function matchesProgram(deal: Deal, text: string, quote: string) {
  if (!deal.eligibility || deal.oneTime || !text.includes(quote)) return false;
  const summary = deal.benefitSummary?.zh;
  const lines = text.split('\n');
  switch (deal.merchantUrl) {
    case azure:
      return (
        deal.offerType === 'free_credit' &&
        deal.currency === 'USD' &&
        deal.estimatedValue === 100 &&
        quote === '$ 100 credit\nto use on Azure services within 12 months' &&
        lines.includes('Available only to full-time university students*') &&
        lines.includes('There is a limit of one account per person.') &&
        lines.includes(
          'Free (no credit card required) with a $100 credit, which can be used within 12 months on most Azure products.',
        ) &&
        deal.plan.zh === '学生额度 · 12 个月 · 每人 1 个账户' &&
        summary === '全日制大学生可获得 $100 云服务额度，须在 12 个月内使用。'
      );
    case tower: {
      const months = /^([1-9]\d?) months of Tower Pro, free$/.exec(quote)?.[1];
      return (
        !!months &&
        deal.offerType === 'free_trial' &&
        !deal.existingUsers &&
        lines.includes(quote) &&
        lines.includes('Currently enrolled at an accredited college or university') &&
        lines.includes('Not eligible: high school or secondary school students.') &&
        deal.plan.zh === `Pro 免费试用 · ${months} 个月` &&
        summary === `经认证的学院或大学在读学生可免费使用 Tower Pro ${months} 个月。`
      );
    }
    case raycast:
      return (
        deal.offerType === 'discount' &&
        !!deal.discountPercent &&
        quote ===
          `Yes, Raycast offers a Pro plan ${deal.discountPercent}% discount to verified students.` &&
        lines.some(
          (line) =>
            line.startsWith(quote) &&
            line.endsWith('only applies to the Raycast Pro plan, and not the Advanced AI add-on.'),
        ) &&
        deal.plan.zh === 'Pro · 学生优惠' &&
        !deal.existingUsers &&
        !deal.code
      );
    case gitlab: {
      const seats =
        /^Pre-Seed or Seed stage with up to \$5M in external funding\nNew customers only\nDuring Year One, you'll receive:\nFree Ultimate license for a year \(SaaS or self-managed\) up to ([1-9]\d*) seats$/.exec(
          quote,
        )?.[1];
      return (
        !!seats &&
        deal.offerType === 'free_trial' &&
        !deal.existingUsers &&
        text.includes(`\n${quote}\n`) &&
        deal.eligibility.zh.includes('$5M') &&
        deal.plan.zh === `Ultimate 首年免费 · 最多 ${seats} 席` &&
        summary === `符合融资条件的新客户可免费使用 Ultimate 一年，最多 ${seats} 席。`
      );
    }
    case github: {
      const match =
        /^Eligible startups receive (\$[1-9]\d{0,2}(?:,\d{3})*) in GitHub credits to use across the full GitHub Enterprise platform for up to ([1-9]\d?) months\.$/.exec(
          quote,
        );
      return (
        !!match &&
        deal.offerType === 'free_credit' &&
        lines.includes(quote) &&
        lines.includes(
          'Apply through a GitHub for Startups partner and be up and running in minutes.',
        ) &&
        deal.plan.zh === `初创企业额度 · 最长 ${match[2]} 个月` &&
        summary === `符合条件的初创企业可获最高 ${match[1]} 平台额度，有效期最长 ${match[2]} 个月。`
      );
    }
    default:
      return false;
  }
}
