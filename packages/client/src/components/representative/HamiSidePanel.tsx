/**
 * Hami side panel (BS-47) — the Hami screen's own side panel, in place of the
 * generic quick panels (files · Git · terminal mean nothing in the residence).
 * Story 63.3: one sheet, past conversations — light rows grouped in progress /
 * today / yesterday / this week / earlier; the open conversation carries a cyan
 * band; answering and question-waiting show. No engine badge, no message count.
 * Story 66.5: an unread conversation carries the session list's blue dot before its
 * title — the same row value, kept live by the same unread-change event.
 * (Its projects tab went with Story 63.3 — the Hami news bar and its pages carry
 * what needs a person now.)
 * QuickPanel provides the container (slide, resize, sides, the phone sheet).
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { History, Loader2, Search, X } from 'lucide-react';
import type { SessionListItem } from '@hammoc/shared';
import { useSessionStore } from '../../stores/sessionStore';
import { formatRelativeTime } from '../../utils/formatters';

/** The panel's header row: its title. */
export function HamiPanelTitle() {
  const { t } = useTranslation('common');
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-white dark:text-gray-100" data-testid="hami-panel-title">
      <History className="w-4 h-4 shrink-0" aria-hidden="true" />
      <span className="truncate">{t('hami.pastConversations')}</span>
    </span>
  );
}

// ── Past conversations ──────────────────────────────────────────────

export type PastGroup = 'active' | 'today' | 'yesterday' | 'week' | 'earlier';
const PAST_GROUPS: PastGroup[] = ['active', 'today', 'yesterday', 'week', 'earlier'];

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Which group a conversation goes in — a running or question-waiting one is "in progress" first. */
export function pastGroupOf(session: SessionListItem, now: Date): PastGroup {
  if (session.isStreaming || session.hasPendingQuestion) return 'active';
  const at = new Date(session.modified).getTime();
  const today = startOfDay(now);
  const day = 24 * 60 * 60 * 1000;
  if (at >= today) return 'today';
  if (at >= today - day) return 'yesterday';
  if (at >= today - 6 * day) return 'week';
  return 'earlier';
}

