import { connection } from 'next/server';
import { getTranslations } from 'next-intl/server';
import { Link } from '@/i18n/navigation';
import { cn } from '@/lib/utils';
import { Brand } from './brand';
import { CommandSearch } from './command-search';
import { LocaleSwitch } from './locale-switch';
import { SavedLink } from './saved-link';
import { ThemeToggle } from './theme-toggle';

export async function SiteHeader({ winter = false }: { winter?: boolean }) {
  // The language switch includes the request's query in its server-rendered href.
  await connection();
  const t = await getTranslations('nav');
  const navItem =
    'h-9 items-center rounded-md px-3 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50';
  return (
    <>
      <a
        href="#content"
        className="sr-only z-50 rounded-md bg-background px-3 py-2 focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
      >
        {t('skip')}
      </a>
      <header
        className={cn(
          'sticky top-0 z-40 border-b backdrop-blur-md',
          // In winter the header is frosted glass over the page-wide sky instead of a solid bar.
          winter
            ? 'border-white/70 bg-background/55 shadow-[0_1px_3px_-1px_oklch(0.42_0.06_222_/_0.12)] backdrop-blur-xl backdrop-saturate-150 dark:border-white/[0.08] dark:bg-background/60 dark:shadow-[0_1px_3px_-1px_oklch(0_0_0_/_0.4)]'
            : 'bg-background/85 supports-[backdrop-filter]:bg-background/70',
        )}
      >
        <div className="mx-auto flex h-16 max-w-7xl items-center gap-1 px-2 min-[360px]:px-4 sm:gap-6 sm:px-6 lg:px-8">
          <Brand winter={winter} />
          <nav aria-label={t('label')} className="hidden items-center sm:flex">
            <Link href="/events" className={cn(navItem, 'inline-flex')}>
              {t('events')}
            </Link>
            <Link href="/about" className={cn(navItem, 'hidden md:inline-flex')}>
              {t('about')}
            </Link>
            <a
              href="https://github.com/JS-banana/deals"
              className={cn(navItem, 'hidden lg:inline-flex')}
            >
              GitHub
            </a>
          </nav>
          <div className="ml-auto flex items-center gap-1 sm:gap-1.5">
            <CommandSearch />
            <SavedLink />
            <LocaleSwitch />
            <ThemeToggle />
          </div>
        </div>
      </header>
    </>
  );
}
