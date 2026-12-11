/**
 * ProjectMentionPalette — the `@` project list above an input (Story 63.4): the
 * folder name with the full path under it, so two projects with the same folder
 * name stay apart. Same box, ARIA and selection look as SnippetPalette. The caller
 * picks the preferred side — above the input, or below for an input at the top of
 * a scrolling page (the project list's Hami card, Story 63.6). That preference is
 * only the usual layout: an error line, chips and a multi-line message can grow the
 * input until the preferred side no longer has room, and the clipping scroll box
 * then cuts the last rows off. So the list measures the room on open and picks the
 * side that fits (RU-03.2.2 v2 verify11 #18).
 * While the project list is not known yet the empty box says it is loading, not
 * that nothing matches (RU-03.2.2 v2 verify30 #30).
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderOpen } from 'lucide-react';
import type { ProjectInfo } from '@hammoc/shared';
import { PROJECT_MENTION_LIST_ID, projectMentionOptionId } from '../hooks/useProjectMentions';
import { projectFolderName } from '../utils/projectMentions';
import { visibleBounds } from '../utils/visibleBounds';

interface ProjectMentionPaletteProps {
  candidates: ProjectInfo[];
  /** The project list is not known yet — the empty box says it is loading. */
  loading?: boolean;
  selectedIndex: number;
  onSelect: (project: ProjectInfo) => void;
  placement?: 'above' | 'below';
}

const BOX_BASE = `absolute left-0 right-0 bg-white dark:bg-surface-raised
             border border-gray-300 dark:border-surface-line rounded-lg shadow-lg
             max-h-[400px] overflow-y-auto z-50`;
/** The box's CSS cap (max-h-[400px]) and its gap to the input (mb-1 / mt-1). */
const MAX_HEIGHT = 400;
const GAP = 4;

type Placement = 'above' | 'below';
interface Layout {
  side: Placement;
  /** Set only when neither side has room for the whole list. */
  maxHeight: number | null;
}

/**
 * Pick the side for a list of `height` anchored to `anchor` inside the visible
 * area `bounds` (the window cut down by every clipping ancestor): the preferred
 * side if the whole list fits there, else the other side if it fits there, else
 * the side with more room, shortened to that room — the box already scrolls
 * inside and follows the selected row, so every row stays reachable.
 */
function pickLayout(preferred: Placement, height: number, anchor: { top: number; bottom: number }, bounds: { top: number; bottom: number }): Layout {
  const room: Record<Placement, number> = {
    above: anchor.top - GAP - bounds.top,
    below: bounds.bottom - anchor.bottom - GAP,
  };
  const other: Placement = preferred === 'above' ? 'below' : 'above';
  if (height <= room[preferred]) return { side: preferred, maxHeight: null };
  if (height <= room[other]) return { side: other, maxHeight: null };
  const side = room[preferred] >= room[other] ? preferred : other;
  return { side, maxHeight: Math.max(0, Math.floor(room[side])) };
}

export function ProjectMentionPalette({ candidates, loading = false, selectedIndex, onSelect, placement = 'above' }: ProjectMentionPaletteProps) {
  const { t } = useTranslation('common');
  const listRef = useRef<HTMLUListElement>(null);
  const emptyRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<Layout>({ side: placement, maxHeight: null });

  // Measure after layout, before paint: on open, when the number of rows changes
  // (the list's height) and when the caller's preference changes.
  useLayoutEffect(() => {
    const el = listRef.current ?? emptyRef.current;
    if (!el) return;
    // Natural height: the content, capped by the box's CSS limit (a shortened
    // box still reports its whole content here).
    const height = Math.min(el.scrollHeight, MAX_HEIGHT);
    // No layout to measure (every size is 0) — keep the caller's preference.
    if (height === 0) {
      setLayout({ side: placement, maxHeight: null });
      return;
    }
    const anchorEl = (el.offsetParent as HTMLElement | null) ?? el.parentElement;
    if (!anchorEl) return;
    setLayout(pickLayout(placement, height, anchorEl.getBoundingClientRect(), visibleBounds(el)));
  }, [placement, candidates.length]);

  const box = `${BOX_BASE} ${layout.side === 'above' ? 'bottom-full mb-1' : 'top-full mt-1'}`;
  const boxStyle = layout.maxHeight === null ? undefined : { maxHeight: layout.maxHeight };

  // Keep the selected row in view by scrolling the list box only (block: 'nearest'
  // rule). scrollIntoView would also scroll every scrolling ancestor — the page's
  // scroll box — and on open that runs before the measured side is drawn, moving
  // the input away from the room the layout above was measured against
  // (RU-03.2.2 v2 verify26 #27).
  useEffect(() => {
    const listEl = listRef.current;
    const row = listEl?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!listEl || !row) return;
    const viewTop = listEl.getBoundingClientRect().top + listEl.clientTop;
    const viewBottom = viewTop + listEl.clientHeight;
    const rowRect = row.getBoundingClientRect();
    if (rowRect.top < viewTop) listEl.scrollTop -= viewTop - rowRect.top;
    else if (rowRect.bottom > viewBottom) listEl.scrollTop += rowRect.bottom - viewBottom;
  }, [selectedIndex]);

  if (candidates.length === 0) {
    return (
      <div ref={emptyRef} data-testid="project-mention-palette" data-placement={layout.side} className={box} style={boxStyle}>
        <p className="text-center text-gray-500 dark:text-gray-300 text-sm py-4">{t(loading ? 'hami.mention.loading' : 'hami.mention.noMatch')}</p>
      </div>
    );
  }

  return (
    <ul
      ref={listRef}
      role="listbox"
      id={PROJECT_MENTION_LIST_ID}
      aria-label={t('hami.mention.listAria')}
      data-testid="project-mention-palette"
      data-placement={layout.side}
      className={`${box} py-1`}
      style={boxStyle}
    >
      {candidates.map((project, index) => {
        const isSelected = index === selectedIndex;
        return (
          <li
            key={project.projectSlug}
            role="option"
            id={projectMentionOptionId(index)}
            aria-selected={isSelected}
            // Keep the textarea focused — the pick puts the caret back after the name.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onSelect(project)}
            className={`cursor-pointer px-3 py-2 flex items-start gap-2
              ${isSelected
                ? 'bg-blue-100 dark:bg-blue-900/40 text-blue-900 dark:text-blue-100'
                : 'hover:bg-gray-100 dark:hover:bg-surface-subtle text-gray-900 dark:text-gray-100'
              }`}
          >
            <FolderOpen className="mt-0.5 h-4 w-4 flex-shrink-0 text-gray-400" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium truncate">{projectFolderName(project.originalPath)}</div>
              <div className="text-xs text-gray-500 dark:text-gray-300 truncate">{project.originalPath}</div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
