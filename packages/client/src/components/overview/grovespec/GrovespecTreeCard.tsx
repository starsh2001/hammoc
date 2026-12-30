/**
 * GrovespecTreeCard - recursive work-tree card for GroveSpec projects
 * (Epic 42, Story 42.3)
 *
 * Renders the full decomposition tree (indent view) and a focus view (current
 * node + one layer of children + ancestor breadcrumb) so arbitrary depth
 * survives narrow viewports — depth becomes navigation instead of horizontal
 * collapse. Row click focuses the node; opening the backing tasks/TASK-N.md
 * goes through the FileText mini-button instead (EpicProgressCard idiom — the
 * two actions never share one click, SM Decision 1). Status dot/pill classes
 * come exclusively from grovespecPresentation (single source, Story 42.2);
 * tree metadata (depth / ancestors / unresolved blocked_by) comes exclusively
 * from grovespecTree (single source, this story). Observe/navigate only —
 * the card never writes GroveSpec artifacts (Epic 42 hard constraint 1).
 *
 * Format 2 (GroveSpec 1.0) draws the same tree: only the status vocabulary
 * changes (the record — `built` is the finished state, the one that resolves
 * a blocker), a node whose code moved outside a step carries a drift mark, and
 * the focus view's detail shows the node's record facts in place of the
 * per-node gates format 2 no longer has.
 */

import { Fragment, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  GitBranch,
  GitCompareArrows,
  Indent,
  Leaf,
  Target,
} from 'lucide-react';
import { isGrovespecV2, type GrovespecAnyStatusResponse, type GrovespecFormat, type GrovespecTreeNode } from '@hammoc/shared';

import { useFileStore } from '../../../stores/fileStore.js';
import { useIsMobile } from '../../../hooks/useIsMobile';
import { buildGrovespecTreeMeta } from '../../../utils/grovespecTree.js';
import { getGrovespecStatusPresentation, GROVESPEC_FINISHED_STATUS } from '../../../utils/grovespecPresentation.js';
import { GrovespecNodeDetail } from './GrovespecNodeDetail.js';
import { GrovespecNodeFactsV2 } from './GrovespecNodeFactsV2.js';

type TreeCardView = 'tree' | 'focus';

const ROW_FOCUS_RING =
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500';

/**
 * Shared row composition (mockup rowInner): status dot → role icon (or
 * spacer, SM Decision 8) → verbatim name → mono id → file mini-button →
 * unresolved ⛓ chip (SM Decision 2 — full id list on desktop, collapsed to a
 * bounded count on mobile so a wide blocked_by set never pushes the status
 * pill off a narrow row; the full ids stay in the title) → spacer → 7-state
 * pill. Done nodes and unresolved-blocked nodes render the name muted (AC5).
 *
 * Both views put their rows in a horizontally scrolling list, so the depth
 * indent, the marks and the focus header's depth badge never push the name
 * down to zero width. The name keeps its natural width but never shrinks below
 * a readable floor (6rem, or its own width when shorter), and the name and the
 * desktop ⛓ id list contribute only that floor / nothing to the row's
 * min-content — so a crowded row (`min-w-min`) grows past the card instead and
 * the list's horizontal scroll reaches its badge, while roomy rows still
 * truncate to the card width. The focus view scrolls the same way as the tree
 * view (owner decision 2026-12-28 — its header had squeezed the name to a
 * letter). The mobile ⛓ count is already bounded, so it never shrinks: it adds
 * its own width to the row's min-content and a widened row keeps the blocked
 * marker visible instead of squeezing it to zero.
 */