export function HamiPanelBody({ projectSlug, currentSessionId, onSelectSession }: {
  /** The residence */
  projectSlug: string;
  currentSessionId?: string;
  onSelectSession: (sessionId: string) => void;
}) {
  const { t, i18n } = useTranslation(['common', 'chat']);
  const { sessions, isLoading, isLoadingMore, hasMore, loadMoreSessions, searchSessions, clearSearch, fetchSessions, resetSearchState, searchQuery, isSearching } = useSessionStore();
  const [inputValue, setInputValue] = useState('');
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  // The same list the session panel reads — refreshed on open, a search reset on leave.
  useEffect(() => {
    setInputValue('');
    clearTimeout(debounceRef.current);
    if (useSessionStore.getState().searchQuery) clearSearch(projectSlug);
    else fetchSessions(projectSlug, { limit: 20, skipIfFresh: true });
  }, [projectSlug, clearSearch, fetchSessions]);
  useEffect(() => () => {
    clearTimeout(debounceRef.current);
    resetSearchState();
  }, [resetSearchState]);

  const onSearch = (value: string) => {
    setInputValue(value);
    clearTimeout(debounceRef.current);
    if (value.trim()) debounceRef.current = setTimeout(() => searchSessions(projectSlug, value.trim(), false), 300);
    else clearSearch(projectSlug);
  };

  const grouped = useMemo(() => {
    const now = new Date();
    const map = new Map<PastGroup, SessionListItem[]>();
    for (const s of sessions) {
      const g = pastGroupOf(s, now);
      map.set(g, [...(map.get(g) ?? []), s]);
    }
    return PAST_GROUPS.filter((g) => map.has(g)).map((g) => ({ group: g, items: map.get(g)! }));
  }, [sessions]);

  const timeOf = (session: SessionListItem, group: PastGroup) => {
    const date = new Date(session.modified);
    if (group === 'today' || group === 'active') return formatRelativeTime(session.modified);
    return group === 'yesterday'
      ? date.toLocaleTimeString(i18n.language, { hour: 'numeric', minute: '2-digit' })
      : date.toLocaleDateString(i18n.language, { month: 'short', day: 'numeric' });
  };

  return (
    <div className="flex flex-col h-full" data-testid="hami-panel-past">
      <SearchBox value={inputValue} onChange={onSearch} placeholder={t('hami.panel.searchPast')} />
      <div className="flex-1 overflow-y-auto px-3 pb-3" aria-live="polite">
        {isLoading || isSearching ? (
          <div className="flex items-center gap-2 justify-center py-8 text-sm text-gray-500 dark:text-gray-300" data-testid="hami-panel-loading">
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            <span>{t('loadingStatus')}</span>
          </div>
        ) : sessions.length === 0 ? (
          <p className="text-center text-sm text-gray-500 dark:text-gray-400 py-8">
            {searchQuery ? t('hami.panel.noPastResults') : t('hami.panel.noPast')}
          </p>
        ) : (
          <>
            {grouped.map(({ group, items }) => (
              <section key={group} className="mb-2" data-testid={`hami-past-group-${group}`}>
                <p className="px-1 mt-2 mb-1.5 text-[11px] font-medium text-gray-500">{t(`hami.panel.group.${group}`)}</p>
                {items.map((s) => {
                  const isCurrent = s.sessionId === currentSessionId;
                  return (
                    <button
                      key={s.sessionId}
                      type="button"
                      onClick={() => onSelectSession(s.sessionId)}
                      aria-current={isCurrent ? 'true' : undefined}
                      data-testid={`hami-past-${s.sessionId}`}
                      className={`relative w-full text-left px-3 py-2.5 mb-1 rounded-lg text-sm transition-colors ${
                        isCurrent ? 'bg-sky-500/10' : 'hover:bg-black/5 dark:hover:bg-white/5'
                      }`}
                    >
                      {isCurrent && <span aria-hidden="true" className="absolute left-0 top-2 bottom-2 w-0.5 rounded bg-sky-500 dark:bg-sky-400" />}
                      {/* The quick session panel's title line: the unread dot, then the title that shrinks first. */}
                      <span className={`flex items-center gap-1 min-w-0 ${isCurrent ? 'font-medium text-gray-900 dark:text-white' : 'text-gray-700 dark:text-gray-200'}`}>
                        {s.unread && (
                          <span
                            className="w-2 h-2 rounded-full bg-blue-500 dark:bg-blue-400 flex-shrink-0"
                            title={t('chat:sessionListItem.unread')}
                            aria-hidden="true"
                            data-testid="hami-past-unread"
                          />
                        )}
                        <span className="truncate min-w-0">{s.name || s.firstPrompt || t('hami.panel.untitled')}</span>
                        {/* The row's name is its content — the session list's row says it too. */}
                        {s.unread && <span className="sr-only">{t('chat:sessionListItem.unread')}</span>}
                      </span>
                      <span className="flex items-center gap-2 mt-0.5 text-xs text-gray-500 dark:text-gray-400 min-w-0">
                        {isCurrent && <span className="text-sky-700 dark:text-sky-300">{t('hami.panel.current')}</span>}
                        {/* A question only waits while its turn is open, so streaming comes with it —
                            the question wins, answering is streaming without one (RU-03.2.2 verify5 A). */}
                        {s.isStreaming && !s.hasPendingQuestion && (
                          <span className="inline-flex items-center gap-1" data-testid="hami-past-answering">
                            <span className="w-1.5 h-1.5 rounded-full bg-green-500 dark:bg-green-400" aria-hidden="true" />
                            {t('hami.panel.answering')}
                          </span>
                        )}
                        {s.hasPendingQuestion && (
                          <span className="px-1.5 rounded bg-sky-100 text-sky-800 dark:bg-sky-900/50 dark:text-sky-300" data-testid="hami-past-question">
                            {t('hami.panel.questionWaiting')}
                          </span>
                        )}
                        {!isCurrent && <span className="truncate">{timeOf(s, group)}</span>}
                      </span>
                    </button>
                  );
                })}
              </section>
            ))}
            {hasMore && (
              <button
                type="button"
                onClick={() => loadMoreSessions(projectSlug)}
                disabled={isLoadingMore}
                className="w-full py-2 text-sm text-sky-700 hover:text-sky-800 dark:text-sky-300 dark:hover:text-sky-200 disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {isLoadingMore && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
                {t('hami.panel.loadMore')}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder: string }) {
  const { t } = useTranslation('common');
  return (
    <div className="px-3 pt-3 pb-2" role="search">
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" aria-hidden="true" />
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape' && value) { e.stopPropagation(); onChange(''); } }}
          placeholder={placeholder}
          aria-label={placeholder}
          className="w-full pl-9 pr-8 py-2 text-sm rounded-lg border bg-white border-gray-300 text-gray-900 placeholder-gray-400
                     dark:bg-surface-field dark:border-surface-line-strong dark:text-white dark:placeholder-gray-500
                     focus:outline-none focus:ring-2 focus:ring-sky-500"
        />
        {value && (
          <button
            type="button"
            onClick={() => onChange('')}
            className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
            aria-label={t('hami.panel.clearSearch')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}
