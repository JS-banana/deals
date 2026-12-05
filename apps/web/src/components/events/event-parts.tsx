import { type DealEvent, pick } from '@deals/core';
import { ArrowRight, CalendarDays } from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { WinterCanvas } from '@/components/site/winter-canvas';
import { Link } from '@/i18n/navigation';
import {
  dayLabel,
  eventPhase,
  eventRange,
  isPastEventDay,
  relativeDay,
  toLocale,
} from '@/lib/deal-view';
import { cn } from '@/lib/utils';

type EventLike = Pick<DealEvent, 'kind' | 'startsOn' | 'endsOn' | 'keyDates'>;

const PILL = {
  hero: 'bg-hero-foreground/10 text-hero-foreground',
  card: 'bg-muted text-foreground',
} as const;

/** Key dates with a relative label computed on the server ("in 7 days", "today", "passed"). */
export function EventDates({
  event,
  now,
  variant = 'card',
  showRange = true,
  hidePassed = false,
}: {
  event: EventLike;
  now: Date;
  variant?: keyof typeof PILL | 'inline';
  showRange?: boolean;
  hidePassed?: boolean;
}) {
  const t = useTranslations('dates');
  const fmt = useFormatter();
  const locale = toLocale(useLocale());
  const range = eventRange(event, now, fmt);
  const phase = eventPhase(event, now);
  const dates = hidePassed
    ? event.keyDates.filter((key) => !isPastEventDay(key.date, now))
    : event.keyDates;
  if (!(range && showRange) && dates.length === 0) return null;
  if (variant === 'inline') {
    return (
      <ul className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs text-muted-foreground sm:text-sm dark:text-white/75">
        {range && showRange && <li>{range}</li>}
        {dates.map((key) => (
          <li key={key.date}>
            {pick(key.label, locale)} {dayLabel(key.date, now, fmt)}
            {phase !== 'ended' && (
              <>
                {' '}
                <span className="font-medium text-foreground dark:text-white">
                  · {relativeDay(key.date, now, t)}
                </span>
              </>
            )}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <ul className="flex flex-wrap gap-2">
      {range && showRange && (
        <li
          className={cn(
            'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm',
            PILL[variant],
          )}
        >
          <CalendarDays className="size-4 shrink-0 opacity-70" aria-hidden="true" />
          <span className="tabular-nums">{range}</span>
        </li>
      )}
      {dates.map((key) => (
        <li
          key={key.date}
          className={cn(
            'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm',
            PILL[variant],
          )}
        >
          <span>{pick(key.label, locale)}</span>
          <span className="tabular-nums opacity-80">{dayLabel(key.date, now, fmt)}</span>
          {phase !== 'ended' && (
            <span className="font-medium tabular-nums">· {relativeDay(key.date, now, t)}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Event card for the events index. The running event gets the hero treatment. */
export function EventCard({
  event,
  count,
  now,
  highlight = false,
  winter = false,
}: {
  event: EventLike & Pick<DealEvent, 'slug' | 'name' | 'tagline'>;
  count: number;
  now: Date;
  highlight?: boolean;
  winter?: boolean;
}) {
  const t = useTranslations('events');
  const locale = toLocale(useLocale());
  const phase = eventPhase(event, now);
  return (
    <Link
      href={`/events/${event.slug}`}
      className={cn(
        'group/event relative flex h-full flex-col gap-4 overflow-hidden rounded-2xl border p-5 transition-[border-color,box-shadow] outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
        highlight
          ? winter
            ? 'winter-hero-dark border-white/10 text-hero-foreground hover:shadow-lg'
            : 'border-transparent bg-hero text-hero-foreground hover:shadow-lg'
          : 'bg-card hover:border-foreground/20 hover:shadow-md',
      )}
    >
      {highlight && winter && <WinterCanvas density="card" tone="dark" />}
      <span className="relative space-y-1.5">
        {event.kind === 'seasonal' && (
          <span
            className={cn(
              'inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold',
              highlight
                ? 'bg-brand text-brand-foreground'
                : 'bg-secondary text-secondary-foreground',
            )}
          >
            {t(`phase.${phase}`)}
          </span>
        )}
        <span className="block text-xl font-semibold">{pick(event.name, locale)}</span>
        <span
          className={cn(
            'block text-sm',
            highlight ? 'text-hero-foreground/75' : 'text-muted-foreground',
          )}
        >
          {pick(event.tagline, locale)}
        </span>
      </span>
      <div className="relative">
        <EventDates event={event} now={now} variant={highlight ? 'hero' : 'card'} />
      </div>
      <span className="relative mt-auto flex items-center justify-between pt-1 text-sm">
        <span
          className={cn(
            'tabular-nums',
            highlight ? 'text-hero-foreground/75' : 'text-muted-foreground',
          )}
        >
          {t('dealCount', { count })}
        </span>
        <span className="inline-flex items-center gap-1 font-medium">
          {t('open')}
          <ArrowRight
            className="size-4 transition-transform group-hover/event:translate-x-0.5"
            aria-hidden="true"
          />
        </span>
      </span>
    </Link>
  );
}

/** Compact hero for a single event page. */
export function EventHero({
  event,
  count,
  now,
  winter = false,
  endedCta = null,
}: {
  event: EventLike & Pick<DealEvent, 'slug' | 'name' | 'tagline'>;
  count: number;
  now: Date;
  winter?: boolean;
  endedCta?: { href: string; label: string } | null;
}) {
  const t = useTranslations('events');
  const locale = toLocale(useLocale());
  const phase = eventPhase(event, now);
  return (
    <section
      aria-labelledby="event-title"
      className={cn(
        'relative overflow-hidden rounded-3xl text-hero-foreground',
        winter ? 'winter-hero-dark' : 'bg-hero',
      )}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(60%_90%_at_95%_0%,color-mix(in_oklch,var(--brand)_22%,transparent),transparent)]"
      />
      {winter && <WinterCanvas density="card" tone="dark" interactive />}
      <div className="relative space-y-4 p-6 sm:p-8">
        {event.kind === 'seasonal' && (
          <p className="inline-flex items-center gap-2 rounded-full bg-brand px-3 py-1 text-xs font-semibold text-brand-foreground">
            {t(`phase.${phase}`)}
          </p>
        )}
        <div className="space-y-2">
          <h1 id="event-title" className="text-3xl font-semibold text-balance sm:text-4xl">
            {pick(event.name, locale)}
          </h1>
          <p className="max-w-2xl text-hero-foreground/75">{pick(event.tagline, locale)}</p>
        </div>
        <EventDates event={event} now={now} variant="hero" />
        <p className="text-sm text-hero-foreground/75 tabular-nums">{t('dealCount', { count })}</p>
        {phase === 'ended' && endedCta && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-hero-foreground/15 pt-4 text-sm">
            <p className="text-hero-foreground/80">{t('endedNotice')}</p>
            <Link
              href={`/events/${event.slug}?status=ended`}
              className="rounded-sm font-medium underline underline-offset-4 hover:text-hero-foreground/80 focus-visible:ring-3 focus-visible:ring-brand/50"
            >
              {t('viewPastPrices')}
            </Link>
            <Link
              href={endedCta.href}
              className="group/cta inline-flex items-center gap-1.5 rounded-full bg-brand px-3.5 py-1.5 text-xs font-semibold text-brand-foreground transition-opacity hover:opacity-90 focus-visible:ring-3 focus-visible:ring-brand/50"
            >
              <span>{endedCta.label}</span>
              <ArrowRight
                className="size-3.5 transition-transform group-hover/cta:translate-x-0.5"
                aria-hidden="true"
              />
            </Link>
          </div>
        )}
      </div>
    </section>
  );
}
