/**
 * FavoritesPanel component tests.
 *
 * Covers:
 *  - renders favorites list with scope pills
 *  - scope filter narrows visible favorites
 *  - reorder via Arrow keys calls reorderFavorites
 *  - MAX_FAVORITES guard disables the "Add favorite" CTA
 *  - marks deleted favorites as "Not found"
 *  - add dialog includes scope selector
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        if (opts && typeof opts === 'object' && opts.defaultValue) {
          return String(opts.defaultValue);
        }
        return key;
      },
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

const reorderSpy = vi.fn();
const removeSpy = vi.fn();
const addSpy = vi.fn();
let favoriteCommandsMock: Array<{ command: string; scope?: 'project' | 'global' }> = [];

vi.mock('../../../../hooks/useFavoriteCommands', () => ({
  useFavoriteCommands: () => ({
    favoriteCommands: favoriteCommandsMock,
    addFavorite: addSpy,
    removeFavorite: removeSpy,
    reorderFavorites: reorderSpy,
    isFavorite: (cmd: string) =>
      favoriteCommandsMock.some((entry) => entry.command === cmd),
  }),
}));

// Scope is derived from these live sources: /foo is project-scoped, /bar is global.
const LIVE_COMMANDS = [
  { command: '/foo', name: '/foo', description: 'foo desc', category: 'command', scope: 'project' },
  { command: '/bar', name: '/bar', description: 'bar desc', category: 'skill', scope: 'global' },
];
const refreshSpy = vi.fn();
let slashMock: { commands: typeof LIVE_COMMANDS; isLoaded: boolean; loadFailed: boolean; isLoading: boolean };

vi.mock('../../../../hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({ ...slashMock, starCommands: {}, refresh: refreshSpy }),
}));

import { FavoritesPanel } from '../FavoritesPanel';

async function renderPanel() {
  let result: ReturnType<typeof render> | undefined;
  await act(async () => {
    result = render(<FavoritesPanel projectSlug="slug" />);
  });
  return result!;
}

describe('FavoritesPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    favoriteCommandsMock = [];
    slashMock = { commands: LIVE_COMMANDS, isLoaded: true, loadFailed: false, isLoading: false };
  });

  // RU-11.2 v2 #28: a favorite missing from a list that has not answered yet is unknown, not gone.
  describe('RU-11.2 v2 #28 — before the command list answers', () => {
    it('shows loading instead of "Not found" until the list is in, then judges the rows', async () => {
      favoriteCommandsMock = [{ command: '/foo', scope: 'project' }, { command: '/missing', scope: 'project' }];
      slashMock = { commands: [], isLoaded: false, loadFailed: false, isLoading: true };
      const { rerender } = await renderPanel();
      expect(screen.queryByText(/not found/i)).toBeNull();
      expect(screen.getByTestId('favorites-list-loading')).toBeTruthy();
      expect(screen.queryByTestId('favorite-scope-badge-0')).toBeNull();

      slashMock = { commands: LIVE_COMMANDS, isLoaded: true, loadFailed: false, isLoading: false };
      await act(async () => { rerender(<FavoritesPanel projectSlug="slug" />); });
      expect(screen.queryByTestId('favorites-list-loading')).toBeNull();
      expect(screen.getByTestId('favorite-scope-badge-0').textContent).toContain('Project');
      expect(screen.getAllByText(/not found/i)).toHaveLength(1); // only /missing
    });

    it('a failed read says so (with a retry) instead of marking every favorite "Not found"', async () => {
      favoriteCommandsMock = [{ command: '/foo', scope: 'project' }];
      slashMock = { commands: [], isLoaded: false, loadFailed: true, isLoading: false };
      await renderPanel();
      expect(screen.getByTestId('favorites-list-error')).toBeTruthy();
      expect(screen.queryByText(/not found/i)).toBeNull();
      fireEvent.click(screen.getByText('button.retry'));
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    });

    it('the add dialog does not claim "every command is starred" before the list answers or after it fails', async () => {
      slashMock = { commands: [], isLoaded: false, loadFailed: false, isLoading: true };
      const { rerender } = await renderPanel();
      fireEvent.click(screen.getByTestId('favorites-add-cta'));
      const dialog = screen.getByTestId('favorites-add-dialog');
      expect(dialog.textContent).not.toMatch(/already starred/i);
      expect(dialog.textContent).toMatch(/loading commands/i);

      slashMock = { commands: [], isLoaded: false, loadFailed: true, isLoading: false };
      await act(async () => { rerender(<FavoritesPanel projectSlug="slug" />); });
      expect(screen.getByTestId('favorites-add-dialog').textContent).not.toMatch(/already starred/i);
      expect(screen.getByTestId('favorites-add-dialog').textContent).toMatch(/could not load/i);
    });

    it('drag-reorder works before the rows are judged', async () => {
      favoriteCommandsMock = [{ command: '/foo' }, { command: '/bar' }];
      slashMock = { commands: [], isLoaded: false, loadFailed: false, isLoading: true };
      await renderPanel();
      fireEvent.dragStart(screen.getByTestId('favorite-row-1'));
      fireEvent.drop(screen.getByTestId('favorite-row-0'));
      expect(reorderSpy).toHaveBeenCalledWith([{ command: '/bar' }, { command: '/foo' }]);
    });
  });

  it('RU-11.2 v2 #19: a list change mid-drag reorders the dragged favorite, not the row index', async () => {
    favoriteCommandsMock = [{ command: '/foo' }, { command: '/bar' }, { command: '/baz' }];
    const { rerender } = await renderPanel();
    fireEvent.dragStart(screen.getByTestId('favorite-row-2')); // /baz
    // Another device removes /foo while the drag is in progress (settings sync).
    favoriteCommandsMock = [{ command: '/bar' }, { command: '/baz' }];
    await act(async () => {
      rerender(<FavoritesPanel projectSlug="slug" />);
    });
    fireEvent.drop(screen.getByTestId('favorite-row-0')); // onto /bar
    expect(reorderSpy).toHaveBeenCalledWith([{ command: '/baz' }, { command: '/bar' }]);
  });

  it('shows the empty state when there are no favorites', async () => {
    await renderPanel();
    expect(screen.getByText(/no favorites yet/i)).toBeTruthy();
  });

  it('renders favorites with scope pills derived from the command source', async () => {
    // Both stored as 'project' — the badges must still reflect the live source
    // (/foo project, /bar global), not the stored scope.
    favoriteCommandsMock = [
      { command: '/foo', scope: 'project' },
      { command: '/bar', scope: 'project' },
    ];
    await renderPanel();
    expect(screen.getByTestId('favorite-row-0')).toBeTruthy();
    expect(screen.getByTestId('favorite-row-1')).toBeTruthy();
    expect(screen.getByTestId('favorite-scope-badge-0').textContent).toContain('Project');
    expect(screen.getByTestId('favorite-scope-badge-1').textContent).toContain('Global');
  });

  it('filters by scope (derived) when a filter tab is selected', async () => {
    favoriteCommandsMock = [
      { command: '/foo', scope: 'project' },
      { command: '/bar', scope: 'global' },
    ];
    await renderPanel();
    const user = userEvent.setup();
    await user.click(screen.getByTestId('favorites-filter-global'));
    await waitFor(() => {
      expect(screen.queryByText('/foo')).toBeNull();
    });
    expect(screen.getByText('/bar')).toBeTruthy();
  });

  it('reorders favorites with ArrowDown', async () => {
    favoriteCommandsMock = [
      { command: '/foo', scope: 'project' },
      { command: '/bar', scope: 'project' },
    ];
    await renderPanel();
    const row0 = screen.getByTestId('favorite-row-0');
    fireEvent.keyDown(row0, { key: 'ArrowDown' });
    expect(reorderSpy).toHaveBeenCalledTimes(1);
    expect(reorderSpy.mock.calls[0][0].map((e: { command: string }) => e.command)).toEqual([
      '/bar',
      '/foo',
    ]);
  });

  it('disables the Add favorite CTA when MAX_FAVORITES is reached', async () => {
    favoriteCommandsMock = Array.from({ length: 20 }, (_, i) => ({
      command: `/cmd-${i}`,
      scope: 'project' as const,
    }));
    await renderPanel();
    const cta = screen.getByTestId('favorites-add-cta');
    expect((cta as HTMLButtonElement).disabled).toBe(true);
  });

  it('marks deleted favorites as "Not found"', async () => {
    favoriteCommandsMock = [{ command: '/missing', scope: 'project' }];
    await renderPanel();
    expect(screen.getByText(/not found/i)).toBeTruthy();
  });

  it('opens the add dialog without a manual scope selector', async () => {
    await renderPanel();
    const user = userEvent.setup();
    await user.click(screen.getByTestId('favorites-add-cta'));
    await waitFor(() => {
      expect(screen.getByTestId('favorites-add-dialog')).toBeTruthy();
    });
    // Scope is derived from each command's source — no manual picker.
    expect(screen.queryByTestId('favorites-add-scope')).toBeNull();
  });

  it('adds a favorite with the scope derived from the command source', async () => {
    await renderPanel();
    const user = userEvent.setup();
    await user.click(screen.getByTestId('favorites-add-cta'));
    await waitFor(() => screen.getByTestId('favorites-add-dialog'));
    await user.click(screen.getByTestId('favorite-add-/bar'));
    // /bar loads from a global source → stored as 'global'.
    expect(addSpy).toHaveBeenCalledWith('/bar', 'global');
  });
  // RU-11.2 v2 #39: the short name is the last path segment, so a nested or plugin
  // command shares it with a root command — rows and candidates must tell them apart.
  describe('RU-11.2 v2 #39 — commands that share a short name', () => {
    const COLLIDING = [
      { command: '/foo', name: 'foo', description: 'root foo', category: 'command', scope: 'project' },
      { command: '/mytools:sub:foo', name: 'foo', description: 'nested foo', category: 'command', scope: 'project' },
      { command: '/deploy', name: 'deploy', description: 'global deploy', category: 'command', scope: 'global' },
      { command: '/ops:deploy', name: 'deploy', description: 'plugin deploy', category: 'command', scope: 'plugin' },
    ];

    it('rows show the full invocation (and announce it) when the short name does not spell it', async () => {
      favoriteCommandsMock = COLLIDING.map((c) => ({ command: c.command }));
      slashMock = { commands: COLLIDING, isLoaded: true, loadFailed: false, isLoading: false };
      await renderPanel();
      const rows = [0, 1, 2, 3].map((i) => screen.getByTestId(`favorite-row-${i}`));
      // Root /foo and global /deploy keep the bare name (scenario B-13-03 'foo | Project | x').
      expect(screen.queryByTestId('favorite-fullname-0')).toBeNull();
      expect(screen.queryByTestId('favorite-fullname-2')).toBeNull();
      expect(screen.getByTestId('favorite-fullname-1').textContent).toBe('/mytools:sub:foo');
      expect(screen.getByTestId('favorite-fullname-3').textContent).toBe('/ops:deploy');
      // Visible text and accessible names are pairwise distinct.
      expect(rows[0].textContent).not.toBe(rows[1].textContent);
      expect(rows[2].textContent).not.toBe(rows[3].textContent);
      const labels = rows.map((r) => r.getAttribute('aria-label'));
      expect(new Set(labels).size).toBe(4);
      expect(labels[1]).toContain('/mytools:sub:foo');
      expect(labels[3]).toContain('/ops:deploy');
      expect(labels[0]).toContain('Favorite foo,');
    });

    it('add-dialog candidates with descriptions are distinguishable by their visible label', async () => {
      favoriteCommandsMock = [];
      slashMock = { commands: COLLIDING, isLoaded: true, loadFailed: false, isLoading: false };
      await renderPanel();
      fireEvent.click(screen.getByTestId('favorites-add-cta'));
      const label = (cmd: string) => {
        const btn = screen.getByTestId(`favorite-add-${cmd}`);
        const desc = COLLIDING.find((c) => c.command === cmd)!.description;
        return (btn.textContent ?? '').replace(desc, '');
      };
      expect(label('/foo')).toBe('foo');
      expect(label('/mytools:sub:foo')).toContain('/mytools:sub:foo');
      expect(label('/deploy')).toBe('deploy');
      expect(label('/ops:deploy')).toContain('/ops:deploy');
    });

    // verify15: on a phone the row's name cell is ~140px. If the full invocation
    // shares the short name's single truncated line, the distinguishing prefix is
    // the part that gets cut ("create-board-issue /…" for two plugins' commands).
    // jsdom cannot measure layout, so assert the structure: the full name is never
    // inside a truncating (ellipsis) box and wraps on its own line instead.
    it('row full invocation is outside the truncated line and wraps, so a phone width never cuts it', async () => {
      const PLUGIN_TWINS = [
        { command: '/tools:create-board-issue', name: 'create-board-issue', description: 'a', category: 'command', scope: 'plugin' },
        { command: '/ops:create-board-issue', name: 'create-board-issue', description: 'b', category: 'command', scope: 'plugin' },
      ];
      favoriteCommandsMock = PLUGIN_TWINS.map((c) => ({ command: c.command }));
      slashMock = { commands: PLUGIN_TWINS, isLoaded: true, loadFailed: false, isLoading: false };
      await renderPanel();
      for (const i of [0, 1]) {
        const row = screen.getByTestId(`favorite-row-${i}`);
        const full = screen.getByTestId(`favorite-fullname-${i}`);
        expect(full.textContent).toBe(PLUGIN_TWINS[i].command);
        for (let el: HTMLElement | null = full; el && el !== row; el = el.parentElement) {
          expect(el.classList.contains('truncate')).toBe(false);
        }
        expect(full.classList.contains('block')).toBe(true);
        expect(full.classList.contains('break-all')).toBe(true);
        // The short name sits on its own line, which wraps too (verify19).
        const short = screen.getByTestId(`favorite-name-${i}`);
        expect(short.classList.contains('truncate')).toBe(false);
        expect(short.classList.contains('break-all')).toBe(true);
      }
    });

    // verify19: when the short name already is the full invocation (an
    // engine-listed plugin skill such as /hammoc:create-board-issue), no
    // full-name line is added, so the short-name line is the only place the name
    // appears. It must wrap rather than truncate, or a phone shows "hammoc:crea…".
    it('row whose short name equals the full invocation wraps its only name line instead of truncating', async () => {
      const SKILLS = [
        { command: '/hammoc:create-board-issue', name: 'hammoc:create-board-issue', description: 'a', category: 'skill', scope: 'plugin' },
        { command: '/hammoc:script-from-prompt', name: 'hammoc:script-from-prompt', description: 'b', category: 'skill', scope: 'plugin' },
      ];
      favoriteCommandsMock = SKILLS.map((c) => ({ command: c.command }));
      slashMock = { commands: SKILLS, isLoaded: true, loadFailed: false, isLoading: false };
      await renderPanel();
      for (const i of [0, 1]) {
        const row = screen.getByTestId(`favorite-row-${i}`);
        expect(screen.queryByTestId(`favorite-fullname-${i}`)).toBeNull();
        const name = screen.getByTestId(`favorite-name-${i}`);
        expect(name.textContent).toBe(SKILLS[i].name);
        for (let el: HTMLElement | null = name; el && el !== row; el = el.parentElement) {
          expect(el.classList.contains('truncate')).toBe(false);
        }
        expect(name.classList.contains('block')).toBe(true);
        expect(name.classList.contains('break-all')).toBe(true);
      }
    });
  });
});
