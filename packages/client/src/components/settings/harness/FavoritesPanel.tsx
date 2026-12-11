/**
 * Favorites management panel inside the Harness Workbench.
 *
 * Extracted from SnippetPanel (Story 29.2) into its own workbench tab so that
 * command favorites and %snippet% management live in separate panels.
 *
 * Features:
 *   - Scope filter (all / project / global) to view and manage favorites per scope
 *   - Drag-reorder list of favorites
 *   - Add dialog with scope selector (project / global)
 *   - Scope pill on each row (project = orange, global = purple)
 */

import { useState, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useOverlayEscape } from '../../../hooks/useOverlayEscape';
import { AlertTriangle, GripVertical, Star } from 'lucide-react';
import type { SlashCommand } from '@hammoc/shared';
import { useFavoriteCommands } from '../../../hooks/useFavoriteCommands';
import { useSlashCommands } from '../../../hooks/useSlashCommands';
import { isGlobalCommandSource } from '../../../utils/commandScope';
import { commandAccessibleLabel, commandFullNameHint } from '../../../utils/commandLabel';

interface Props {
  projectSlug: string;
}

const SCOPE_FILTERS = ['all', 'project', 'global'] as const;
type ScopeFilter = (typeof SCOPE_FILTERS)[number];

const MAX_FAVORITES = 20;

type ListState = 'loading' | 'ready' | 'failed';

