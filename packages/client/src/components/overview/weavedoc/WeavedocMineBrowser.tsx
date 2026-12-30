/**
 * WeavedocMineBrowser - the data mine's truth browser (Epic 45, Story 45.3; WeaveDoc 0.12.0 schema 4)
 *
 * The epic's hero card: hundreds of truths sliced by source, tag, lens and
 * free-text search over each card's meaning fields, with any row expandable into
 * the runtime's judgment and, on request, the evidence it rests on. Observe /
 * navigate only — nothing here writes a WeaveDoc artifact (Epic 45 hard
 * constraint 1).
 *
 * Four things this card refuses to do, each for a reason that already cost
 * somebody something:
 *
 *  - It never re-counts a collection. Every number in the header and the sidebar
 *    is the server's `derived` rollup verbatim (Story 45.2 SM Decision 8), and
 *    the sidebar counts stay GLOBAL while filters are active — a source count
 *    that shrank with the filter would contradict the summary card above it.
 *    The only numbers computed here describe the current slice.
 *  - It never folds an unknown state into an empty result. When
 *    `.weavedoc-state/conflicts.json` is unreadable the involved-id list is
 *    structurally empty, so the conflict lens would silently claim "no card is
 *    involved in a conflict" — the exact false claim Stories 45.1 and 45.2 built
 *    a three-state gate to prevent. That lens shows `?` and renders a notice.
 *    The category lenses follow the same rule: while the runtime's judgment of
 *    the current truths is unknown no card carries a category, so "usable now"
 *    shows `?` and a notice with the runtime's reason, never zero.
 *  - It never truncates the list. No cap, no pagination, no virtualization
 *    (SM Decision 7): a cut list reads as "I have seen everything". A HEIGHT
 *    limit is the opposite move and is used freely — the two sidebar containers
 *    and the result list each scroll inside a bounded box, so every row stays
 *    reachable while a few hundred of them stop turning the overview into a
 *    page nobody can scroll past. The list box is viewport-relative because the
 *    thing being protected is the screenful, not a row count.
 *  - Its result denominator is `truths.length` — the rows it CAN draw — and not
 *    `counts.truths`, which is the census FILE count and includes cards that
 *    failed to parse. A denominator the list can never reach reads as "rows went
 *    missing"; that divergence is the parseErrors banner's job to explain.
 *
 * Row expansion is owned here rather than by the row, so a jump that lands on a
 * clean slice also lands with every row closed. Schema-4 cards have no body, so
 * nothing auto-expands on a search: the match is in the claim, the tags or the
 * meaning fields the row already shows.
 *
 * The category lenses: "usable now" (`eligible`) is always on the chip row; every
 * other category appears once a card carries it (or while it is the active
 * lens), so a clean mine is not a row of zero chips.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { HelpCircle, Pickaxe, SlidersHorizontal, X } from 'lucide-react';
import type { WeavedocStatus } from '@hammoc/shared';

import { useIsMobile } from '../../../hooks/useIsMobile';
import {
  WEAVEDOC_LENSES,
  filterWeavedocTruths,
  isCategoryLens,
  sourceColor,
  truthMatchesLens,
  type WeavedocLens,
  type WeavedocMineFocus,
} from '../../../utils/weavedocMine.js';
import { WeavedocTruthRow } from './WeavedocTruthRow.js';
import { useCategoryLabel } from './WeavedocJudgment.js';

interface WeavedocMineBrowserProps {
  data: WeavedocStatus;
  projectSlug: string;
  /** Jump request — the summary's full-text cell, the human turn's review rows (SM Decision 8). */
  focus?: WeavedocMineFocus | null;
}

const chipClass = (active: boolean) =>
  `text-xs px-3 py-1 rounded-full border transition-colors cursor-pointer ${
    active
      ? 'bg-violet-500 border-violet-500 text-white'
      : 'bg-gray-100 dark:bg-surface-subtle border-transparent text-gray-600 dark:text-gray-300 hover:border-gray-300 dark:hover:border-surface-line-strong'
  }`;

