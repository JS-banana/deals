import { type DealEvent, type ListFilters, pick } from '@deals/core';
import { ArrowRight, BookOpen, Rss, Sparkles } from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { EventDates } from '@/components/events/event-parts';
import { TipForm } from '@/components/site/tip-form';
import { Link } from '@/i18n/navigation';
import { dayLabel, eventPhase, isPastEventDay, relativeDay, toLocale } from '@/lib/deal-view';
import { cn } from '@/lib/utils';
import { HeroSearch } from './hero-search';
import { HolidayTrees } from './winter-scene';

/**
 * Centered editorial hero with a subtle micro-grid backdrop, seasonal showcase atmosphere,
 * live deal summary and primary search.
 */
export function Hero({
  event,
  filters,
  activeCount,
  liveCount,
  now,
  winter,
}: {
  event: (DealEvent & { id: number }) | null;
  filters: ListFilters;
  activeCount: number;
  liveCount: number;
  now: Date;
  /** Winter sky and snow live on the page (locale layout); the hero stays transparent over them. */
  winter: boolean;
}) {
  const t = useTranslations('hero');
  const tp = useTranslations('events.phase');
  const td = useTranslations('dates');
  const fmt = useFormatter();
  const locale = toLocale(useLocale());
  const phase = event?.kind === 'seasonal' ? eventPhase(event, now) : null;
  const title = event ? pick(event.name, locale) : t('genericTitle');
  const nav = useTranslations('nav');
  const hasUpcomingKeyDate = event?.keyDates.some((key) => !isPastEventDay(key.date, now)) ?? false;
  const fallbackEnd =
    !hasUpcomingKeyDate && phase !== 'ended' && event?.endsOn && !isPastEventDay(event.endsOn, now)
      ? event.endsOn
      : null;

  return (
    <section
      aria-labelledby="hero-title"
      className={cn(
        'relative overflow-hidden text-foreground',
        !winter && 'border-b border-border/70 bg-background',
      )}
    >
      <div
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute inset-0 bg-[size:40px_40px] [mask-image:radial-gradient(ellipse_75%_85%_at_50%_35%,#000_55%,transparent_100%)]',
          winter
            ? 'bg-[linear-gradient(to_right,oklch(0.32_0.04_215_/_5%)_1px,transparent_1px),linear-gradient(to_bottom,oklch(0.32_0.04_215_/_5%)_1px,transparent_1px)] dark:bg-[linear-gradient(to_right,oklch(1_0_0_/_5%)_1px,transparent_1px),linear-gradient(to_bottom,oklch(1_0_0_/_5%)_1px,transparent_1px)]'
            : 'bg-[linear-gradient(to_right,color-mix(in_oklch,var(--foreground)_5%,transparent)_1px,transparent_1px),linear-gradient(to_bottom,color-mix(in_oklch,var(--foreground)_5%,transparent)_1px,transparent_1px)]',
        )}
      />
      {!winter && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(55%_65%_at_50%_0%,color-mix(in_oklch,var(--brand)_26%,transparent),transparent)] dark:bg-[radial-gradient(55%_65%_at_50%_0%,color-mix(in_oklch,var(--brand)_14%,transparent),transparent)]"
        />
      )}
      <div
        className={cn(
          'relative z-10 mx-auto flex max-w-4xl flex-col items-center px-4 text-center sm:px-6',
          winter ? 'pt-7 pb-6 sm:pt-9 sm:pb-7' : 'pt-6 pb-6 sm:pt-9 sm:pb-7',
        )}
      >
        {event && (phase || hasUpcomingKeyDate || fallbackEnd) && (
          <Link
            href={`/events/${event.slug}`}
            className={cn(
              'group/pill inline-flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1 rounded-2xl border px-4 py-2 text-xs backdrop-blur-md transition-[border-color,background-color,box-shadow] focus-visible:ring-3 sm:rounded-full sm:px-4 sm:py-1.5 sm:text-sm',
              winter
                ? 'border-white/75 bg-white/70 text-foreground shadow-[0_6px_20px_-10px_oklch(0.45_0.06_220_/_0.35),inset_0_1px_0_white] hover:border-white hover:bg-white/90 focus-visible:ring-ring/50 dark:border-white/15 dark:bg-white/[0.09] dark:text-white/90 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.18)] dark:hover:border-white/30 dark:hover:bg-white/[0.14] dark:focus-visible:ring-brand/50'
                : 'border-border/80 bg-card/85 shadow-2xs hover:border-foreground/25 hover:shadow-xs focus-visible:ring-ring/50',
            )}
          >
            <span className="font-semibold">{title}</span>
            {winter && (
              <Sparkles
                className="size-3.5 shrink-0 text-live-foreground dark:text-brand"
                aria-hidden="true"
              />
            )}
            {phase && (
              <span
                className={cn(
                  'inline-flex items-center gap-1.5 font-semibold',
                  winter ? 'text-live-foreground dark:text-brand' : 'text-live-foreground',
                )}
              >
                <span
                  className={cn(
                    'size-1.5 rounded-full',
                    winter ? 'bg-live-foreground dark:bg-brand' : 'bg-live-foreground',
                  )}
                  aria-hidden="true"
                />
                {tp(phase)}
              </span>
            )}
            {hasUpcomingKeyDate ? (
              <EventDates event={event} now={now} variant="inline" showRange={false} hidePassed />
            ) : fallbackEnd ? (
              <span className="text-xs text-muted-foreground sm:text-sm dark:text-white/75">
                {t('endsOn', { date: dayLabel(fallbackEnd, now, fmt) })}{' '}
                <span className="font-medium text-foreground tabular-nums dark:text-white">
                  · {relativeDay(fallbackEnd, now, td)}
                </span>
              </span>
            ) : null}
            <ArrowRight
              className={cn(
                'size-3.5 shrink-0 transition-transform group-hover/pill:translate-x-0.5',
                winter
                  ? 'text-muted-foreground group-hover/pill:text-foreground dark:text-white/65 dark:group-hover/pill:text-white'
                  : 'text-muted-foreground group-hover/pill:text-foreground',
              )}
              aria-hidden="true"
            />
          </Link>
        )}
        <h1
          id="hero-title"
          className={cn(
            'mt-4 text-3xl font-bold tracking-tight text-balance sm:text-5xl sm:leading-[1.12]',
            winter
              ? 'text-foreground dark:text-white dark:drop-shadow-[0_2px_20px_rgba(0,0,0,0.28)]'
              : 'text-foreground',
          )}
        >
          {t('genericTitle')}
        </h1>
        <p
          className={cn(
            'mt-3 max-w-2xl text-sm text-pretty sm:text-base',
            winter ? 'text-foreground/70 dark:text-white/75' : 'text-muted-foreground',
          )}
        >
          <span className="block text-base font-medium text-foreground sm:text-lg dark:text-white">
            {t('genericText')}
          </span>
          <span className="mt-1.5 inline-flex flex-wrap justify-center gap-x-2 tabular-nums">
            {t('subtitleCount', { count: activeCount })}
            <span aria-hidden="true">·</span>
            <Link
              href="/?status=live#catalog"
              className="font-medium underline decoration-current/40 underline-offset-4 hover:decoration-current"
            >
              {t('liveCount', { count: liveCount })}
            </Link>
          </span>
        </p>
        <div className="mt-4 flex w-full justify-center sm:mt-5">
          <HeroSearch filters={filters} winter={winter} />
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-center gap-x-3 text-sm font-medium text-foreground/85 sm:gap-x-6 dark:text-white/90 max-[380px]:[&_svg]:hidden">
          <Link href="/about" className="inline-flex min-h-10 items-center gap-1.5 hover:underline">
            <BookOpen className="size-4" aria-hidden="true" />
            {nav('about')}
          </Link>
          <Link
            href="/about#rss"
            className="inline-flex min-h-10 items-center gap-1.5 hover:underline"
          >
            <Rss className="size-4" aria-hidden="true" />
            {nav('rss')}
          </Link>
          <TipForm />
        </div>
      </div>
      {winter && <HolidayTrees />}
    </section>
  );
}
