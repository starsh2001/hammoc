/**
 * useSnippets — a reply still in flight for the project just left must not
 * become the current project's list (RU-03.3 v2 #11).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { SnippetItem } from '@hammoc/shared';

const h = vi.hoisted(() => {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  return {
    listeners,
    socket: {
      on: vi.fn((event: string, fn: (data: unknown) => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(fn);
      }),
      off: vi.fn((event: string, fn: (data: unknown) => void) => { listeners.get(event)?.delete(fn); }),
      emit: vi.fn(),
    },
  };
});

vi.mock('../../services/socket', () => ({ getSocket: () => h.socket }));

import { useSnippets } from '../useSnippets';

const reply = (workingDirectory: string, snippets: SnippetItem[]) =>
  act(() => { h.listeners.get('snippets:list')?.forEach((fn) => fn({ snippets, workingDirectory })); });

describe('useSnippets', () => {
  beforeEach(() => {
    h.listeners.clear();
    vi.clearAllMocks();
  });

  it('ignores a late reply for the previous project', () => {
    const { result, rerender } = renderHook(({ dir }: { dir: string }) => useSnippets(dir), {
      initialProps: { dir: '/projects/a' },
    });
    rerender({ dir: '/projects/b' });

    // B answers first, then A's slower reply arrives on the same event.
    reply('/projects/b', [{ name: 'b-only', source: 'project' }]);
    reply('/projects/a', [{ name: 'a-only', source: 'project' }]);

    expect(result.current.snippets.map((s) => s.name)).toEqual(['b-only']);
  });

  it('drops the previous project list when the project changes', () => {
    const { result, rerender } = renderHook(({ dir }: { dir: string }) => useSnippets(dir), {
      initialProps: { dir: '/projects/a' },
    });
    reply('/projects/a', [{ name: 'a-only', source: 'project' }]);
    expect(result.current.snippets).toHaveLength(1);

    rerender({ dir: '/projects/b' });
    expect(result.current.snippets).toEqual([]);
  });
});
