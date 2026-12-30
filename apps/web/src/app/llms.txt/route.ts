import { CATEGORIES, TOPICS } from '@deals/core';
import { createTranslator } from 'next-intl';
import { siteUrl } from '@/lib/data';
import en from '../../../messages/en.json';

export const dynamic = 'force-dynamic';

/** Stable public entry points. Prices and availability belong to the individual offer pages. */
export function GET() {
  const t = createTranslator({ locale: 'en', messages: en });
  const link = (label: string, path: string) => `- [${label}](${siteUrl(path)})`;
  const lines = [
    `# ${t('meta.siteName')}`,
    '',
    `> ${t('about.lead')}`,
    '',
    t('about.criteria'),
    '',
    t('about.time.body'),
    '',
    link(t('nav.about'), '/about'),
    link(t('meta.home'), '/'),
    link('Deals currently running', '/?status=live'),
    link('中文站', '/zh'),
    link('中文收录标准', '/zh/about'),
    link(t('about.rss.title'), '/about#rss'),
    '',
    '## Categories',
    '',
    ...CATEGORIES.map((c) => link(c.name.en, `/category/${c.slug}`)),
    '',
    '## Collections',
    '',
    ...TOPICS.map((topic) => link(topic.title.en, `/topics/${topic.slug}`)),
    link(t('nav.events'), '/events'),
    '',
  ];
  return new Response(lines.join('\n'), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}
