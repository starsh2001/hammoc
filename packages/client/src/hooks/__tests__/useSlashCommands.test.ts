/**
 * useSlashCommands Hook Tests
 * [Source: Story 5.1 - Task 2]
 */

import { renderHook, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useSlashCommands } from '../useSlashCommands';
import type { SlashCommand, StarCommand } from '@hammoc/shared';

const mockList = vi.fn();

vi.mock('../../services/api/commands', () => ({
  commandsApi: {
    list: (...args: unknown[]) => mockList(...args),
  },
}));

const mockCommands: SlashCommand[] = [
  {
    command: '/BMad:agents:pm',
    name: 'PM',
    description: 'Product Manager',
    category: 'agent',
    icon: '\uD83D\uDCCB',
  },
  {
    command: '/BMad:tasks:create-doc',
    name: 'create-doc',
    description: 'create-doc task',
    category: 'task',
  },
];

describe('useSlashCommands', () => {
  const mockStarCommands: Record<string, StarCommand[]> = {
    pm: [{ agentId: 'pm', command: 'help', description: 'Show help' }],
    sm: [{ agentId: 'sm', command: 'draft', description: 'Draft story' }],
  };

  beforeEach(() => {
    mockList.mockResolvedValue({ commands: mockCommands, starCommands: mockStarCommands });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('should fetch commands when projectSlug is provided', async () => {
    const { result } = renderHook(() => useSlashCommands('test-slug'));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(mockList).toHaveBeenCalledWith('test-slug');
    expect(result.current.commands).toEqual(mockCommands);
  });

  it('should return empty array when projectSlug is undefined', () => {
    const { result } = renderHook(() => useSlashCommands(undefined));

    expect(result.current.commands).toEqual([]);
    expect(mockList).not.toHaveBeenCalled();
  });

  it('should show loading state during fetch', () => {
    // Use unique slug to avoid module-level cache
    const { result } = renderHook(() => useSlashCommands('test-slug-loading'));

    expect(result.current.isLoading).toBe(true);
  });

  it('should fallback to empty array on API error', async () => {
    mockList.mockRejectedValue(new Error('Network error'));

    // Use unique slug to avoid module-level cache
    const { result } = renderHook(() => useSlashCommands('test-slug-error'));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.commands).toEqual([]);
    // Error is logged via debugLogger.error, not console.error
  });

  // TC12: starCommands is returned
  it('should return starCommands from API response', async () => {
    const { result } = renderHook(() => useSlashCommands('test-slug'));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.starCommands).toEqual(mockStarCommands);
  });

  // TC13: API error returns empty starCommands
  it('should return empty starCommands on API error', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockList.mockRejectedValue(new Error('Network error'));

    const { result } = renderHook(() => useSlashCommands('test-slug-star-error'));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.starCommands).toEqual({});
    consoleSpy.mockRestore();
  });

  // TC14: no projectSlug returns empty starCommands
  it('should return empty starCommands when projectSlug is undefined', () => {
    const { result } = renderHook(() => useSlashCommands(undefined));

    expect(result.current.starCommands).toEqual({});
  });

  it('should refetch when projectSlug changes', async () => {
    const { result, rerender } = renderHook(
      ({ slug }: { slug?: string }) => useSlashCommands(slug),
      { initialProps: { slug: 'slug-1' } }
    );

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(mockList).toHaveBeenCalledWith('slug-1');

    rerender({ slug: 'slug-2' });

    await waitFor(() => {
      expect(mockList).toHaveBeenCalledWith('slug-2');
    });
  });

  // Story 28.5: cache invalidation infrastructure
  describe('cache invalidation (Story 28.5)', () => {
    it('invalidateSlashCommandsCache(slug) clears the slug entry so a new mount re-fetches', async () => {
      const { invalidateSlashCommandsCache } = await import('../useSlashCommands');
      const { unmount } = renderHook(() => useSlashCommands('slug-invalidate-1'));
      await waitFor(() => expect(mockList).toHaveBeenCalledTimes(1));
      unmount();
      invalidateSlashCommandsCache('slug-invalidate-1');
      // Second mount with the same slug should hit the cache MISS path.
      renderHook(() => useSlashCommands('slug-invalidate-1'));
      await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
    });

    it('hammoc:slashCommandsChanged event with matching slug forces a re-fetch', async () => {
      const { SLASH_COMMANDS_CHANGED_EVENT } = await import('../useSlashCommands');
      const { result } = renderHook(() => useSlashCommands('slug-event-match'));
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      const before = mockList.mock.calls.length;
      window.dispatchEvent(
        new CustomEvent(SLASH_COMMANDS_CHANGED_EVENT, {
          detail: { projectSlug: 'slug-event-match' },
        }),
      );
      await waitFor(() => expect(mockList.mock.calls.length).toBeGreaterThan(before));
    });

    it('hammoc:slashCommandsChanged event for a different slug is ignored', async () => {
      const { SLASH_COMMANDS_CHANGED_EVENT } = await import('../useSlashCommands');
      const { result } = renderHook(() => useSlashCommands('slug-event-iso'));
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      const before = mockList.mock.calls.length;
      window.dispatchEvent(
        new CustomEvent(SLASH_COMMANDS_CHANGED_EVENT, {
          detail: { projectSlug: 'completely-different-slug' },
        }),
      );
      // Wait briefly — there should still only be the original load call.
      await new Promise((r) => setTimeout(r, 30));
      expect(mockList.mock.calls.length).toBe(before);
    });
  });

  // RU-11.2 v2 #28 — the favorites panel must tell "not answered yet" / "failed" from "none".
  describe('isLoaded / loadFailed (RU-11.2 v2 #28)', () => {
    it('is not loaded on the first render (before the fetch even starts) and loaded after the answer', async () => {
      let resolve!: (v: { commands: SlashCommand[]; starCommands: Record<string, StarCommand[]> }) => void;
      mockList.mockImplementation(() => new Promise((r) => { resolve = r; }));
      const renders: Array<{ isLoaded: boolean; loadFailed: boolean }> = [];
      const { result } = renderHook(() => {
        const r = useSlashCommands('loaded-flag-a');
        renders.push({ isLoaded: r.isLoaded, loadFailed: r.loadFailed });
        return r;
      });
      expect(renders[0]).toEqual({ isLoaded: false, loadFailed: false });
      expect(result.current.isLoaded).toBe(false);
      await act(async () => { resolve({ commands: mockCommands, starCommands: {} }); });
      expect(result.current.isLoaded).toBe(true);
      expect(result.current.loadFailed).toBe(false);
    });

    it('a failed read with nothing cached reports loadFailed, not an empty loaded list', async () => {
      mockList.mockRejectedValue(new Error('Network error'));
      const { result } = renderHook(() => useSlashCommands('loaded-flag-fail'));
      await waitFor(() => expect(result.current.loadFailed).toBe(true));
      expect(result.current.isLoaded).toBe(false);
      expect(result.current.commands).toEqual([]);
    });

    it('a cached project is loaded from the first render, and a switch reports the new project as not loaded', async () => {
      const { result, rerender } = renderHook(({ slug }: { slug: string }) => useSlashCommands(slug), {
        initialProps: { slug: 'loaded-flag-cached' },
      });
      await waitFor(() => expect(result.current.isLoaded).toBe(true));
      // A second mount of the cached project is loaded immediately.
      const again = renderHook(() => useSlashCommands('loaded-flag-cached'));
      expect(again.result.current.isLoaded).toBe(true);

      mockList.mockImplementation(() => new Promise(() => {}));
      rerender({ slug: 'loaded-flag-other' });
      expect(result.current.isLoaded).toBe(false);
    });
  });

  // RU-03.3 v2 #10 — the chat screen stays mounted across a project switch.
  describe('project switch (RU-03.3 v2 #10)', () => {
    const projectCommands = (slug: string): SlashCommand[] => [
      { command: `/${slug}-only`, name: `${slug}-only`, description: slug, category: 'command' },
    ];

    it('drops the previous project list the moment the project changes', async () => {
      mockList.mockImplementation(async (slug: string) => ({ commands: projectCommands(slug), starCommands: {} }));
      const { result, rerender } = renderHook(({ slug }: { slug: string }) => useSlashCommands(slug), {
        initialProps: { slug: 'switch-a' },
      });
      await waitFor(() => expect(result.current.commands).toEqual(projectCommands('switch-a')));

      let resolveB!: (value: { commands: SlashCommand[]; starCommands: Record<string, StarCommand[]> }) => void;
      mockList.mockImplementation(() => new Promise((resolve) => { resolveB = resolve; }));
      rerender({ slug: 'switch-b' });
      expect(result.current.commands).toEqual([]);

      resolveB({ commands: projectCommands('switch-b'), starCommands: {} });
      await waitFor(() => expect(result.current.commands).toEqual(projectCommands('switch-b')));
    });

    it('an app-resume refetch scheduled before a switch fetches the project shown when it fires', async () => {
      vi.useFakeTimers();
      try {
        mockList.mockImplementation(async (slug: string) => ({ commands: projectCommands(slug), starCommands: {} }));
        const { result, rerender } = renderHook(({ slug }: { slug: string }) => useSlashCommands(slug), {
          initialProps: { slug: 'resume-a' },
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });

        // Back from the background on A, then straight to B before the 1.5 s delay.
        act(() => { document.dispatchEvent(new Event('visibilitychange')); });
        rerender({ slug: 'resume-b' });
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });

        expect(mockList.mock.calls.map((c) => c[0])).toEqual(['resume-a', 'resume-b', 'resume-b']);
        expect(result.current.commands).toEqual(projectCommands('resume-b'));
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
