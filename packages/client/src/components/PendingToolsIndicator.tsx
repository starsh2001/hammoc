/**
 * PendingToolsIndicator — floating bar above chat input showing
 * currently running (pending) tool calls so the user knows what
 * the system is waiting on, even when the tool cards have scrolled
 * out of view.
 */

import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { getToolIcon, getToolDisplayName, getToolDisplayInfo, formatDuration } from '../utils/toolUtils';
import { useScrollContext } from '../contexts/ScrollContext';
import { useChatStore, type StreamingSegment } from '../stores/chatStore';

interface PendingTool {
  id: string;
  name: string;
  description: string | null;
  startedAt: number;
}

const MAX_VISIBLE = 3;

function ElapsedTime({ startedAt }: { startedAt: number }) {
  const [elapsed, setElapsed] = useState(() => Date.now() - startedAt);

  useEffect(() => {
    const interval = setInterval(() => {
      setElapsed(Date.now() - startedAt);
    }, 1000);
    return () => clearInterval(interval);
  }, [startedAt]);

  return (
    <span className="text-xs text-gray-500 dark:text-gray-400 tabular-nums whitespace-nowrap">
      {formatDuration(elapsed)}
    </span>
  );
}

/** `segments` omitted = read from the chat store (Story 57.4: the page no longer subscribes to chunks). */
export function PendingToolsIndicator({ segments: segmentsProp }: { segments?: StreamingSegment[] }) {
  const { t } = useTranslation('common');
  const storeSegments = useChatStore((s) => s.streamingSegments);
  const segments = segmentsProp ?? storeSegments;
  const pendingTools: PendingTool[] = segments
    .filter((seg): seg is Extract<StreamingSegment, { type: 'tool' }> =>
      seg.type === 'tool' && seg.status === 'pending',
    )
    .map((seg) => ({
      id: seg.toolCall.id,
      name: seg.toolCall.name,
      description: getToolDisplayInfo(seg.toolCall.name, seg.toolCall.input),
      startedAt: seg.toolCall.startedAt ?? Date.now(),
    }));

  const scrollCtx = useScrollContext();

  if (pendingTools.length === 0) return null;

  const visible = pendingTools.slice(0, MAX_VISIBLE);
  const remaining = pendingTools.length - MAX_VISIBLE;

  const handleClick = async (toolId: string) => {
    // Use ScrollContext for a container-scoped scroll command.
    // This prevents: (1) mobile page-level scroll from scrollIntoView, and
    // (2) auto-scroll state corruption (isUserScrolledUp false positive).
    // Story 57.4: the highlight goes on the element the scroll API resolved.
    const wrapper = await scrollCtx?.scrollToElement(`tool-${toolId}`, { block: 'center', smooth: true });

    // Flash highlight on the actual tool card (not the full-width wrapper div)
    const el = wrapper?.querySelector<HTMLElement>('[data-tool-card]') ?? wrapper;
    if (el) {
      el.classList.remove('scroll-highlight');
      // Force reflow so re-adding the class restarts the animation
      void el.offsetWidth;
      el.classList.add('scroll-highlight');
      el.addEventListener('animationend', () => el.classList.remove('scroll-highlight'), { once: true });
    }
  };

  return (
    <div className="flex-shrink-0 border-t border-gray-300 dark:border-surface-line bg-gray-50/80 dark:bg-surface-inset/90 backdrop-blur-sm">
      <div className="content-container px-4 py-1.5 flex flex-col gap-1">
        {visible.map((tool) => {
          const Icon = getToolIcon(tool.name);
          const displayName = getToolDisplayName(tool.name);

          return (
            <button
              key={tool.id}
              onClick={() => handleClick(tool.id)}
              className="flex items-center gap-2 text-left w-full px-2 py-1 rounded
                         hover:bg-gray-200/60 dark:hover:bg-surface-subtle/60 transition-colors
                         text-sm text-gray-600 dark:text-gray-300 group"
              title={t('pendingTools.clickToScroll')}
            >
              <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-500 flex-shrink-0" />
              <Icon className="w-3.5 h-3.5 flex-shrink-0 opacity-60" />
              <span className="font-medium min-w-0 truncate">
                {displayName}
              </span>
              {tool.description && (
                <span className="truncate opacity-70">
                  {tool.description}
                </span>
              )}
              <span className="ml-auto flex-shrink-0">
                <ElapsedTime startedAt={tool.startedAt} />
              </span>
            </button>
          );
        })}
        {remaining > 0 && (
          <span className="text-xs text-gray-500 dark:text-gray-400 px-2">
            {t('pendingTools.moreCount', { count: remaining })}
          </span>
        )}
      </div>
    </div>
  );
}
