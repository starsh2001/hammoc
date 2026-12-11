/**
 * HamiNewsChips — Hami's news chips, "to decide N" and "unread N" (Story 63.3,
 * shared with the project list's Hami card in Story 63.6 — Epic 63 hard constraint 8),
 * and "automation N" — every project's runs at a glance (owner request 2026-10-21):
 * the runs executing plus the stops a person resumes, red while an error stopped one,
 * amber while one is paused.
 * The numbers come from the representative summary only (one number, one source —
 * Epic 63 decision 6). A zero chip stays, dimmed. A chip opens its page in the
 * residence; on that page it reads as the current one. Opening a chip reads nothing.
 * Moving from one news page to another replaces the history entry, so the page's
 * back still returns to where the news pages were entered from (a Hami conversation,
 * the project list) — not to the chip opened before.
 * The summary's live updates go to the `dashboard` room, joined while the chips are
 * on screen.
 */

import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ClipboardCheck, Inbox, ListOrdered, type LucideIcon } from 'lucide-react';
import type { RepresentativeSummary } from '@hammoc/shared';
import { useRepresentativeSummary } from '../../hooks/useRepresentativeSummary';
import { useDashboardStore } from '../../stores/dashboardStore';

interface HamiNewsChipsProps {
  /** The residence */
  projectSlug: string;
}

const NEWS_PAGES = ['decisions', 'unread', 'runs'] as const;
type NewsPage = (typeof NEWS_PAGES)[number];

/** History state of a news page reached from another news page. */
export interface HamiNewsPageState {
  /** The first news page of this visit was opened by address — back has no in-app screen to return to. */
  openedByAddress?: boolean;
}

type ChipTone = 'decisions' | 'unread' | 'error' | 'hold' | 'running' | 'zero';

const CHIP_TONES: Record<ChipTone, string> = {
  decisions: 'bg-violet-100 text-violet-800 dark:bg-violet-500/15 dark:text-violet-200',
  unread: 'bg-gray-100 text-gray-800 dark:bg-surface-sunken dark:text-gray-200',
  error: 'bg-red-100 text-red-800 dark:bg-red-500/15 dark:text-red-200',
  hold: 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-200',
  running: 'bg-blue-100 text-blue-800 dark:bg-blue-500/15 dark:text-blue-200',
  zero: 'bg-gray-100/60 text-gray-400 dark:bg-white/5 dark:text-gray-500',
};

/** The runs chip's number — what the runs page lists, the ended ones aside. */
export function hamiRunsCount(summary: RepresentativeSummary | undefined): number {
  const runs = summary?.runs;
  return runs ? runs.running + runs.paused + runs.errors : 0;
}

/** The runs chip's tone: the most pressing state among the runs it counts. */
function runsTone(summary: RepresentativeSummary | undefined): ChipTone {
  const runs = summary?.runs;
  if (!runs || hamiRunsCount(summary) === 0) return 'zero';
  return runs.errors > 0 ? 'error' : runs.paused > 0 ? 'hold' : 'running';
}

export function HamiNewsChips({ projectSlug }: HamiNewsChipsProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const location = useLocation();
  const { pathname } = location;
  const onNewsPage = NEWS_PAGES.some((page) => pathname === `/project/${projectSlug}/${page}`);
  const summary = useRepresentativeSummary();

  useEffect(() => {
    const { subscribe, unsubscribe } = useDashboardStore.getState();
    subscribe();
    return unsubscribe;
  }, []);

  const open = (path: string) => {
    if (!onNewsPage) return navigate(path);
    // Keep "opened by address" across the swap — HamiPageFrame's back reads it.
    const openedByAddress = location.key === 'default' || (location.state as HamiNewsPageState | null)?.openedByAddress === true;
    navigate(path, { replace: true, state: { openedByAddress } satisfies HamiNewsPageState });
  };

  const chip = (page: NewsPage, count: number, label: string, Icon: LucideIcon, toneName: ChipTone) => {
    const path = `/project/${projectSlug}/${page}`;
    const current = pathname === path;
    const tone = CHIP_TONES[count > 0 ? toneName : 'zero'];
    return (
      <button
        type="button"
        onClick={() => { if (!current) open(path); }}
        aria-current={current ? 'page' : undefined}
        data-testid={`hami-news-${page}`}
        data-zero={count === 0 ? 'true' : undefined}
        data-tone={count > 0 ? toneName : 'zero'}
        className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-sm transition-colors hover:brightness-95 ${tone} ${
          current ? 'ring-2 ring-sky-500 dark:ring-sky-400' : ''
        }`}
      >
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{label}</span>
      </button>
    );
  };

  const runs = hamiRunsCount(summary);
  return (
    <>
      {chip('decisions', summary?.decisions ?? 0, t('dashboard.representativeDecisions', { count: summary?.decisions ?? 0 }), ClipboardCheck, 'decisions')}
      {chip('unread', summary?.unread ?? 0, t('dashboard.representativeUnread', { count: summary?.unread ?? 0 }), Inbox, 'unread')}
      {chip('runs', runs, t('dashboard.representativeRuns', { count: runs }), ListOrdered, runsTone(summary))}
    </>
  );
}
