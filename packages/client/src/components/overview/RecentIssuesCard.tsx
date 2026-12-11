/**
 * RecentIssuesCard - Shows recently registered issues on the overview page
 */

import { useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertCircle, ArrowRight } from 'lucide-react';
import { useBoardStore } from '../../stores/boardStore';
import { resolveBadge } from '../board/constants';
import { EmptyStateIcon } from '../EmptyStateIcon';

const SEVERITY_DOT: Record<string, string> = {
  critical: 'bg-red-500',
  high: 'bg-orange-500',
  medium: 'bg-yellow-500',
  low: 'bg-gray-400',
};

export function RecentIssuesCard() {
  const { t } = useTranslation('common');
  const { projectSlug } = useParams<{ projectSlug: string }>();
  const navigate = useNavigate();
  const { items, fetchBoard, isLoading, error } = useBoardStore();

  useEffect(() => {
    if (projectSlug) {
      fetchBoard(projectSlug);
    }
  }, [projectSlug, fetchBoard]);

  // Show only issues, most recently registered first. The board lists them in
  // directory order (ISSUE-10 before ISSUE-9), so order by the registration
  // number itself; an id without one (a legacy file) sorts last.
  const recentIssues = items
    .filter((item) => item.type === 'issue')
    .map((item) => ({ item, number: Number(/^ISSUE-(\d+)$/.exec(item.id)?.[1] ?? -1) }))
    .sort((a, b) => b.number - a.number)
    .slice(0, 5)
    .map(({ item }) => item);

  return (
    <section className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line" aria-label={t('overview.recentIssues')}>
      <div className="flex items-center justify-between px-5 py-4 border-b border-gray-300 dark:border-surface-line">
        <h2 className="font-semibold text-gray-900 dark:text-white">{t('overview.recentIssues')}</h2>
        <button
          onClick={() => navigate(`/project/${projectSlug}/board`)}
          className="text-sm text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1"
        >
          {t('overview.viewBoard')}
          <ArrowRight className="w-3.5 h-3.5" />
        </button>
      </div>
      {isLoading ? (
        <div className="p-5 space-y-3" role="status" aria-label={t('loading')}>
          {Array.from({ length: 3 }, (_, index) => (
            <div key={index} className="animate-pulse h-5 bg-gray-200 dark:bg-surface-subtle rounded" />
          ))}
        </div>
      ) : error ? (
        <div className="p-5 text-sm" role="alert">
          <p className="text-gray-600 dark:text-gray-300">{error}</p>
          <button
            onClick={() => projectSlug && fetchBoard(projectSlug)}
            className="mt-2 min-h-9 text-blue-600 dark:text-blue-400 hover:underline"
          >
            {t('button.retry')}
          </button>
        </div>
      ) : recentIssues.length === 0 ? (
        <div className="py-8 px-5 text-center">
          <EmptyStateIcon icon={AlertCircle} className="mx-auto mb-3" />
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('overview.noIssues')}</p>
        </div>
      ) : (
        <div className="divide-y divide-gray-100 dark:divide-gray-700">
          {recentIssues.map((issue) => {
            const badge = resolveBadge(issue);
            return (
            <button
              key={issue.id}
              onClick={() => navigate(`/project/${projectSlug}/board`)}
              className="w-full flex items-center gap-3 px-5 py-3 hover:bg-gray-100/50 dark:hover:bg-surface-subtle/50 transition-colors text-left"
            >
              {issue.severity && (
                <span className={`w-2 h-2 rounded-full flex-shrink-0 ${SEVERITY_DOT[issue.severity] ?? SEVERITY_DOT.low}`} />
              )}
              <span className="text-sm text-gray-900 dark:text-white truncate flex-1">
                {issue.title}
              </span>
              <span className={`text-[11px] px-1.5 py-0.5 rounded-full flex-shrink-0 ${badge.colorClass}`}>
                {badge.label}
              </span>
            </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
