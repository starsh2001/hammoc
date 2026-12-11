/**
 * SessionGroupCard - a session-list group (BS-34): one card for the script
 * runner instance tree that used the sessions, and — when expanded — those
 * sessions as smaller cards hanging under it like a one-level tree.
 *
 * The card itself only toggles expansion; the instance detail sits behind a
 * separate button so the two touch targets never overlap (the old badge jump
 * to the detail drew mis-taps meant for the row).
 */

import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, ListOrdered, ExternalLink } from 'lucide-react';
import type { SessionGroupMembership, SessionListItem } from '@hammoc/shared';
import { formatRelativeTime } from '../utils/formatters';

interface SessionGroupCardProps {
  group: SessionGroupMembership;
  /** Members in list order. */
  sessions: SessionListItem[];
  expanded: boolean;
  onToggle: (groupId: string) => void;
  onOpenDetail: (group: SessionGroupMembership) => void;
  renderSession: (session: SessionListItem) => ReactNode;
}

export function SessionGroupCard({ group, sessions, expanded, onToggle, onOpenDetail, renderSession }: SessionGroupCardProps) {
  const { t } = useTranslation('chat');
  const anyStreaming = sessions.some((s) => s.isStreaming);
  const anyWaiting = sessions.some((s) => s.isWaiting && !s.isStreaming);
  const unread = sessions.filter((s) => s.unread).length;
  const latest = sessions.reduce((max, s) => (s.modified > max ? s.modified : max), '');

  return (
    <div data-testid="session-group" data-group-id={group.id}>
      <div className="relative">
        <button
          type="button"
          onClick={() => onToggle(group.id)}
          aria-expanded={expanded}
          aria-label={t('sessionGroup.ariaLabel', { name: group.label, count: sessions.length })}
          className="w-full text-left p-4 pr-14 bg-gray-50 dark:bg-surface-raised rounded-lg border border-gray-300 dark:border-surface-line hover:border-blue-500 dark:hover:border-blue-400 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-surface-page"
          data-testid="session-group-toggle"
        >
          <div className="flex items-center gap-2 min-w-0">
            <ChevronRight
              className={`w-4 h-4 flex-shrink-0 text-gray-400 transition-transform ${expanded ? 'rotate-90' : ''}`}
              aria-hidden="true"
            />
            <ListOrdered className="w-4 h-4 flex-shrink-0 text-blue-600 dark:text-blue-300" aria-hidden="true" />
            <span className="truncate min-w-0 font-medium text-gray-900 dark:text-white">{group.label}</span>
          </div>
          <div className="mt-1 ml-6 flex items-center justify-between gap-2 text-sm text-gray-500 dark:text-gray-300">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0 whitespace-nowrap">
              {anyStreaming && (
                <span className="w-2 h-2 rounded-full bg-green-500" title={t('sessionGroup.active')} data-testid="session-group-active" />
              )}
              {anyWaiting && (
                <span className="w-2 h-2 rounded-full bg-amber-400" title={t('sessionGroup.waiting')} data-testid="session-group-waiting" />
              )}
              <span>{t('sessionGroup.sessionCount', { count: sessions.length })}</span>
              {unread > 0 && (
                <span className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 font-medium" data-testid="session-group-unread">
                  <span className="w-2 h-2 rounded-full bg-blue-500 dark:bg-blue-400" aria-hidden="true" />
                  {t('sessionGroup.unreadCount', { count: unread })}
                </span>
              )}
            </div>
            {latest && <span className="flex-shrink-0 whitespace-nowrap">{formatRelativeTime(latest)}</span>}
          </div>
        </button>
        <button
          type="button"
          onClick={() => onOpenDetail(group)}
          aria-label={t('sessionGroup.openDetail', { name: group.label })}
          title={t('sessionGroup.openDetail', { name: group.label })}
          className="absolute top-1/2 right-2 -translate-y-1/2 p-2.5 rounded-md text-gray-400 hover:text-blue-600 dark:hover:text-blue-300 hover:bg-gray-100 dark:hover:bg-surface-subtle focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 transition-colors"
          data-testid="session-group-detail"
        >
          <ExternalLink className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>
      {expanded && (
        /* One-level tree: each child draws its rail segment (up through the gap
           above it) and a tick into its card; the last rail stops at its tick. */
        <div className="ml-5 mt-2 pl-4 space-y-2" data-testid="session-group-members">
          {sessions.map((session) => (
            <div
              key={session.sessionId}
              className="relative before:absolute before:-left-4 before:top-1/2 before:w-4 before:h-0.5 before:bg-gray-300 dark:before:bg-surface-line after:absolute after:-left-4 after:-top-2 after:bottom-0 last:after:bottom-1/2 after:w-0.5 after:bg-gray-300 dark:after:bg-surface-line"
            >
              {renderSession(session)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
