/**
 * SessionQuickAccessPanel Component
 * Content-only panel for quick session switching (rendered inside QuickPanel)
 * Includes search functionality for finding sessions without leaving chat
 * [Source: Story 5.7 - Task 2, Story 19.1 - Task 4, Story 23.3 - Task 2]
 */

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MessageSquare, Loader2, Search, X, Tag, ListOrdered } from 'lucide-react';
import { useSessionStore } from '../stores/sessionStore';
import { formatRelativeTime } from '../utils/formatters';

interface SessionQuickAccessPanelProps {
  projectSlug: string;
  currentSessionId?: string;
  onSelectSession: (sessionId: string) => void;
  /** Auto-focus search input on mount (mobile only — desktop preserves chat focus) */
  autoFocusSearch?: boolean;
}

export function SessionQuickAccessPanel({
  projectSlug,
  currentSessionId,
  onSelectSession,
  autoFocusSearch = false,
}: SessionQuickAccessPanelProps) {
  const { t } = useTranslation('chat');
  const {
    sessions,
    isLoading,
    isLoadingMore,
    hasMore,
    loadMoreSessions,
    searchSessions,
    clearSearch,
    fetchSessions,
    resetSearchState,
    searchQuery,
    isSearching,
  } = useSessionStore();

  const [inputValue, setInputValue] = useState('');
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const projectSlugRef = useRef(projectSlug);
  projectSlugRef.current = projectSlug;

  // On mount / projectSlug change: reset local input and refresh sessions.
  // Uses skipIfFresh to avoid redundant fetches when panel is reopened quickly.
  useEffect(() => {
    setInputValue('');
    clearTimeout(debounceRef.current);
    const { searchQuery: sq } = useSessionStore.getState();
    if (sq) {
      // Active search exists — clear it and re-fetch
      clearSearch(projectSlug);
    } else {
      // No search — just refresh, skip if data is fresh
      fetchSessions(projectSlug, { limit: 20, skipIfFresh: true });
    }
  }, [projectSlug, clearSearch, fetchSessions]);

  // On unmount: reset search state without triggering a fetch
  useEffect(() => {
    return () => {
      clearTimeout(debounceRef.current);
      resetSearchState();
    };
  }, []); // empty deps = cleanup only on unmount

  const handleSearchChange = (value: string) => {
    setInputValue(value);
    clearTimeout(debounceRef.current);
    if (value.trim()) {
      debounceRef.current = setTimeout(() => {
        searchSessions(projectSlug, value.trim(), false);
      }, 300);
    } else {
      clearSearch(projectSlug);
    }
  };

  const handleClearSearch = () => {
    setInputValue('');
    clearTimeout(debounceRef.current);
    clearSearch(projectSlug);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape' && inputValue) {
      e.stopPropagation();
      handleClearSearch();
    }
  };

  return (
    <div className="flex flex-col h-full">
      {/* Search input */}
      <div className="px-4 pt-3 pb-2" role="search">
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400" aria-hidden="true" />
          <input
            type="text"
            value={inputValue}
            onChange={(e) => handleSearchChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t('session.searchPlaceholder')}
            className="w-full pl-8 pr-7 py-1.5 text-sm text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-gray-500 bg-gray-100 dark:bg-surface-raised border border-gray-300 dark:border-surface-line rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            aria-label={t('session.searchPlaceholder')}
            autoFocus={autoFocusSearch}
            data-testid="search-input"
          />
          {inputValue && (
            <button
              onClick={handleClearSearch}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 rounded"
              aria-label={t('session.clearSearch')}
              data-testid="clear-search-button"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Session list */}
      <div className="flex-1 overflow-y-auto p-4 pt-2 space-y-2" aria-live="polite">
        {isLoading || isSearching ? (
          <div className="flex items-center gap-2 justify-center py-8 text-sm text-gray-500 dark:text-gray-300" data-testid="loading-indicator">
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            <span>{isSearching ? t('session.searching') : t('common:loadingStatus')}</span>
          </div>
        ) : sessions.length === 0 && searchQuery ? (
          <p className="text-center text-gray-500 dark:text-gray-300 py-8" data-testid="search-no-results">
            {t('session.searchNoResults')}
          </p>
        ) : sessions.length === 0 ? (
          <p className="text-center text-gray-500 dark:text-gray-300 py-8" data-testid="empty-state">
            {t('sessionQuickAccess.empty')}
          </p>
        ) : (
          <>
            {sessions.map((session) => {
              const isCurrent = session.sessionId === currentSessionId;
              // Absent provider = legacy claude session.
              const isCodexSession = session.provider === 'codex';
              const engineName = isCodexSession ? 'Codex' : 'Claude';
              return (
                <button
                  key={session.sessionId}
                  onClick={() => onSelectSession(session.sessionId)}
                  className={`w-full text-left p-3 rounded-lg border transition-colors
                    focus:outline-none focus:ring-2 focus:ring-blue-500
                    ${isCurrent
                      ? 'border-l-4 border-l-blue-500 bg-blue-50 dark:bg-blue-900/20 border-gray-300 dark:border-surface-line'
                      : 'border-gray-300 dark:border-surface-line hover:border-blue-500 dark:hover:border-blue-400'
                    }`}
                  data-testid={`session-item-${session.sessionId}`}
                  aria-current={isCurrent ? 'true' : undefined}
                >
                  <div className="flex items-baseline gap-1.5 min-w-0">
                    {/* Engine badge (Epic 41, Story 41.4) — symmetric dual-engine marking, read-only;
                        none while the engine is undecided (RU-09.1.2 v2 verify21 신규-B) */}
                    {!session.providerUnknown && <span
                      className={`flex-shrink-0 inline-block text-[11px] leading-tight font-medium px-1.5 py-px rounded ${
                        isCodexSession
                          ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300'
                          : 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300'
                      }`}
                      data-testid="quick-session-engine-badge"
                      aria-label={t('sessionListItem.engineBadge', { engine: engineName })}
                    >
                      {engineName}
                    </span>}
                    {/* Primary title: the user-assigned name (tag-marked) outranks the firstPrompt snippet */}
                    <p
                      className="flex items-center gap-1 min-w-0 text-sm font-medium text-gray-900 dark:text-white"
                      title={session.name ? (session.firstPrompt || undefined) : undefined}
                    >
                      {session.unread && (
                        <span
                          className="w-2 h-2 rounded-full bg-blue-500 dark:bg-blue-400 flex-shrink-0"
                          title={t('sessionListItem.unread')}
                          aria-hidden="true"
                          data-testid="quick-session-unread-dot"
                        />
                      )}
                      {session.name && (
                        <Tag
                          className="w-3 h-3 flex-shrink-0 text-blue-500 dark:text-blue-400"
                          aria-hidden="true"
                          data-testid="quick-session-name-tag"
                        />
                      )}
                      <span className="truncate min-w-0">
                        {session.name || session.firstPrompt || t('sessionListItem.emptySession')}
                      </span>
                    </p>
                  </div>
                  {/* One line, fixed height: the panel's default width cannot hold the
                      pending-question badge, message count, time and runner badge all at
                      full width, so only the two badges' labels ellipsize — the dot, count
                      and time never shrink or break mid-word (RU-09.2.1 v2 verify32 신규-B,
                      owner answer Q73 ⓒ). */}
                  <div className="flex items-center gap-3 mt-1 text-xs text-gray-500 dark:text-gray-300 min-w-0" data-testid="quick-session-meta">
                    {/* Status dot — same rules as the session list row (SessionListItem):
                        a streaming turn parked on a question card is cyan with a soft pulse
                        and the "pending question" tooltip (RU-09.2.1 v2 verify30 신규-A). */}
                    <span
                      className="relative flex flex-shrink-0 h-2 w-2"
                      title={session.hasPendingQuestion ? t('sessionListItem.pendingQuestion') : session.isStreaming ? t('sessionQuickAccess.streaming') : session.isWaiting ? t('sessionListItem.waitingStatus') : t('sessionQuickAccess.waiting')}
                      data-testid="quick-session-status-dot"
                    >
                      {session.isStreaming && (
                        <span className={`absolute inline-flex h-full w-full rounded-full opacity-75 ${session.hasPendingQuestion ? 'animate-pulse bg-cyan-400' : 'animate-ping bg-green-400'}`} />
                      )}
                      {session.isWaiting && !session.isStreaming && (
                        <span className="animate-pulse absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                      )}
                      <span className={`relative inline-flex rounded-full h-2 w-2 ${session.isStreaming ? (session.hasPendingQuestion ? 'bg-cyan-500' : 'bg-green-500') : session.isWaiting ? 'bg-amber-400' : 'bg-gray-300 dark:bg-gray-600'}`} />
                    </span>
                    {session.isStreaming && session.hasPendingQuestion && (
                      <span
                        className="inline-flex items-center min-w-0 text-[11px] font-medium px-1.5 py-px rounded bg-cyan-100 dark:bg-cyan-900/40 text-cyan-600 dark:text-cyan-300"
                        title={t('sessionListItem.pendingQuestion')}
                        data-testid="quick-session-pending-question-badge"
                      >
                        <span className="truncate min-w-0" data-testid="quick-session-pending-question-label">
                          {t('sessionListItem.pendingQuestion')}
                        </span>
                      </span>
                    )}
                    <span className="flex flex-shrink-0 items-center gap-1 whitespace-nowrap" data-testid="quick-session-message-count">
                      <MessageSquare className="w-3 h-3" aria-hidden="true" />
                      {session.messageCount}
                    </span>
                    <span className="flex-shrink-0 whitespace-nowrap" data-testid="quick-session-time">{formatRelativeTime(session.modified)}</span>
                    {/* Runner badge — same surface as the session list tab's
                        (SessionListItem): the owning script instance's name,
                        so a held session is recognizable before entering it. */}
                    {session.runnerOwner && (
                      <span
                        className="inline-flex items-center gap-1 text-[11px] font-medium px-1.5 py-px rounded bg-blue-100 dark:bg-blue-900/40 text-blue-600 dark:text-blue-300 max-w-[120px] min-w-0"
                        title={t('sessionListItem.runnerChipTitle', { name: session.runnerOwner.displayName ?? session.runnerOwner.instanceId })}
                        aria-label={t('sessionListItem.runnerChipTitle', { name: session.runnerOwner.displayName ?? session.runnerOwner.instanceId })}
                        data-testid="quick-session-runner-badge"
                      >
                        <ListOrdered className="w-2.5 h-2.5 flex-shrink-0" aria-hidden="true" />
                        <span className="truncate min-w-0">{session.runnerOwner.displayName ?? session.runnerOwner.instanceId}</span>
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
            {hasMore && (
              <button
                onClick={() => loadMoreSessions(projectSlug)}
                disabled={isLoadingMore}
                className="w-full py-2.5 text-sm text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 hover:bg-gray-50 dark:hover:bg-surface-raised/50 rounded-lg transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                data-testid="load-more-sessions"
              >
                {isLoadingMore && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
                <span>{isLoadingMore ? t('sessionQuickAccess.loading') : t('sessionQuickAccess.loadMore')}</span>
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
