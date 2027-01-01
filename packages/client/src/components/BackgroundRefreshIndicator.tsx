/**
 * BackgroundRefreshIndicator - Small inline indicator for background data refresh
 * Appears when cached/stale data is visible while fresh data loads in the background.
 *
 * Story 66.4 (AC 1, 2): given the list's state (`listState`), it says where the list shown
 * stands, in the same spot: a re-read under way (the spinner at once; after a moment, how old
 * the list is), a re-read that failed (when it was last confirmed), or a stored copy drawn while
 * the server could not be reached (when it was stored).
 */

import { useEffect, useState } from 'react';
import { AlertTriangle, CloudOff, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { ReadSource } from '../services/api/client';
import { useDelayedFlag } from '../hooks/useDelayedFlag';
import { formatDateTime, formatTime } from '../utils/formatters';

/** How long a re-read runs before its text (and the list's dimming) shows. */
export const LIST_STATE_DELAY_MS = 300;

/** The list's state: where the list shown came from (null — nothing drawn yet), and whether its last read failed. */
export interface ListState {
  source: ReadSource | null;
  failed: boolean;
}

interface BackgroundRefreshIndicatorProps {
  isRefreshing: boolean;
  className?: string;
  /** Story 66.4: a list screen's state — without it the indicator is the spinner alone, as before. */
  listState?: ListState;
  /** The text's (and the offline icon's) color — on a dark header, a light one. */
  textClassName?: string;
}

export function BackgroundRefreshIndicator({
  isRefreshing,
  className = '',
  listState,
  textClassName = 'text-gray-500 dark:text-gray-400',
}: BackgroundRefreshIndicatorProps) {
  if (listState) return <ListStateIndicator reading={isRefreshing} state={listState} className={`${className} ${textClassName}`} />;
  return isRefreshing ? <Spinner className={className} /> : null;
}

function Spinner({ className }: { className: string }) {
  const { t } = useTranslation('common');
  return (
    <span
      className={`inline-flex items-center ${className}`}
      role="status"
      aria-label={t('backgroundRefreshAria')}
    >
      <SpinIcon />
    </span>
  );
}

const ICON = 'w-3.5 h-3.5 flex-shrink-0';
const SpinIcon = () => <Loader2 className={`${ICON} text-blue-500 dark:text-blue-400 animate-spin`} aria-hidden="true" />;

/** A clock time in the app language — with the date when it is not today (a tab left open overnight). */
function clockTime(at: number, now: number): string {
  return new Date(at).toDateString() === new Date(now).toDateString()
    ? formatTime(at, { hour: '2-digit', minute: '2-digit' })
    : formatDateTime(at, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** How old the list is: seconds, then minutes, then the clock time — never "600 seconds ago". */
function ageText(t: TFunction, asOf: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - asOf) / 1000));
  if (seconds < 60) return t('listState.secondsAgo', { count: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t('listState.minutesAgo', { count: minutes });
  return t('listState.asOf', { time: clockTime(asOf, now) });
}

/** Re-renders every second while `active` — only this indicator, never the list. */
function useSecondTick(active: boolean): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [active]);
}

function ListStateIndicator({ reading, state, className }: { reading: boolean; state: ListState; className: string }) {
  const { t } = useTranslation('common');
  const late = useDelayedFlag(reading, LIST_STATE_DELAY_MS);
  const { source, failed } = state;
  const counting = late && source?.origin === 'server';
  useSecondTick(counting);
  // Nothing drawn yet: the page shows its skeleton or error — the spinner alone, as before.
  if (!source) return reading ? <Spinner className={className} /> : null;
  const now = Date.now();

  let icon: 'spin' | 'failed' | 'offline';
  let text: string | null;
  if (source.origin === 'copy') {
    icon = reading ? 'spin' : 'offline';
    text = t('listState.offlineCopy', { time: clockTime(source.asOf, now) });
  } else if (reading) {
    icon = 'spin';
    text = counting ? ageText(t, source.asOf, now) : null;
  } else if (failed) {
    icon = 'failed';
    text = t('listState.refreshFailed', { time: clockTime(source.asOf, now) });
  } else {
    return null;
  }

  return (
    <span
      // Gives way first on a narrow screen: it takes only the room its neighbours leave (no basis of
      // its own, so the list name and the buttons keep their full width — a shrink factor would still
      // hand them a pixel or two and truncate their labels), and its text folds inside that room.
      className={`inline-flex min-w-0 flex-1 overflow-hidden items-center gap-1 ${className}`}
      role="status"
      aria-label={text ?? t('backgroundRefreshAria')}
      title={text ?? undefined}
      data-testid="list-state"
      data-list-state={icon}
    >
      {icon === 'spin' && <SpinIcon />}
      {icon === 'failed' && <AlertTriangle className={`${ICON} text-amber-500 dark:text-amber-400`} aria-hidden="true" />}
      {icon === 'offline' && <CloudOff className={ICON} aria-hidden="true" />}
      {text && <span className="min-w-0 truncate text-xs font-normal">{text}</span>}
    </span>
  );
}