function NodeRowInner({
  node,
  unresolvedIds,
  projectSlug,
  isMobile,
  format = '1',
}: {
  node: GrovespecTreeNode;
  unresolvedIds: string[];
  projectSlug: string;
  isMobile: boolean;
  format?: GrovespecFormat;
}) {
  const { t } = useTranslation('common');
  const openFile = useFileStore((s) => s.requestFileNavigation);
  const presentation = getGrovespecStatusPresentation(node.status, format);
  const muted = node.status === GROVESPEC_FINISHED_STATUS[format] || unresolvedIds.length > 0;
  const RoleIcon = node.role === 'skeleton' ? Folder : node.role === 'feature' ? Leaf : null;
  const { filePath } = node;

  return (
    <>
      <span className={`w-2 h-2 rounded-full flex-shrink-0 ${presentation.dot}`} />
      {RoleIcon ? (
        <RoleIcon className="w-4 h-4 flex-shrink-0 text-gray-500 dark:text-gray-400" />
      ) : (
        <span className="w-4 flex-shrink-0" />
      )}
      <span data-testid="grovespec-tree-row-name" className="w-24 max-w-max basis-[content]">
        <span
          className={`block truncate ${muted ? 'text-gray-500 dark:text-gray-400' : 'text-gray-800 dark:text-gray-100'}`}
        >
          {node.name}
        </span>
      </span>
      <span className="text-[11px] font-mono text-gray-400 dark:text-gray-500 flex-shrink-0">
        {node.id}
      </span>
      {filePath !== undefined && (
        <button
          onClick={(e) => {
            // Keep the row's focus-navigation click out of the file action.
            e.stopPropagation();
            openFile(projectSlug, filePath);
          }}
          className="flex-shrink-0 text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 cursor-pointer"
          title={filePath}
        >
          <FileText className="w-3.5 h-3.5" />
        </button>
      )}
      {unresolvedIds.length > 0 && (
        <span
          className={`text-[10px] font-mono text-amber-600 dark:text-amber-400 ${
            isMobile ? 'flex-shrink-0' : 'min-w-0 truncate w-0 basis-[content]'
          }`}
          title={unresolvedIds.join(',')}
        >
          ⛓{isMobile ? unresolvedIds.length : unresolvedIds.join(',')}
        </span>
      )}
      {/* Format 2: the node's code moved outside a GroveSpec step — the next plan aligns it. */}
      {format === '2' && node.drift && (
        <span
          data-testid="grovespec-tree-row-drift"
          title={t('overview.grovespecNodeV2.drift')}
          className="flex-shrink-0 text-amber-600 dark:text-amber-400"
        >
          <GitCompareArrows className="w-3.5 h-3.5" aria-label={t('overview.grovespecNodeV2.driftShort')} />
        </span>
      )}
      <span className="flex-1" />
      <span className={`text-xs px-2 py-0.5 rounded-full flex-shrink-0 ${presentation.pill}`}>
        {t(presentation.labelKey)}
      </span>
    </>
  );
}

interface GrovespecTreeCardProps {
  data: GrovespecAnyStatusResponse;
  projectSlug: string;
}