export function FavoritesPanel({ projectSlug }: Props) {
  const { t } = useTranslation('settings');
  const { favoriteCommands, addFavorite, removeFavorite, reorderFavorites, isFavorite } =
    useFavoriteCommands();
  const { commands, isLoaded, loadFailed, isLoading, refresh } = useSlashCommands(projectSlug);
  // Until the command list has answered, a favorite missing from it is unknown,
  // not gone — rows are judged only once it is in, and a failed read says so
  // instead of looking like "no commands" (RU-11.2 v2 #28).
  const listState: ListState = isLoaded ? 'ready' : loadFailed && !isLoading ? 'failed' : 'loading';
  const [showAdd, setShowAdd] = useState(false);
  // The dragged favorite by its command, not its row index — another device can change the list
  // mid-drag (settings sync), and a stored index would then point at a different row or none.
  const [dragCommand, setDragCommand] = useState<string | null>(null);
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all');

  // Resolve each favorite against the live command list. Scope is DERIVED from
  // the command's actual source (global/project/plugin/builtin), never from the
  // stored entry.scope — the same rule the chat chip bar uses. A favorite whose
  // command isn't loaded here is flagged as not-found.
  const resolved = useMemo(
    () =>
      favoriteCommands.map((entry) => {
        const cmd = commands.find((c) => c.command === entry.command);
        return {
          entry,
          cmd,
          isGlobal: cmd ? isGlobalCommandSource(cmd) : entry.scope === 'global',
        };
      }),
    [favoriteCommands, commands],
  );

  const filtered = useMemo(
    () =>
      scopeFilter === 'all'
        ? resolved
        : resolved.filter((r) => (scopeFilter === 'global' ? r.isGlobal : !r.isGlobal)),
    [resolved, scopeFilter],
  );

  const handleDrop = (targetIdx: number) => {
    const target = filtered[targetIdx];
    if (dragCommand === null || !target || target.entry.command === dragCommand) return;
    // Map the dragged and target favorites back to the full list before reordering.
    const fromFull = favoriteCommands.findIndex((e) => e.command === dragCommand);
    const toFull = favoriteCommands.indexOf(target.entry);
    if (fromFull < 0 || toFull < 0) return;
    const next = [...favoriteCommands];
    const [moved] = next.splice(fromFull, 1);
    next.splice(toFull, 0, moved);
    reorderFavorites(next);
    setDragCommand(null);
  };

  const handleMove = (idx: number, direction: -1 | 1) => {
    const targetIdx = idx + direction;
    if (targetIdx < 0 || targetIdx >= filtered.length) return;
    const allNext = [...favoriteCommands];
    const fromFull = favoriteCommands.indexOf(filtered[idx].entry);
    const toFull = favoriteCommands.indexOf(filtered[targetIdx].entry);
    if (fromFull < 0 || toFull < 0) return;
    [allNext[fromFull], allNext[toFull]] = [allNext[toFull], allNext[fromFull]];
    reorderFavorites(allNext);
  };

  return (
    <div className="flex flex-col gap-3" data-testid="favorites-panel">
      <header className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
            {t('harness.favorites.title', { defaultValue: 'Favorites' })}
          </h3>
          <div role="tablist" className="flex items-center gap-1">
            {SCOPE_FILTERS.map((s) => (
              <button
                key={s}
                type="button"
                role="tab"
                aria-selected={scopeFilter === s}
                data-testid={`favorites-filter-${s}`}
                onClick={() => setScopeFilter(s)}
                className={
                  'px-2 py-0.5 text-xs rounded-full ' +
                  (scopeFilter === s
                    ? 'bg-blue-600 text-white'
                    : 'bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200')
                }
              >
                {s === 'all'
                  ? t('harness.favorites.filter.all', { defaultValue: 'All' })
                  : s === 'project'
                    ? t('harness.favorites.filter.project', { defaultValue: 'Project' })
                    : t('harness.favorites.filter.global', { defaultValue: 'Global' })}
              </button>
            ))}
          </div>
        </div>
        <button
          type="button"
          onClick={() => setShowAdd(true)}
          disabled={favoriteCommands.length >= MAX_FAVORITES}
          data-testid="favorites-add-cta"
          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded-md bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
        >
          <Star className="w-3.5 h-3.5" />
          {t('harness.favorites.addCta', { defaultValue: 'Add favorite' })}
        </button>
      </header>

      {listState === 'loading' && favoriteCommands.length > 0 && (
        <p role="status" data-testid="favorites-list-loading" className="text-xs text-gray-600 dark:text-gray-400">
          {t('harness.favorites.loading', { defaultValue: 'Loading commands…' })}
        </p>
      )}
      {listState === 'failed' && (
        <div
          role="alert"
          data-testid="favorites-list-error"
          className="flex items-center justify-between gap-2 rounded-md border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-3 py-2 text-xs text-red-700 dark:text-red-300"
        >
          <span>
            {t('harness.favorites.loadFailed', {
              defaultValue: 'Could not load the command list, so favorites cannot be checked.',
            })}
          </span>
          <button
            type="button"
            onClick={refresh}
            className="px-2 py-0.5 rounded border border-red-300 dark:border-red-700 hover:bg-red-100 dark:hover:bg-red-900/40"
          >
            {t('button.retry', { ns: 'common' })}
          </button>
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="rounded-md border border-dashed border-gray-300 dark:border-gray-700 p-4 text-sm text-gray-600 dark:text-gray-400">
          {scopeFilter === 'all'
            ? t('harness.favorites.empty', {
                defaultValue:
                  'No favorites yet — pick frequently used /slash commands to surface them in the chip bar above the chat input.',
              })
            : t('harness.favorites.emptyFiltered', {
                scope: scopeFilter === 'project'
                  ? t('harness.favorites.scope.project')
                  : t('harness.favorites.scope.global'),
                defaultValue: `No ${scopeFilter} favorites yet.`,
              })}
        </div>
      ) : (
        <ul role="list" className="flex flex-col gap-1.5">
          {filtered.map(({ entry, cmd, isGlobal }, idx) => {
            const judged = listState === 'ready';
            const valid = Boolean(cmd);
            // Short name alone can collide (/foo vs /mytools:sub:foo) — label with the full invocation too (RU-11.2 v2 #39).
            const rowLabel = cmd ? commandAccessibleLabel(cmd) : entry.command;
            const fullName = cmd ? commandFullNameHint(cmd) : null;
            return (
              <li
                key={`fav-${entry.command}`}
                data-testid={`favorite-row-${idx}`}
                draggable
                role="button"
                tabIndex={0}
                aria-keyshortcuts="ArrowUp ArrowDown"
                aria-label={t('harness.favorites.rowAria', {
                  command: rowLabel,
                  index: idx + 1,
                  total: filtered.length,
                  defaultValue: `Favorite ${rowLabel}, position ${idx + 1} of ${filtered.length}. Use Arrow Up or Arrow Down to reorder.`,
                })}
                onDragStart={() => setDragCommand(entry.command)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={() => handleDrop(idx)}
                onDragEnd={() => setDragCommand(null)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowUp' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
                    e.preventDefault();
                    handleMove(idx, -1);
                  } else if (e.key === 'ArrowDown' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
                    e.preventDefault();
                    handleMove(idx, 1);
                  }
                }}
                className={
                  'flex flex-wrap sm:flex-nowrap items-center gap-2 rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500 ' +
                  (dragCommand === entry.command ? 'opacity-50' : '')
                }
              >
                <span
                  aria-label={t('harness.favorites.dragHandle', { defaultValue: 'Drag to reorder' })}
                  className="cursor-grab text-gray-400"
                >
                  <GripVertical className="w-4 h-4" />
                </span>
                {/* Both lines wrap inside the cell instead of truncating: on a
                    phone the name cell is ~140px (narrower at 360px), and an
                    ellipsis would cut off exactly the part that tells commands
                    apart. The full invocation gets its own line (RU-11.2 v2
                    verify15); when the short name already is the full name there
                    is no second line, so the short-name line must not truncate
                    either (RU-11.2 v2 verify19). */}
                <span className="font-mono text-xs flex-1 min-w-0 text-gray-900 dark:text-gray-100">
                  <span data-testid={`favorite-name-${idx}`} className="block break-all">
                    {cmd?.name ?? entry.command}
                  </span>
                  {fullName && (
                    <span data-testid={`favorite-fullname-${idx}`} className="block break-all text-gray-500 dark:text-gray-400">
                      {fullName}
                    </span>
                  )}
                </span>
                {judged && valid && (
                  <span
                    data-testid={`favorite-scope-badge-${idx}`}
                    title={isGlobal
                      ? t('harness.favorites.scope.globalHint', { defaultValue: 'Global — available in every project' })
                      : t('harness.favorites.scope.projectHint', { defaultValue: 'Project — only in this project' })}
                    className={
                      'inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium ' +
                      (isGlobal
                        ? 'bg-purple-100 dark:bg-purple-900/40 text-purple-800 dark:text-purple-200'
                        : 'bg-orange-100 dark:bg-orange-900/40 text-orange-800 dark:text-orange-200')
                    }
                  >
                    {isGlobal
                      ? t('harness.favorites.scope.global', { defaultValue: 'Global' })
                      : t('harness.favorites.scope.project', { defaultValue: 'Project' })}
                  </span>
                )}
                {judged && !valid && (
                  <span className="inline-flex items-center gap-1 text-xs text-amber-700 dark:text-amber-300">
                    <AlertTriangle className="w-3 h-3" />
                    {t('harness.favorites.notFound', { defaultValue: 'Not found' })}
                  </span>
                )}
                <span className="flex sm:hidden gap-1">
                  <button
                    type="button"
                    onClick={() => handleMove(idx, -1)}
                    disabled={idx === 0}
                    aria-label={t('harness.favorites.moveUp', { defaultValue: 'Move up' })}
                    className="p-1 text-gray-500 dark:text-gray-400 disabled:opacity-50"
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    onClick={() => handleMove(idx, 1)}
                    disabled={idx === filtered.length - 1}
                    aria-label={t('harness.favorites.moveDown', { defaultValue: 'Move down' })}
                    className="p-1 text-gray-500 dark:text-gray-400 disabled:opacity-50"
                  >
                    ↓
                  </button>
                </span>
                <button
                  type="button"
                  data-testid={`favorite-remove-${idx}`}
                  onClick={() => removeFavorite(entry)}
                  aria-label={t('harness.favorites.remove', {
                    defaultValue: 'Remove favorite',
                  })}
                  className="px-1.5 py-0.5 text-xs text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 rounded"
                >
                  ✕
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {showAdd && (
        <AddFavoriteDialog
          candidates={commands.filter((c) => !isFavorite(c.command))}
          listState={listState}
          onSubmit={(cmd) => {
            if (favoriteCommands.length >= MAX_FAVORITES) return;
            // Store the derived scope so the fallback (when a command is
            // temporarily unavailable) is accurate; display always re-derives it.
            addFavorite(cmd.command, isGlobalCommandSource(cmd) ? 'global' : 'project');
            setShowAdd(false);
          }}
          onClose={() => setShowAdd(false)}
          maxReached={favoriteCommands.length >= MAX_FAVORITES}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Add favorite dialog — scope is derived from each command's source, so there's
// no manual scope picker.
// ---------------------------------------------------------------------------

interface AddFavoriteDialogProps {
  candidates: SlashCommand[];
  listState: ListState;
  maxReached: boolean;
  onSubmit(cmd: SlashCommand): void;
  onClose(): void;
}

function AddFavoriteDialog({ candidates, listState, maxReached, onSubmit, onClose }: AddFavoriteDialogProps) {
  const { t } = useTranslation('settings');
  // Escape closes it like Close (RU-11.3 v2 #25).
  useOverlayEscape(true, onClose);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('harness.favorites.addTitle', {
        defaultValue: 'Add favorite slash command',
      })}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
      data-testid="favorites-add-dialog"
    >
      <div
        className="w-full max-w-md max-h-[70vh] overflow-y-auto rounded-lg bg-white dark:bg-gray-900 p-5 shadow-lg flex flex-col gap-3"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
          {t('harness.favorites.addTitle', { defaultValue: 'Add favorite' })}
        </h2>

        {maxReached && (
          <p role="alert" className="text-xs text-amber-700 dark:text-amber-300">
            {t('harness.favorites.maxReached', {
              max: MAX_FAVORITES,
              defaultValue: `You can star at most ${MAX_FAVORITES} commands. Remove one to add another.`,
            })}
          </p>
        )}
        {listState === 'loading' ? (
          <p role="status" className="text-sm text-gray-600 dark:text-gray-400">
            {t('harness.favorites.loading', { defaultValue: 'Loading commands…' })}
          </p>
        ) : listState === 'failed' ? (
          <p role="alert" className="text-sm text-red-700 dark:text-red-300">
            {t('harness.favorites.loadFailed', {
              defaultValue: 'Could not load the command list, so favorites cannot be checked.',
            })}
          </p>
        ) : candidates.length === 0 ? (
          <p className="text-sm text-gray-600 dark:text-gray-400">
            {t('harness.favorites.noCandidates', {
              defaultValue: 'No more commands available — every visible /slash command is already starred.',
            })}
          </p>
        ) : (
          <ul role="list" className="flex flex-col gap-1">
            {candidates.map((cmd) => {
              const fullName = commandFullNameHint(cmd);
              return (
              <li key={cmd.command}>
                <button
                  type="button"
                  data-testid={`favorite-add-${cmd.command}`}
                  onClick={() => onSubmit(cmd)}
                  disabled={maxReached}
                  className="w-full text-left px-2 py-1.5 rounded hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-50"
                >
                  <span className="font-mono text-xs">{cmd.name}</span>
                  {fullName && (
                    <span className="ml-2 font-mono text-xs text-gray-500 dark:text-gray-400">{fullName}</span>
                  )}
                  {cmd.description && (
                    <span className="block text-xs text-gray-600 dark:text-gray-400">
                      {cmd.description}
                    </span>
                  )}
                </button>
              </li>
              );
            })}
          </ul>
        )}
        <div className="flex justify-end pt-1">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-sm rounded-md text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {t('button.close', { ns: 'common' })}
          </button>
        </div>
      </div>
    </div>
  );
}
