import { CATEGORIES, pick } from '@deals/core';
import { BadgeCheck, CircleHelp, Rss } from 'lucide-react';
import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { TipForm } from '@/components/site/tip-form';
import { getLang } from '@/lib/data';
import { alternatesFor, feedPath } from '@/lib/seo';

export async function generateMetadata(): Promise<Metadata> {
  const [locale, t] = await Promise.all([getLang(), getTranslations('about')]);
  return { title: t('title'), description: t('lead'), alternates: alternatesFor('/about', locale) };
}

export default async function AboutPage() {
  const [locale, t] = await Promise.all([getLang(), getTranslations('about')]);
  return (
    <article className="mx-auto max-w-3xl divide-y px-5 leading-relaxed sm:px-8">
      <header className="space-y-4 py-9 sm:py-12">
        <h1 className="text-3xl font-semibold sm:text-4xl">{t('title')}</h1>
        <p className="text-lg">{t('lead')}</p>
        <p>{t('criteria')}</p>
      </header>
      <section className="space-y-4 py-7">
        <h2 className="text-xl font-semibold">{t('marks.title')}</h2>
        <p>{t('source')}</p>
        <dl className="space-y-4">
          {(['verified', 'unverified'] as const).map((mark) => {
            const Icon = mark === 'verified' ? BadgeCheck : CircleHelp;
            return (
              <div key={mark}>
                <dt className="flex items-center gap-2 font-semibold">
                  <Icon className="size-5" aria-hidden="true" />
                  {t(`marks.${mark}`)}
                </dt>
                <dd className="mt-1 pl-7 text-muted-foreground">{t(`marks.${mark}Body`)}</dd>
              </div>
            );
          })}
        </dl>
        <p>{t('pipeline')}</p>
      </section>
      {(['prices', 'time'] as const).map((key) => (
        <section key={key} className="space-y-2 py-7">
          <h2 className="text-xl font-semibold">{t(`${key}.title`)}</h2>
          <p>{t(`${key}.body`)}</p>
        </section>
      ))}
      <section id="rss" className="scroll-mt-20 space-y-3 py-7">
        <h2 className="flex items-center gap-2 text-xl font-semibold">
          <Rss className="size-5" aria-hidden="true" />
          {t('rss.title')}
        </h2>
        <p>
          {t('rss.scope')} {t('rss.body')}
        </p>
        <div className="flex flex-wrap items-center gap-x-5">
          <a href={feedPath(locale)} className="py-2 font-semibold underline underline-offset-4">
            {t('rss.all')}
          </a>
          {CATEGORIES.map((c) => (
            <a
              key={c.slug}
              href={feedPath(locale, c.slug)}
              className="py-2 underline underline-offset-4"
            >
              {pick(c.name, locale)}
            </a>
          ))}
        </div>
      </section>
      <section id="submit" className="scroll-mt-20 space-y-3 py-7">
        <h2 className="text-xl font-semibold">{t('feedback.title')}</h2>
        <p>{t('feedback.body')}</p>
        <div className="flex flex-wrap items-center gap-x-6 font-medium">
          <TipForm />
          <a
            className="py-2 underline underline-offset-4"
            href="https://github.com/JS-banana/deals/issues"
          >
            {t('feedback.github')}
          </a>
        </div>
      </section>
    </article>
  );
}
