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

vi.mock('../../../../hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({
    // Scope is derived from these live sources: /foo is project-scoped, /bar is global.
    commands: [
      { command: '/foo', name: '/foo', description: 'foo desc', category: 'command', scope: 'project' },
      { command: '/bar', name: '/bar', description: 'bar desc', category: 'skill', scope: 'global' },
    ],
  }),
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
});
