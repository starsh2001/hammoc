/**
 * RU-11.1.1 v2 regression tests — CommandPanel: a single copy never overwrites a
 * same-name file unasked (#5), a directory copy learns the conflicting files from the
 * server and lists them for a decision, showing other failures (#11), secrets are
 * acknowledged only after the server reported them (#12), and the panel re-joins the
 * harness rooms and re-reads its list after a reconnect (#14).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessCommandCard } from '@hammoc/shared';

const { socketEmit, socketHandlers } = vi.hoisted(() => ({
  socketEmit: vi.fn(),
  socketHandlers: new Map<string, (payload: unknown) => void>(),
}));

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn() };
});

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({
    connected: true,
    emit: socketEmit,
    on: (event: string, handler: (payload: unknown) => void) => socketHandlers.set(event, handler),
    off: vi.fn(),
  }),
}));

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) =>
        opts && typeof opts === 'object' && opts.defaultValue ? String(opts.defaultValue) : key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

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

import { listCommands, copyCommand, copyCommandDirectory } from '../../../../services/api/harnessCommandsApi';
import { ApiError } from '../../../../services/api/client';
import { CommandPanel } from '../CommandPanel';
import { useHarnessCommandStore } from '../../../../stores/harnessCommandStore';

const mockedList = vi.mocked(listCommands);
const mockedCopy = vi.mocked(copyCommand);
const mockedDirCopy = vi.mocked(copyCommandDirectory);

function cardOf(relativePath: string): HarnessCommandCard {
  return {
    scope: 'project',
    absoluteFile: `/p/.claude/commands/${relativePath}`,
    projectSlug: 'slug',
    relativePath,
    slashName: `/${relativePath.replace(/\.md$/, '').replace(/\//g, ':')}`,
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

async function renderPanel(cards: HarnessCommandCard[]) {
  mockedList.mockResolvedValue({ cards, malformed: [], paletteVisibleCount: cards.length });
  await act(async () => {
    render(<MemoryRouter><CommandPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessCommandStore.getState().isLoading).toBe(false));
}

async function openDirectoryCopy() {
  await renderPanel([cardOf('sub/a.md'), cardOf('sub/b.md')]);
  fireEvent.click(screen.getByRole('button', { name: 'Copy entire directory' }));
  return screen.getByRole('dialog', { name: 'Copy entire directory' });
}

describe('CommandPanel — RU-11.1.1 v2', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    socketHandlers.clear();
    useHarnessCommandStore.getState().reset();
  });
  afterEach(() => {
    useHarnessCommandStore.getState().reset();
  });

  it('#5: a copy without secrets asks before overwriting a same-name file', async () => {
    await renderPanel([cardOf('foo.md')]);
    mockedCopy.mockResolvedValueOnce({
      success: true,
      target: { scope: 'user', absoluteFile: '/u/foo.md', relativePath: 'foo.md', slashName: '/foo' },
      skipped: true,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Copy actions' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Copy to global →' }));
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(1));
    expect(mockedCopy.mock.calls[0][0]).toMatchObject({ onConflict: 'skip' });
    expect(await screen.findByRole('dialog', { name: 'Command already exists at target' })).toBeInTheDocument();
  });

  it('#11: the conflicting files the server reports are listed for a per-file decision', async () => {
    await openDirectoryCopy();
    mockedDirCopy.mockRejectedValueOnce(
      new ApiError(409, 'HARNESS_COMMAND_NAME_CONFLICT', 'per-file decisions required', { conflicts: ['sub/a.md'] }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(mockedDirCopy).toHaveBeenCalledTimes(1));
    // Nothing is overwritten unasked: the first try decides per file with no decisions.
    expect(mockedDirCopy.mock.calls[0][0]).toMatchObject({ onConflict: 'per-file' });
    expect(await screen.findByTestId('decision-sub/a.md')).toBeInTheDocument();
    mockedDirCopy.mockResolvedValueOnce({ success: true, copied: [], skipped: ['sub/a.md'] });
    fireEvent.change(screen.getByTestId('decision-sub/a.md'), { target: { value: 'skip' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(mockedDirCopy).toHaveBeenCalledTimes(2));
    expect(mockedDirCopy.mock.calls[1][0]).toMatchObject({
      onConflict: 'per-file',
      perFileChoices: { 'sub/a.md': 'skip' },
    });
  });

  it('#11: a failure other than a name conflict is shown in the dialog', async () => {
    await openDirectoryCopy();
    mockedDirCopy.mockRejectedValueOnce(new ApiError(403, 'HARNESS_PATH_DENIED', 'target path escapes commands root'));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('target path escapes commands root')).toBeInTheDocument();
  });

  it('#12: secrets are acknowledged only after the server reported them', async () => {
    await openDirectoryCopy();
    mockedDirCopy.mockRejectedValueOnce(
      new ApiError(403, 'HARNESS_FORBIDDEN', 'ack', { cause: 'secret-not-acknowledged' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(mockedDirCopy).toHaveBeenCalledTimes(1));
    expect(mockedDirCopy.mock.calls[0][0]).toMatchObject({ acknowledgedSecret: false });
    expect(await screen.findByTestId('cmd-dir-secret-notice')).toBeInTheDocument();
    mockedDirCopy.mockResolvedValueOnce({ success: true, copied: [], skipped: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(mockedDirCopy).toHaveBeenCalledTimes(2));
    expect(mockedDirCopy.mock.calls[1][0]).toMatchObject({ acknowledgedSecret: true });
  });

  it('#14: a reconnect joins the harness rooms again and re-reads the list', async () => {
    await renderPanel([cardOf('foo.md')]);
    const lists = mockedList.mock.calls.length;
    socketEmit.mockClear();
    await act(async () => { socketHandlers.get('connect')?.(undefined); });
    expect(socketEmit).toHaveBeenCalledWith('harness:subscribe', { scope: 'user' });
    expect(socketEmit).toHaveBeenCalledWith('harness:subscribe', { scope: 'project', projectSlug: 'slug' });
    await waitFor(() => expect(mockedList.mock.calls.length).toBeGreaterThan(lists));
  });
});
