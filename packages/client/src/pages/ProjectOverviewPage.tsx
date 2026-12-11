/**
 * ProjectOverviewPage - Project overview view
 */

import { useParams, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  MessageSquare,
  Clock,
  Zap,
  ArrowRight,
  MessageCircle,
  Tag,
} from 'lucide-react';
import { useSessionStore } from '../stores/sessionStore';
import { BackgroundRefreshIndicator } from '../components/BackgroundRefreshIndicator';
import { EmptyStateIcon } from '../components/EmptyStateIcon';
import { useEffect } from 'react';
import { formatRelativeTime } from '../utils/formatters';
import { RecentIssuesCard } from '../components/overview/RecentIssuesCard';

export function ProjectOverviewPage() {
  const { t } = useTranslation('common');
  const { projectSlug } = useParams<{ projectSlug: string }>();
  const navigate = useNavigate();
  const { sessions, fetchSessions, resetSearchState, isLoading, isRefreshing, error } = useSessionStore();

  useEffect(() => {
    if (projectSlug) {
      // The list is shared with the sessions screen: a search left there must
      // not narrow the overview's totals and recent conversations.
      resetSearchState();
      fetchSessions(projectSlug);
    }
  }, [projectSlug, fetchSessions, resetSearchState]);

  // A failed read with nothing to show is "not read", never "no conversations".
  const loadFailed = !isLoading && !!error && sessions.length === 0;
  const recentSessions = sessions.slice(0, 5);
  const totalMessages = sessions.reduce((sum, s) => sum + s.messageCount, 0);
  const activeSessions = sessions.filter((s) => s.isStreaming).length;
  const statValue = (value: number) => (isLoading || loadFailed ? '—' : value);

  return (
    <div className="p-6 space-y-6">
      {/* Stats cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
        <div className="relative overflow-hidden bg-gradient-to-br from-blue-50 to-blue-100/50 dark:from-blue-950/40 dark:to-blue-900/20 rounded-xl border border-blue-200/60 dark:border-blue-800/40 p-5">
          <div className="absolute top-0 right-0 w-20 h-20 bg-blue-200/30 dark:bg-blue-700/10 rounded-full -translate-y-6 translate-x-6" />
          <div className="relative flex items-center gap-3">
            <div className="p-2.5 bg-blue-500 dark:bg-blue-500 rounded-xl shadow-sm">
              <MessageSquare className="w-5 h-5 text-white" />
            </div>
            <div>
              <p className="text-2xl font-bold text-gray-900 dark:text-white">{statValue(sessions.length)}</p>
              <p className="text-sm text-blue-700/70 dark:text-blue-300/70">{t('overview.totalSessions')}</p>
            </div>
          </div>
        </div>
        <div className="relative overflow-hidden bg-gradient-to-br from-violet-50 to-purple-100/50 dark:from-violet-950/40 dark:to-purple-900/20 rounded-xl border border-violet-200/60 dark:border-violet-800/40 p-5">
          <div className="absolute top-0 right-0 w-20 h-20 bg-violet-200/30 dark:bg-violet-700/10 rounded-full -translate-y-6 translate-x-6" />
          <div className="relative flex items-center gap-3">
            <div className="p-2.5 bg-violet-500 dark:bg-violet-500 rounded-xl shadow-sm">
              <Clock className="w-5 h-5 text-white" />
            </div>
            <div>
              <p className="text-2xl font-bold text-gray-900 dark:text-white">{statValue(totalMessages)}</p>
              <p className="text-sm text-violet-700/70 dark:text-violet-300/70">{t('overview.totalMessages')}</p>
            </div>
          </div>
        </div>
        <div className="relative overflow-hidden bg-gradient-to-br from-emerald-50 to-green-100/50 dark:from-emerald-950/40 dark:to-green-900/20 rounded-xl border border-emerald-200/60 dark:border-emerald-800/40 p-5">
          <div className="absolute top-0 right-0 w-20 h-20 bg-emerald-200/30 dark:bg-emerald-700/10 rounded-full -translate-y-6 translate-x-6" />
          <div className="relative flex items-center gap-3">
            <div className="p-2.5 bg-emerald-500 dark:bg-emerald-500 rounded-xl shadow-sm">
              <Zap className="w-5 h-5 text-white" />
            </div>
            <div>
              <p className="text-2xl font-bold text-gray-900 dark:text-white">{statValue(activeSessions)}</p>
              <p className="text-sm text-emerald-700/70 dark:text-emerald-300/70">{t('overview.activeSessions')}</p>
            </div>
          </div>
        </div>
      </div>

      {/* Recent sessions and issues */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Recent sessions */}
        <div className="lg:col-span-2 bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line">
          <div className="flex items-center justify-between px-5 py-4 border-b border-gray-300 dark:border-surface-line">
            <div className="flex items-center gap-2">
              <h2 className="font-semibold text-gray-900 dark:text-white">{t('overview.recentSessions')}</h2>
              <BackgroundRefreshIndicator isRefreshing={isRefreshing} />
            </div>
            <button
              onClick={() => navigate(`/project/${projectSlug}/sessions`)}
              className="text-sm text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1"
            >
              {t('overview.viewAll')}
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
          {isLoading ? (
            <div className="p-5 space-y-3">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="animate-pulse flex items-center gap-3">
                  <div className="h-4 bg-gray-200 dark:bg-surface-subtle rounded w-3/4" />
                  <div className="h-4 bg-gray-200 dark:bg-surface-subtle rounded w-1/4" />
                </div>
              ))}
            </div>
          ) : loadFailed ? (
            <div className="p-5 text-sm" role="alert" data-testid="overview-sessions-error">
              <p className="text-gray-600 dark:text-gray-300">{error}</p>
              <button
                onClick={() => projectSlug && fetchSessions(projectSlug)}
                className="mt-2 min-h-9 text-blue-600 dark:text-blue-400 hover:underline"
              >
                {t('button.retry')}
              </button>
            </div>
          ) : recentSessions.length === 0 ? (
            <div className="py-12 px-8 text-center">
              <EmptyStateIcon icon={MessageCircle} className="mx-auto mb-4" />
              <p className="text-sm font-medium text-gray-600 dark:text-gray-200 mb-1">{t('overview.sessionsEmpty')}</p>
              <p className="text-xs text-gray-500 dark:text-gray-400 mb-4">{t('overview.sessionsEmptySubtext')}</p>
            </div>
          ) : (
            <div className="divide-y divide-gray-100 dark:divide-gray-700">
              {recentSessions.map((session) => (
                <button
                  key={session.sessionId}
                  onClick={() => navigate(`/project/${projectSlug}/session/${encodeURIComponent(session.sessionId)}`)}
                  className="w-full flex items-center justify-between px-5 py-3 hover:bg-gray-100/50 dark:hover:bg-surface-subtle/50 transition-colors text-left"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      {session.isStreaming && (
                        <span className="relative flex h-2 w-2 flex-shrink-0">
                          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75" />
                          <span className="relative inline-flex rounded-full h-2 w-2 bg-green-500" />
                        </span>
                      )}
                      {/* Primary title: the user-assigned name (tag-marked) outranks the firstPrompt snippet */}
                      {session.name && (
                        <Tag
                          className="w-3 h-3 flex-shrink-0 text-blue-500 dark:text-blue-400"
                          aria-hidden="true"
                          data-testid="overview-session-name-tag"
                        />
                      )}
                      <p
                        className="text-sm text-gray-900 dark:text-white truncate"
                        title={session.name ? (session.firstPrompt || undefined) : undefined}
                      >
                        {session.name || session.firstPrompt || t('overview.emptySessionLabel')}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 ml-4 text-xs text-gray-500 dark:text-gray-400 flex-shrink-0">
                    <span>{t('overview.messageCountFormat', { count: session.messageCount })}</span>
                    <span>{formatRelativeTime(session.modified)}</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        <RecentIssuesCard />
      </div>
    </div>
  );
}