export function GrovespecTreeCard({ data, projectSlug }: GrovespecTreeCardProps) {
  const { t } = useTranslation('common');
  const isMobile = useIsMobile();
  const v2Data = isGrovespecV2(data) ? data : null;
  const v1Data = isGrovespecV2(data) ? null : data;
  const format: GrovespecFormat = v2Data ? '2' : '1';
  const meta = useMemo(
    () => buildGrovespecTreeMeta(data.tree, { doneStatus: GROVESPEC_FINISHED_STATUS[format] }),
    [data.tree, format],
  );

  // View: device default (mobile=focus, desktop=tree) until the user picks —
  // then the manual choice stays sticky across breakpoint changes (SM Decision 4).
  const [viewOverride, setViewOverride] = useState<TreeCardView | null>(null);
  const view: TreeCardView = viewOverride ?? (isMobile ? 'focus' : 'tree');

  // Collapse state (default: fully expanded) — EpicProgressCard Set idiom.
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());

  // Focus target — first root before any selection AND when a refetch dropped
  // the focused id (external tree restructuring fallback, SM Decision 9).
  const [focusId, setFocusId] = useState<string | null>(null);
  const firstRootId = data.tree.length > 0 ? data.tree[0].id : null;
  const effectiveFocusId = focusId !== null && meta.byId.has(focusId) ? focusId : firstRootId;

  // A user navigation (tree-row entry, drill-in, breadcrumb) unmounts the
  // element that had focus; hand focus to the new focus header once it renders.
  // Only user actions set the intent — first render and the refetch fallback
  // above never steal focus.
  const focusHeaderRef = useRef<HTMLDivElement>(null);
  const focusHeaderPending = useRef(false);
  useEffect(() => {
    if (!focusHeaderPending.current) return;
    focusHeaderPending.current = false;
    focusHeaderRef.current?.focus();
  });

  const navigateTo = (id: string) => {
    focusHeaderPending.current = true;
    setFocusId(id);
  };

  const toggleCollapsed = (id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  // Tree-view row click = enter the focus view on that node (SM Decision 1).
  const focusNode = (id: string) => {
    navigateTo(id);
    setViewOverride('focus');
  };

  const segmentClass = (active: boolean) =>
    `px-2.5 py-1 rounded-md flex items-center gap-1 cursor-pointer ${
      active
        ? 'font-medium bg-white dark:bg-surface-emphasis text-gray-800 dark:text-white'
        : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200'
    }`;

  // Depth comes from the recursion (not byId) so duplicate-id occurrences
  // still indent at their real position.
  const renderTreeRows = (
    node: GrovespecTreeNode,
    depth: number,
    keyPrefix: string,
  ): ReactElement => {
    const hasChildren = node.children.length > 0;
    const isCollapsed = collapsedIds.has(node.id);
    return (
      <Fragment key={keyPrefix}>
        <div
          role="button"
          tabIndex={0}
          onClick={() => focusNode(node.id)}
          onKeyDown={(e) => {
            // Keys from the inner chevron / file buttons bubble here too (their
            // stopPropagation only stops clicks) — act on the row's own keys only.
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              focusNode(node.id);
            }
          }}
          data-testid="grovespec-tree-row"
          className={`flex items-center gap-2 py-1.5 pr-2 min-w-min rounded-md hover:bg-gray-100 dark:hover:bg-surface-subtle/50 cursor-pointer whitespace-nowrap ${ROW_FOCUS_RING}`}
          style={{ paddingLeft: `${(depth - 1) * 16 + 4}px` }}
        >
          {hasChildren ? (
            <button
              onClick={(e) => {
                e.stopPropagation();
                toggleCollapsed(node.id);
              }}
              aria-expanded={!isCollapsed}
              aria-label={t(
                isCollapsed
                  ? 'overview.grovespecTree.expandAria'
                  : 'overview.grovespecTree.collapseAria',
                { id: node.id },
              )}
              className="flex-shrink-0 cursor-pointer"
            >
              <ChevronDown
                className={`w-3.5 h-3.5 text-gray-500 dark:text-gray-400 transition-transform ${isCollapsed ? '-rotate-90' : ''}`}
              />
            </button>
          ) : (
            <span className="w-3.5 flex-shrink-0" />
          )}
          <NodeRowInner
            node={node}
            unresolvedIds={meta.unresolvedBlockedBy.get(node.id) ?? []}
            projectSlug={projectSlug}
            isMobile={isMobile}
            format={format}
          />
        </div>
        {!isCollapsed &&
          node.children.map((child, i) => renderTreeRows(child, depth + 1, `${keyPrefix}-${i}`))}
      </Fragment>
    );
  };

  const renderFocus = (): ReactElement | null => {
    if (effectiveFocusId === null) return null;
    const focusMeta = meta.byId.get(effectiveFocusId);
    if (!focusMeta) return null;
    const { node, depth, ancestors } = focusMeta;
    const chain = [...ancestors, node];

    return (
      <div>
        {/* Breadcrumb — depth as navigation (ChevronRight separator, mockup canon) */}
        <div className="flex items-center gap-1 flex-wrap mb-3 text-xs">
          {chain.map((crumb, i) => {
            const isCurrent = i === chain.length - 1;
            return (
              <Fragment key={`${crumb.id}-${i}`}>
                {i > 0 && <ChevronRight className="w-3 h-3 text-gray-400 dark:text-gray-500" />}
                {isCurrent ? (
                  <span className="min-w-0 font-medium text-gray-800 dark:text-white">{crumb.name}</span>
                ) : (
                  <button
                    onClick={() => navigateTo(crumb.id)}
                    className="min-w-0 text-left text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 cursor-pointer"
                  >
                    {crumb.name}
                  </button>
                )}
              </Fragment>
            );
          })}
        </div>

        {/* The header and its children scroll sideways together, like the tree view's rows.
            Keyed by node: a drill-in starts the new rows at the left edge, not where the last ones were scrolled. */}
        <div key={node.id} className="overflow-x-auto">
          {/* Focus node header row (distinct chrome + depth badge) */}
          <div
            ref={focusHeaderRef}
            tabIndex={-1}
            data-testid="grovespec-focus-header"
            className={`flex items-center gap-2 py-2 px-3 min-w-min whitespace-nowrap rounded-lg bg-gray-100/70 dark:bg-surface-subtle/60 border border-gray-200 dark:border-surface-emphasis mb-2 ${ROW_FOCUS_RING}`}
          >
            <NodeRowInner
              node={node}
              unresolvedIds={meta.unresolvedBlockedBy.get(node.id) ?? []}
              projectSlug={projectSlug}
              isMobile={isMobile}
              format={format}
            />
            <span className="text-[10px] text-gray-400 dark:text-gray-500 flex-shrink-0">
              {t('overview.grovespecTree.depthBadge', { count: depth })}
            </span>
          </div>

          {/* One layer of children — a child with its own children drills in;
              leaf-child clicks are a no-op (file open stays on the button). */}
          {node.children.length === 0 ? (
            <div className="text-xs text-gray-500 dark:text-gray-400 py-3 px-3 flex items-center gap-1.5">
              <Leaf className="w-3.5 h-3.5" />
              {t('overview.grovespecTree.leafEmpty')}
            </div>
          ) : (
            <div className="space-y-0.5">
              {node.children.map((child, i) => {
                const hasGrandchildren = child.children.length > 0;
                return (
                  <div
                    key={`${child.id}-${i}`}
                    role={hasGrandchildren ? 'button' : undefined}
                    tabIndex={hasGrandchildren ? 0 : undefined}
                    onClick={hasGrandchildren ? () => navigateTo(child.id) : undefined}
                    onKeyDown={
                      hasGrandchildren
                        ? (e) => {
                            if (e.target !== e.currentTarget) return;
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              navigateTo(child.id);
                            }
                          }
                        : undefined
                    }
                    data-testid="grovespec-focus-child"
                    className={`flex items-center gap-2 py-1.5 px-3 min-w-min whitespace-nowrap rounded-md hover:bg-gray-100 dark:hover:bg-surface-subtle/50 ${hasGrandchildren ? `cursor-pointer ${ROW_FOCUS_RING}` : ''}`}
                  >
                    <NodeRowInner
                      node={child}
                      unresolvedIds={meta.unresolvedBlockedBy.get(child.id) ?? []}
                      projectSlug={projectSlug}
                      isMobile={isMobile}
                      format={format}
                    />
                    {hasGrandchildren && (
                      <ChevronRight className="w-4 h-4 flex-shrink-0 text-gray-400 dark:text-gray-500" />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Node detail joins below the one-layer navigation — the focused
            node IS the selection (Story 42.4, SM Decision 2). */}
        <div className="mt-3 pt-3 border-t border-gray-200 dark:border-surface-emphasis">
          {v2Data ? (
            // Format 2: the record facts stand where the per-node gates stood; the
            // dependency line lives in the facts, worded by the record (built).
            <GrovespecNodeDetail
              node={node}
              reviews={[]}
              projectSlug={projectSlug}
              pendingApprovals={undefined}
              format="2"
              facts={<GrovespecNodeFactsV2 node={node} data={v2Data} meta={meta} projectSlug={projectSlug} />}
            />
          ) : (
            v1Data && (
              <GrovespecNodeDetail
                node={node}
                reviews={v1Data.reviews}
                projectSlug={projectSlug}
                unresolvedBlockedBy={meta.unresolvedBlockedBy.get(node.id) ?? []}
                growNeeded={v1Data.derived.growNeededIds?.includes(node.id) ?? false}
                stepUnknown={v1Data.derived.stepUnknownIds?.includes(node.id) ?? false}
                pendingApprovals={v1Data.derived.pendingApprovals}
              />
            )
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <GitBranch className="w-5 h-5 text-gray-600 dark:text-gray-300" />
          <h2 className="font-semibold text-gray-900 dark:text-white">
            {t('overview.grovespecTree.title')}
          </h2>
        </div>
        <div className="inline-flex rounded-lg bg-gray-100 dark:bg-surface-sunken p-0.5 text-xs">
          <button onClick={() => setViewOverride('tree')} className={segmentClass(view === 'tree')}>
            <Indent className="w-3.5 h-3.5" />
            {t('overview.grovespecTree.viewTree')}
          </button>
          <button
            onClick={() => setViewOverride('focus')}
            className={segmentClass(view === 'focus')}
          >
            <Target className="w-3.5 h-3.5" />
            {t('overview.grovespecTree.viewFocus')}
          </button>
        </div>
      </div>
      <div className="text-sm">
        {data.tree.length === 0 ? (
          <p className="text-gray-500 dark:text-gray-300">{t('overview.grovespecTree.empty')}</p>
        ) : view === 'tree' ? (
          <div className="space-y-0.5 overflow-x-auto">
            {data.tree.map((root, i) => renderTreeRows(root, 1, `root-${i}`))}
          </div>
        ) : (
          renderFocus()
        )}
      </div>
    </div>
  );
}