export function WeavedocMineBrowser({ data, projectSlug, focus }: WeavedocMineBrowserProps) {
  const { t } = useTranslation('common');
  const categoryLabel = useCategoryLabel();
  const isMobile = useIsMobile();
  const cardRef = useRef<HTMLDivElement>(null);

  const [source, setSource] = useState<string | null>(null);
  const [tags, setTags] = useState<ReadonlySet<string>>(() => new Set());
  const [lens, setLens] = useState<WeavedocLens>('all');
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  const { counts, tagFrequency, truthsBySource, conflictInvolvedTruthIds } = data.derived;
  const conflictUnknown = data.machineState.conflictsState === 'unknown';
  // Absent (an older server, or a closed gate) is unknown too — never "no category".
  const judgmentUnknown = data.currentTruths?.state !== 'ok';
  const conflictIds = useMemo(
    () => new Set(conflictInvolvedTruthIds),
    [conflictInvolvedTruthIds],
  );

  // The join lives here, once, instead of in each of a few hundred rows.
  const materialsById = useMemo(
    () => new Map(data.materials.map((material) => [material.id, material])),
    [data.materials],
  );

  const visible = useMemo(
    () => filterWeavedocTruths(data.truths, { source, tags, lens, query }, conflictIds),
    [data.truths, source, tags, lens, query, conflictIds],
  );

  // Per-lens counts answer "how many are over there", so each lens is applied
  // ALONE — not on top of the current slice.
  const lensCounts = useMemo(() => {
    const out = {} as Record<WeavedocLens, number>;
    for (const candidate of WEAVEDOC_LENSES) {
      out[candidate] = data.truths.filter((truth) =>
        truthMatchesLens(truth, candidate, conflictIds),
      ).length;
    }
    return out;
  }, [data.truths, conflictIds]);

  const sourceMax = Math.max(1, ...truthsBySource.map((row) => row.count));
  const filtersActive = source !== null || tags.size > 0 || lens !== 'all' || query !== '';
  // The conflict lens is not computable, so nothing about it is displayable —
  // including a result count of zero.
  const conflictBlocked = lens === 'conflict' && conflictUnknown;
  const judgmentBlocked = isCategoryLens(lens) && judgmentUnknown;
  const shownLenses = WEAVEDOC_LENSES.filter(
    (candidate) =>
      !isCategoryLens(candidate) || candidate === 'eligible' || candidate === lens || (!judgmentUnknown && lensCounts[candidate] > 0),
  );

  const clearFilters = () => {
    setSource(null);
    setTags(new Set());
    setLens('all');
    setQuery('');
  };

  const toggleTag = (tag: string) => {
    setTags((prev) => {
      const next = new Set(prev);
      if (next.has(tag)) next.delete(tag);
      else next.add(tag);
      return next;
    });
  };

  // Seeded with the signal present at MOUNT: jump signals live in page state,
  // so a card remounted by the version gate closing and reopening would
  // otherwise read an old jump as a new one (lens switch + scroll). Every jump
  // source sits under the same gate, so no jump is issued while this is unmounted.
  const lastNonce = useRef<number | null>(focus?.nonce ?? null);
  useEffect(() => {
    if (!focus || focus.nonce === lastNonce.current) return;
    lastNonce.current = focus.nonce;
    // A jump always lands on a clean slice: keeping the old filters is how
    // "full-text 44" opens onto zero rows.
    setLens(focus.lens);
    setSource(null);
    setTags(new Set());
    setQuery('');
    setExpanded(new Set());
    cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [focus]);

  const sidebar = (
    <div className="space-y-5">
      <div>
        <p className="text-[10px] uppercase tracking-wider font-medium text-gray-500 dark:text-gray-400 mb-2">
          {t('overview.weavedocMine.sourcesTitle')}
        </p>
        {/* Height-limited, never truncated — a hidden row reads as "that's all". */}
        <div className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
          {truthsBySource.map(({ materialId, count }) => {
            const material = materialsById.get(materialId);
            const active = source === materialId;
            const color = sourceColor(materialId);
            return (
              <div
                key={materialId}
                data-testid={`weavedoc-source-${materialId}`}
                role="button"
                tabIndex={0}
                aria-pressed={active}
                onClick={() => setSource(active ? null : materialId)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setSource(active ? null : materialId);
                  }
                }}
                className={`px-2 py-1.5 rounded-md cursor-pointer transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${
                  active
                    ? 'bg-gray-100 dark:bg-surface-subtle'
                    : 'hover:bg-gray-100/60 dark:hover:bg-surface-subtle/50'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ background: color }}
                  />
                  <span
                    className="text-xs text-gray-700 dark:text-gray-200 flex-1 truncate"
                    title={material?.title ?? materialId}
                  >
                    {/* A dangling source keeps its row: the id alone is still the
                        honest thing to show. */}
                    {material?.role === undefined ? materialId : `${materialId} · ${material.role}`}
                  </span>
                  <span className="text-[10px] text-gray-400 dark:text-gray-500 font-mono">
                    {count}
                  </span>
                </div>
                <div className="h-1 bg-gray-200 dark:bg-surface-sunken rounded mt-1 overflow-hidden">
                  <div
                    className="h-full rounded"
                    style={{ width: `${(count / sourceMax) * 100}%`, background: color }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div>
        <p className="text-[10px] uppercase tracking-wider font-medium text-gray-500 dark:text-gray-400 mb-2">
          {t('overview.weavedocMine.tagsTitle')} ({counts.tags})
        </p>
        <div className="flex flex-wrap gap-1.5 max-h-64 overflow-y-auto">
          {tagFrequency.map(({ tag, count }) => {
            const active = tags.has(tag);
            return (
              <button
                key={tag}
                data-testid={`weavedoc-tag-${tag}`}
                onClick={() => toggleTag(tag)}
                className={`text-[11px] px-2 py-0.5 rounded-full border transition-colors cursor-pointer ${
                  active
                    ? 'bg-violet-500 border-violet-500 text-white'
                    : 'bg-gray-100 dark:bg-surface-subtle border-transparent text-gray-600 dark:text-gray-300 hover:border-gray-300 dark:hover:border-surface-line-strong'
                }`}
              >
                {tag}
                <span className="opacity-50 ml-0.5">{count}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );

  return (
    <div
      ref={cardRef}
      data-testid="weavedoc-mine-browser"
      className="bg-gray-50 dark:bg-surface-raised rounded-xl border border-gray-300 dark:border-surface-line p-5"
    >
      <div className="flex items-center justify-between gap-3 mb-4">
        <div className="flex items-center gap-2 min-w-0">
          <Pickaxe className="w-5 h-5 text-gray-600 dark:text-gray-300 flex-shrink-0" />
          <h2 className="font-semibold text-gray-900 dark:text-white truncate">
            {t('overview.weavedocMine.title')}
          </h2>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {/* `sm:inline!` on purpose — an extension-injected `.hidden` outranks
              an unarmored responsive utility and hides this at every width. */}
          <span className="text-xs text-gray-500 dark:text-gray-400 hidden sm:inline!">
            {t('overview.weavedocMine.summary', {
              truths: counts.truths,
              tags: counts.tags,
              materials: counts.materials,
            })}
          </span>
          {filtersActive && (
            <button
              data-testid="weavedoc-mine-clear"
              onClick={clearFilters}
              className="text-xs px-2 py-0.5 rounded-full bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-surface-emphasis flex items-center gap-1 cursor-pointer"
            >
              <X className="w-3 h-3" />
              {t('overview.weavedocMine.clearFilters')}
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[220px_1fr] gap-5">
        {/* On a phone the sidebar is a closed disclosure: dozens of source rows
            and tag chips would otherwise push the first truth two screens down. */}
        {isMobile ? (
          <div>
            <button
              data-testid="weavedoc-mine-filter-toggle"
              onClick={() => setMobileFiltersOpen((open) => !open)}
              aria-expanded={mobileFiltersOpen}
              className="w-full flex items-center gap-2 px-3 py-2 rounded-lg bg-gray-100 dark:bg-surface-subtle text-xs text-gray-600 dark:text-gray-300 cursor-pointer"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              {t('overview.weavedocMine.mobileFilters', {
                materials: truthsBySource.length,
                tags: tagFrequency.length,
              })}
            </button>
            {mobileFiltersOpen && <div className="mt-3">{sidebar}</div>}
          </div>
        ) : (
          sidebar
        )}

        <div className="min-w-0">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('overview.weavedocMine.searchPlaceholder')}
            aria-label={t('overview.weavedocMine.searchPlaceholder')}
            className="w-full bg-white dark:bg-surface-sunken border border-gray-300 dark:border-surface-line rounded-lg px-3 py-2 text-sm text-gray-900 dark:text-white placeholder:text-gray-400 focus:outline-none focus:border-violet-400 mb-2"
          />

          <div className="flex flex-wrap gap-1.5 mb-3">
            {shownLenses.map((candidate) => (
              <button
                key={candidate}
                data-testid={`weavedoc-lens-${candidate}`}
                onClick={() => setLens(candidate)}
                className={chipClass(lens === candidate)}
              >
                {isCategoryLens(candidate) ? categoryLabel(candidate) : t(`overview.weavedocMine.lens.${candidate}`)}
                <span className="opacity-60 ml-1">
                  {(candidate === 'conflict' && conflictUnknown) || (isCategoryLens(candidate) && judgmentUnknown)
                    ? '?'
                    : lensCounts[candidate]}
                </span>
              </button>
            ))}
          </div>

          {judgmentBlocked ? (
            <div
              data-testid="weavedoc-mine-judgment-unknown"
              className="rounded-lg border border-gray-300 dark:border-surface-line bg-gray-100/60 dark:bg-surface-sunken px-4 py-6 flex items-start gap-2"
            >
              <HelpCircle className="w-4 h-4 mt-0.5 flex-shrink-0 text-gray-500 dark:text-gray-400" />
              <p className="text-xs text-gray-600 dark:text-gray-300 break-words">
                {t('overview.weavedocMine.lensJudgmentUnknown', {
                  reason: data.currentTruths?.reason ?? t('overview.weavedocCurrent.noReason'),
                })}
                {data.currentTruths?.message !== undefined && ` (${data.currentTruths.message})`}
              </p>
            </div>
          ) : conflictBlocked ? (
            <div
              data-testid="weavedoc-mine-conflict-unknown"
              className="rounded-lg border border-gray-300 dark:border-surface-line bg-gray-100/60 dark:bg-surface-sunken px-4 py-6 flex items-start gap-2"
            >
              <HelpCircle className="w-4 h-4 mt-0.5 flex-shrink-0 text-gray-500 dark:text-gray-400" />
              <p className="text-xs text-gray-600 dark:text-gray-300">
                {t('overview.weavedocMine.lensConflictUnknown')}
              </p>
            </div>
          ) : (
            <>
              <div
                data-testid="weavedoc-mine-count"
                className="text-[11px] text-gray-500 dark:text-gray-400 mb-2"
              >
                {t('overview.weavedocMine.resultCount', {
                  shown: visible.length,
                  total: data.truths.length,
                })}
              </div>

              {data.truths.length === 0 ? (
                // ISSUE-124: `counts.truths` is the census FILE count — rows here
                // are the cards that parsed. Zero rows over a nonzero census is
                // "unreadable", not "empty", and points at the parseErrors banner.
                counts.truths > 0 ? (
                  <p
                    data-testid="weavedoc-mine-unreadable"
                    className="text-sm text-gray-500 dark:text-gray-300 py-4"
                  >
                    {t('overview.weavedocMine.emptyMineUnreadable', { count: counts.truths })}
                  </p>
                ) : (
                  <p
                    data-testid="weavedoc-mine-empty"
                    className="text-sm text-gray-500 dark:text-gray-300 py-4"
                  >
                    {t('overview.weavedocMine.emptyMine')}
                  </p>
                )
              ) : visible.length === 0 ? (
                <div data-testid="weavedoc-mine-empty-filter" className="py-4">
                  <p className="text-sm text-gray-500 dark:text-gray-300 mb-2">
                    {t('overview.weavedocMine.emptyFilter')}
                  </p>
                  <button
                    onClick={clearFilters}
                    className="text-xs px-3 py-1 rounded-full bg-gray-100 dark:bg-surface-subtle text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-surface-emphasis cursor-pointer"
                  >
                    {t('overview.weavedocMine.clearFilters')}
                  </button>
                </div>
              ) : (
                /* Bounded, never cut: past ~a screenful the list scrolls inside
                   its own box instead of stretching the overview. `pr-1` keeps
                   the scrollbar off the row content, matching the sidebar. */
                <div
                  data-testid="weavedoc-mine-list"
                  className="space-y-1.5 max-h-[70vh] overflow-y-auto pr-1"
                >
                  {visible.map((truth) => (
                    <WeavedocTruthRow
                      key={truth.id}
                      truth={truth}
                      sourceMaterial={
                        truth.source === undefined ? undefined : materialsById.get(truth.source)
                      }
                      materials={data.materials}
                      projectSlug={projectSlug}
                      query={query}
                      expanded={expanded.has(truth.id)}
                      onToggle={() =>
                        setExpanded((prev) => {
                          const next = new Set(prev);
                          if (next.has(truth.id)) next.delete(truth.id);
                          else next.add(truth.id);
                          return next;
                        })
                      }
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
