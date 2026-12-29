import { type DealView, dealState, pick } from '@deals/core';
import { ArrowRight, CalendarX2, Rss } from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { Link } from '@/i18n/navigation';
import { categoryName, deadline, dealHref, liveAlternatives, toLocale } from '@/lib/deal-view';
import { feedPath } from '@/lib/seo';

/** Keep the requested historical offer visible and link explicitly to current alternatives. */
export function EndedNotice({
  deal,
  deals,
  now,
}: {
  deal: DealView;
  deals: readonly DealView[];
  now: Date;
}) {
  const locale = toLocale(useLocale());
  const t = useTranslations('product');
  const td = useTranslations('deal');
  const fmt = useFormatter();
  if (dealState(deal, now) !== 'ended') return null;
  const { replacement, similar } = liveAlternatives(deals, deal, now);
  const due = deadline(deal, now, td, fmt);
  return (
    <aside className="space-y-2 rounded-xl border bg-muted px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="inline-flex items-center gap-2 font-semibold">
          <CalendarX2 className="size-4" aria-hidden="true" />
          {t('archive')}
        </h2>
        {due.secondary && (
          <span>
            {deal.observedEndedAt ? `${due.primary} · ` : ''}
            {due.secondary}
          </span>
        )}
        <span className="text-muted-foreground">{t('archiveHint')}</span>
      </div>
      {replacement && (
        <Link
          href={dealHref(replacement.product.slug, replacement.id)}
          className="inline-flex min-h-9 items-center gap-2 font-semibold underline underline-offset-4"
        >
          {t('replacement')} · {pick(replacement.plan, locale)}
          <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
        </Link>
      )}
      {similar.length > 0 && (
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <Link
            href={`/category/${deal.product.category}?status=live`}
            className="font-medium hover:underline"
          >
            {t('moreLive')} →
          </Link>
          {similar.map((other) => (
            <Link
              className="py-1 underline underline-offset-4"
              key={other.id}
              href={dealHref(other.product.slug, other.id)}
            >
              {other.product.name}
            </Link>
          ))}
        </div>
      )}
      {!replacement && !similar.length && (
        <Link
          className="inline-block py-1 font-medium underline underline-offset-4"
          href="/?status=live"
        >
          {t('allLive')}
        </Link>
      )}
    </aside>
  );
}

export function CategoryFeed({ category }: { category: DealView['product']['category'] }) {
  const locale = toLocale(useLocale());
  const t = useTranslations('product');
  return (
    <a
      className="inline-flex min-h-9 items-center gap-2 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
      href={feedPath(locale, category)}
    >
      <Rss className="size-4" aria-hidden="true" />
      {t('subscribe', { category: categoryName(category, locale) })}
    </a>
  );
}
