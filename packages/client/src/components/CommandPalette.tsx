/**
 * CommandPalette - Autocomplete popup for slash commands
 * [Source: Story 5.1 - Task 3]
 *
 * Features:
 * - Category-based grouping (skills, agents, tasks, slash commands, built-ins — translated labels)
 * - Filter-based matching (partial, case-insensitive)
 * - Keyboard navigation support
 * - ARIA accessibility (listbox pattern)
 * - Max height with scroll
 * - Responsive width
 */

import { useRef, useEffect, useMemo } from 'react';
import { Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SlashCommand } from '@hammoc/shared';

interface CommandPaletteProps {
  /** Available slash commands */
  commands: SlashCommand[];
  /** Current filter string (without leading "/") */
  filter: string;
  /** Currently selected index */
  selectedIndex: number;
  /** Callback when a command is selected */
  onSelect: (command: SlashCommand) => void;
  /** Callback to close the palette */
  onClose: () => void;
  /** Check if a command is favorited (Story 9.5) */
  isFavorite?: (command: string) => boolean;
  /** Toggle favorite status for a command (Story 9.5) */
  onToggleFavorite?: (command: string) => void;
}

/**
 * Group by category in first-appearance order and flatten (Story BS-19).
 *
 * The palette renders grouped and assigns its row numbers AFTER grouping, while the
 * chat input numbers the FLAT array this function returns. They only agree if this
 * order already IS the display order — which used to be true by accident, because
 * the server emitted the list in category blocks. The engine roster interleaves
 * categories, so the accident is gone and the order has to be made explicit here;
 * otherwise the arrow-highlighted row and the command Enter types drift apart.
 *
 * Grouping by `category` rather than by the translated label is equivalent, because
 * every one of the five categories has its own label — no two collapse into one
 * group. It also keeps this function pure (no `t` dependency).
 */
function orderForDisplay(commands: SlashCommand[]): SlashCommand[] {
  const buckets = new Map<SlashCommand['category'], SlashCommand[]>();
  for (const cmd of commands) {
    const bucket = buckets.get(cmd.category);
    if (bucket) bucket.push(cmd);
    else buckets.set(cmd.category, [cmd]);
  }
  return Array.from(buckets.values()).flat();
}

/**
 * Filter commands by query string (case-insensitive, partial match).
 *
 * This is the ONE place display-excluded commands are dropped, and it is shared by
 * the palette (which shows the list) and the chat input (which owns keyboard
 * selection). Filtering in the palette's render instead would let the two lists
 * differ in length, so Enter on the highlighted first row would send a hidden
 * command — the exact double control path the hiding exists to prevent.
 */
function filterCommands(commands: SlashCommand[], query: string): SlashCommand[] {
  // Before the empty-query shortcut on purpose: `/` with nothing after it is the
  // palette's most common state, and it is where the built-in seed sits at index 0.
  const visible = commands.filter((cmd) => !cmd.hiddenFromPalette);
  if (!query) return orderForDisplay(visible);

  const normalizedQuery = query.toLowerCase();

  return orderForDisplay(
    visible.filter((cmd) => {
      const fullCommand = cmd.command.toLowerCase();
      const name = cmd.name.toLowerCase();
      const lastSegment = fullCommand.split(':').pop() || '';

      return (
        fullCommand.includes(normalizedQuery) ||
        name.includes(normalizedQuery) ||
        lastSegment.includes(normalizedQuery) ||
        // Story BS-19 (AC6): /cost and /stats have to find /usage.
        (cmd.aliases?.some((alias) => alias.toLowerCase().includes(normalizedQuery)) ?? false)
      );
    }),
  );
}

/**
 * True when `input` (a palette query with its `/`) is exactly a hidden command or
 * one of a hidden command's aliases. The palette must not open then: the filter
 * above drops the hidden command, so the rows left are other commands that merely
 * CONTAIN the typed name (`/compact` → `/autocompact`, `/agents` → every BMad
 * `/<prefix>:agents:<id>`), and Enter/Tab would put one of those in place of what
 * the user typed. Hiding keeps a command off the palette; it never stops typing it
 * out (BS-19 AC3). Matched on the command string and aliases, case-sensitively —
 * never on the display name, which for agents is an upper-case id (RU-03.3 v2 #24).
 */
function isExactHiddenCommand(commands: SlashCommand[], input: string): boolean {
  if (!input.startsWith('/')) return false;
  const bare = input.slice(1);
  return commands.some(
    (cmd) =>
      cmd.hiddenFromPalette &&
      (cmd.command === input || (cmd.aliases?.includes(bare) ?? false)),
  );
}

type CategoryLabelResolver = (category: SlashCommand['category']) => string;

/**
 * Translated group header for each of the five categories. The label doubles as the
 * group key (see `groupCommands`), so within every locale the five strings must stay
 * distinct — e.g. Story BS-19 gave `builtin` (the ~50-entry engine roster) a label
 * that reads differently from the neighbouring `.claude/commands` group, because
 * identical strings would silently merge the two groups into one.
 */
const CATEGORY_LABELS: Record<SlashCommand['category'], { key: string; fallback: string }> = {
  skill: { key: 'commandPalette.category.skill', fallback: 'Skills' },
  agent: { key: 'commandPalette.category.agent', fallback: 'Agents' },
  task: { key: 'commandPalette.category.task', fallback: 'Tasks' },
  command: { key: 'commandPalette.category.command', fallback: 'Slash Commands' },
  builtin: { key: 'commandPalette.category.builtin', fallback: 'Built-in' },
};

