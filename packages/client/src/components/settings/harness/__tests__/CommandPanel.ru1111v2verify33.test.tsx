/**
 * RU-11.1.1 v2 verify33 신규-A (verdict #46) — CommandPanel: the header count and the empty
 * state speak only for a list that was read. While the first read is in flight or after it
 * failed, the header says no number and no "none" shows; a copy error left on the store does
 * not make the next read wipe a good list.
 */

import { describe, it, vi, beforeEach, afterEach, expect } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessCommandCard, HarnessCommandListResponse } from '@hammoc/shared';

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn() };
});

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: { count?: number }) =>
        (opts && typeof opts.count === 'number' ? `${key}:${opts.count}` : key),
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));

vi.mock('../../../../services/api/harnessCommandsApi', () => ({
  listCommands: vi.fn(),
  copyCommand: vi.fn(),
  copyCommandDirectory: vi.fn(),
  readCommand: vi.fn(),
  createCommand: vi.fn(),
  updateCommand: vi.fn(),
  deleteCommand: vi.fn(),
}));

vi.mock('../../../../hooks/useSlashCommands', () => ({
  invalidateSlashCommandsCache: vi.fn(),
  SLASH_COMMANDS_CHANGED_EVENT: 'hammoc:slashCommandsChanged',
}));

import { listCommands } from '../../../../services/api/harnessCommandsApi';
import { ApiError } from '../../../../services/api/client';
import { CommandPanel } from '../CommandPanel';
import { useHarnessCommandStore } from '../../../../stores/harnessCommandStore';

function cardOf(relativePath: string): HarnessCommandCard {
  return {
    scope: 'project',
    absoluteFile: `/p/.claude/commands/${relativePath}`,
    projectSlug: 'slug',
    relativePath,
    slashName: `/${relativePath.replace(/\.md$/, '')}`,
    frontmatter: {},
    tokens: {
      usesPositionalArgs: false,
      usesArgumentsAll: false,
      usesFileRefs: false,
      usesBashExec: false,
      usesPluginRoot: false,
    },
    mtime: 'm0',
    isBmadMirror: false,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const EMPTY_TITLE = 'harness.command.empty.title';
const countText = () => screen.getByTestId('cmd-palette-count').textContent;

async function renderPanel() {
  await act(async () => {
    render(<MemoryRouter><CommandPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
}

describe('CommandPanel — RU-11.1.1 v2 verify33', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessCommandStore.getState().reset();
  });
  afterEach(() => {
    useHarnessCommandStore.getState().reset();
  });

  it('new-A: no "0" count and no empty state while the first read is in flight', async () => {
    const pending = deferred<HarnessCommandListResponse>();
    vi.mocked(listCommands).mockReturnValue(pending.promise);
    await renderPanel();
    expect(useHarnessCommandStore.getState().isLoading).toBe(true);
    expect(countText()).toBe('');
    expect(screen.queryByText(EMPTY_TITLE)).toBeNull();

    await act(async () => {
      pending.resolve({ cards: [cardOf('a.md')], malformed: [], paletteVisibleCount: 7 });
    });
    await waitFor(() => expect(countText()).toBe('harness.command.banner.paletteCount:7'));
  });

  it('new-A: a failed first read shows the error band only — no "0" count, no empty state', async () => {
    vi.mocked(listCommands).mockRejectedValue(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await renderPanel();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('boom'));
    expect(countText()).toBe('');
    expect(screen.queryByText(EMPTY_TITLE)).toBeNull();
  });

  it('new-A: a failed warm read keeps the earlier list and its count beside the error', async () => {
    vi.mocked(listCommands).mockResolvedValueOnce({
      cards: [cardOf('a.md'), cardOf('b.md')], malformed: [], paletteVisibleCount: 2,
    });
    await renderPanel();
    await waitFor(() => expect(countText()).toBe('harness.command.banner.paletteCount:2'));

    vi.mocked(listCommands).mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await act(async () => { await useHarnessCommandStore.getState().load('slug'); });
    expect(screen.getByRole('alert').textContent).toContain('boom');
    expect(useHarnessCommandStore.getState().cards).toHaveLength(2);
    expect(countText()).toBe('harness.command.banner.paletteCount:2');
  });

  it('new-A: a copy failure left on the list does not make the next read wipe it', async () => {
    vi.mocked(listCommands).mockResolvedValueOnce({
      cards: [cardOf('a.md'), cardOf('b.md')], malformed: [], paletteVisibleCount: 2,
    });
    await renderPanel();
    await waitFor(() => expect(countText()).toBe('harness.command.banner.paletteCount:2'));

    act(() => { useHarnessCommandStore.getState().reportCopyFailure(new Error('copy failed')); });
    const pending = deferred<HarnessCommandListResponse>();
    vi.mocked(listCommands).mockReturnValueOnce(pending.promise);
    act(() => { void useHarnessCommandStore.getState().load('slug'); });
    const s = useHarnessCommandStore.getState();
    expect(s.cards).toHaveLength(2);
    expect(s.isLoading).toBe(false);
    expect(countText()).toBe('harness.command.banner.paletteCount:2');
    await act(async () => {
      pending.resolve({ cards: [cardOf('a.md'), cardOf('b.md')], malformed: [], paletteVisibleCount: 2 });
    });
  });

  it('new-A: a list read as empty still says "0" and shows the empty state', async () => {
    vi.mocked(listCommands).mockResolvedValue({ cards: [], malformed: [], paletteVisibleCount: 0 });
    await renderPanel();
    await waitFor(() => expect(countText()).toBe('harness.command.banner.paletteCount:0'));
    expect(screen.getByText(EMPTY_TITLE)).toBeTruthy();
  });
});
