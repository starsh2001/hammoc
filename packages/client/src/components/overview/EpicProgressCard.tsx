import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BarChart3, ChevronDown, FileText } from 'lucide-react';
import type { BmadEpicStatus } from '@hammoc/shared';

import { useFileStore } from '../../stores/fileStore.js';
import { statusMatches, statusName } from '../../utils/statusMatch.js';

interface EpicProgressCardProps {
  epics: BmadEpicStatus[];
  projectSlug?: string;
  storyBasePath?: string;
}

const STATUS_STYLES: Record<string, string> = {
  Done: 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300',
  Draft: 'bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-200',
  Approved: 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300',
  'In Progress': 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
  Blocked: 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300',
};

/** Color for progress bar fill based on completion percentage */
function getBarColor(pct: number): string {
  if (pct >= 100) return 'bg-green-500 dark:bg-green-400';
  if (pct >= 50) return 'bg-blue-500 dark:bg-blue-400';
  if (pct > 0) return 'bg-amber-500 dark:bg-amber-400';
  return 'bg-gray-300 dark:bg-gray-600';
}

/**
 * A story's Status line may carry a free-form note after the status
 * ("Blocked — waiting on ..."), so the badge shows only the status name the
 * line starts with.
 */
function getStatusBadge(status: string): { label: string; style: string } {
  const key = Object.keys(STATUS_STYLES).find((k) => statusMatches(status, k));
  return key
    ? { label: key, style: STATUS_STYLES[key] }
    : { label: statusName(status), style: 'bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-200' };
}

export function EpicProgressCard({ epics, projectSlug, storyBasePath }: EpicProgressCardProps) {
  const { t } = useTranslation('common');
  const [expandedEpics, setExpandedEpics] = useState<Set<number | string>>(new Set());
  const openFile = useFileStore((s) => s.requestFileNavigation);

  const handleOpenStory = (fileName: string) => {
    if (!projectSlug || !storyBasePath) return;
    openFile(projectSlug, `${storyBasePath}/${fileName}`);
  };

  const toggleEpic = (epicNumber: number | string) => {
    setExpandedEpics((prev) => {
      const next = new Set(prev);
      if (next.has(epicNumber)) {
        next.delete(epicNumber);
      } else {
        next.add(epicNumber);
      }
      return next;
    });
  };

  return (
    <div
      role="region"
      aria-label={t('epic.progressTitle')}
      className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5"
    >
      <div className="flex items-center gap-2 mb-4">
        <BarChart3 className="w-5 h-5 text-gray-600 dark:text-gray-300" />
        <h2 className="font-semibold text-gray-900 dark:text-white">{t('epic.progressTitle')}</h2>
      </div>
      <div className="space-y-3 text-sm">
        {epics.map((epic) => {
          const doneCount = epic.stories.filter((s) => statusMatches(s.status, 'Done')).length;
          const writtenCount = epic.stories.length;
          const planned = epic.plannedStories ?? writtenCount;
          const barTotal = Math.max(planned, writtenCount);
          const pct = barTotal > 0 ? (doneCount / barTotal) * 100 : 0;
          const isExpanded = expandedEpics.has(epic.number);
          const hasContent = writtenCount > 0 || planned > 0;

          return (
            <div key={epic.number} className="group">
              {/* Epic row */}
              {hasContent ? (
                <div
                  role="button"
                  tabIndex={0}
                  aria-expanded={isExpanded}
                  onClick={() => toggleEpic(epic.number)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      toggleEpic(epic.number);
                    }
                  }}
                  className="flex items-center justify-between hover:bg-gray-100 dark:hover:bg-surface-subtle/50 rounded-md transition-colors cursor-pointer px-2 py-1.5 -mx-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500"
                >
                  <span className="text-gray-700 dark:text-gray-200 truncate mr-2">
                    {typeof epic.number === 'string' ? epic.name : `${epic.number}. ${epic.name}`}
                  </span>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    <span className={`text-xs font-medium ${
                      pct >= 100
                        ? 'text-green-600 dark:text-green-400'
                        : 'text-gray-500 dark:text-gray-300'
                    }`}>
                      {doneCount}/{barTotal}
                    </span>
                    <ChevronDown
                      className={`w-4 h-4 text-gray-500 dark:text-gray-400 transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                    />
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-between px-2 py-1.5 -mx-2">
                  <span className="text-gray-700 dark:text-gray-200 truncate mr-2">
                    {typeof epic.number === 'string' ? epic.name : `${epic.number}. ${epic.name}`}
                  </span>
                  <span className="text-xs text-gray-500 dark:text-gray-400">{t('epic.storiesUndefined')}</span>
                </div>
              )}

              {/* Progress bar - thicker with color coding */}
              {barTotal > 0 && (
                <div className="h-2 bg-gray-200 dark:bg-surface-subtle rounded-full overflow-hidden mt-1 mx-0">
                  <div
                    className={`h-full rounded-full transition-all ${getBarColor(pct)}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              )}

              {/* Expanded story details */}
              {isExpanded && hasContent && (
                <div className="mt-2 ml-4 space-y-1">
                  {writtenCount > 0 ? (
                    epic.stories.map((story) => {
                      const storyNum = story.file.match(/^(?:BE-)?(\d+\.\d+(?:\.\d+)?)/)?.[1]
                        ?? story.file.match(/^BS-(\d+)/)?.[1]
                        ?? null;
                      const storyPrefix = story.file.startsWith('BE-') ? 'BE-' : story.file.startsWith('BS-') ? 'BS-' : '';
                      const displayName = story.title
                        ? `${storyPrefix}${storyNum ?? ''}${storyNum ? '. ' : ''}${story.title}`
                        : story.file;
                      const badge = getStatusBadge(story.status);
                      return (
                      <div key={story.file} className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-xs text-gray-600 dark:text-gray-300 truncate">{displayName}</span>
                          {projectSlug && storyBasePath && (
                            <button
                              onClick={() => handleOpenStory(story.file)}
                              className="flex-shrink-0 text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 cursor-pointer"
                              title={story.file}
                            >
                              <FileText className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                        <span
                          className={`flex-shrink-0 max-w-[50%] truncate text-xs px-2 py-0.5 rounded-full ${badge.style}`}
                          title={story.status}
                        >
                          {badge.label}
                        </span>
                      </div>
                      );
                    })
                  ) : (
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {t('epic.plannedStoriesNoFiles', { count: planned })}
                    </p>
                  )}
                  {writtenCount > 0 && planned > writtenCount && (
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                      {t('epic.unwrittenStories', { count: planned - writtenCount })}
                    </p>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {epics.length === 0 && (
          <p className="text-gray-500 dark:text-gray-300">{t('epic.noEpics')}</p>
        )}
      </div>
    </div>
  );
}