/**
 * Group commands by category. Story 28.5 introduced a `'command'` category for
 * slash commands sourced from `.claude/commands/**\/*.md` (project, global, and
 * plugin scopes). Its label is i18n-resolved via `commandPalette.category.command`.
 */
function groupCommands(
  commands: SlashCommand[],
  resolveLabel: CategoryLabelResolver,
): Map<string, SlashCommand[]> {
  const groups = new Map<string, SlashCommand[]>();
  for (const cmd of commands) {
    const key = resolveLabel(cmd.category);
    const group = groups.get(key) ?? [];
    group.push(cmd);
    groups.set(key, group);
  }
  return groups;
}

export function CommandPalette({
  commands,
  filter,
  selectedIndex,
  onSelect,
  onClose: _onClose,
  isFavorite,
  onToggleFavorite,
}: CommandPaletteProps) {
  const { t } = useTranslation('common');
  const listRef = useRef<HTMLUListElement>(null);

  const filtered = useMemo(() => filterCommands(commands, filter), [commands, filter]);
  const resolveLabel = useMemo<CategoryLabelResolver>(
    () => (category) => {
      // A value outside the five shared categories joins the built-in group rather
      // than getting an untranslated label of its own.
      const label = CATEGORY_LABELS[category] ?? CATEGORY_LABELS.builtin;
      return t(label.key, { defaultValue: label.fallback });
    },
    [t],
  );
  const grouped = useMemo(
    () => groupCommands(filtered, resolveLabel),
    [filtered, resolveLabel],
  );

  // Scroll selected item into view
  useEffect(() => {
    const selectedEl = listRef.current?.querySelector('[aria-selected="true"]');
    if (selectedEl) {
      selectedEl.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedIndex]);

  // Build flat index for aria-selected mapping
  let flatIndex = 0;

  if (filtered.length === 0) {
    return (
      <div
        data-testid="command-palette"
        className="absolute bottom-full left-0 right-0 mb-1 bg-white dark:bg-surface-raised
                   border border-gray-300 dark:border-surface-line rounded-lg shadow-lg
                   max-h-[300px] overflow-y-auto z-50"
      >
        <p className="text-center text-gray-500 dark:text-gray-300 text-sm py-4">
          {t('command.noMatch')}
        </p>
      </div>
    );
  }

  return (
    <ul
      ref={listRef}
      role="listbox"
      id="command-palette"
      aria-label={t('command.slashListAria')}
      data-testid="command-palette"
      className="absolute bottom-full left-0 right-0 mb-1 bg-white dark:bg-surface-raised
                 border border-gray-300 dark:border-surface-line rounded-lg shadow-lg
                 max-h-[300px] overflow-y-auto z-50 py-1"
    >
      {Array.from(grouped.entries()).map(([category, cmds]) => (
        <li key={category} role="presentation">
          <div className="px-3 py-1.5 text-xs font-semibold text-gray-500 dark:text-gray-300 uppercase tracking-wider">
            {category}
          </div>
          <ul role="group" aria-label={category}>
            {cmds.map((cmd) => {
              const currentIndex = flatIndex++;
              const isSelected = currentIndex === selectedIndex;

              return (
                <li
                  key={cmd.command}
                  role="option"
                  id={`command-option-${currentIndex}`}
                  aria-selected={isSelected}
                  onClick={() => onSelect(cmd)}
                  className={`px-3 py-2 cursor-pointer flex items-start gap-2
                    ${isSelected
                      ? 'bg-blue-100 dark:bg-blue-900/40 text-blue-900 dark:text-blue-100'
                      : 'hover:bg-gray-100 dark:hover:bg-surface-subtle text-gray-900 dark:text-gray-100'
                    }`}
                >
                  {cmd.icon && (
                    <span className="text-base flex-shrink-0" aria-hidden="true">
                      {cmd.icon}
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium truncate">
                      {cmd.command}
                      {/* Story BS-19 (AC6): the engine types this field as a required
                          string, so most commands carry "" — render on content, not
                          on presence, or every other row grows an empty gap. */}
                      {cmd.argumentHint && (
                        <span className="ml-1.5 font-normal text-gray-500 dark:text-gray-400">
                          {cmd.argumentHint}
                        </span>
                      )}
                    </div>
                    {cmd.description && (
                      <div className="text-xs text-gray-500 dark:text-gray-300 truncate">
                        {cmd.description}
                      </div>
                    )}
                  </div>
                  {isFavorite && onToggleFavorite && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleFavorite(cmd.command);
                      }}
                      aria-label={isFavorite(cmd.command) ? t('command.removeFavorite') : t('command.addFavorite')}
                      className="flex-shrink-0 p-1 rounded hover:bg-gray-200 dark:hover:bg-surface-hover transition-colors"
                    >
                      <Star
                        className={`w-4 h-4 ${isFavorite(cmd.command) ? 'fill-yellow-400 text-yellow-400' : 'text-gray-400 hover:text-yellow-400'}`}
                      />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </li>
      ))}
    </ul>
  );
}

// Export for testing
export { filterCommands, isExactHiddenCommand };
