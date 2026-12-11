/**
 * RU-11.1.1 v2 verify14 regression tests — CommandPanel: the new-command dialog's preview
 * is the slash name of the very path "Create" sends — surrounding spaces and an upper-case
 * `.MD` no longer make the two disagree (#30). The copy dialog's rename shares the
 * extension rule, so `bar.MD` is sent as `bar.md`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessCommandCard } from '@hammoc/shared';

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn() };
});

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

// Keys come back with their interpolation values, so a test sees which value was passed.
vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        const { defaultValue: _d, ...vars } = opts ?? {};
        return Object.keys(vars).length > 0 ? `${key}|${JSON.stringify(vars)}` : key;
      },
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

import { listCommands, copyCommand, createCommand } from '../../../../services/api/harnessCommandsApi';
import { CommandPanel } from '../CommandPanel';
import { useHarnessCommandStore } from '../../../../stores/harnessCommandStore';

const mockedList = vi.mocked(listCommands);
const mockedCopy = vi.mocked(copyCommand);
const mockedCreate = vi.mocked(createCommand);

const card: HarnessCommandCard = {
  scope: 'project',
  absoluteFile: '/p/.claude/commands/foo.md',
  projectSlug: 'slug',
  relativePath: 'foo.md',
  slashName: '/foo',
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

async function renderPanel() {
  mockedList.mockResolvedValue({ cards: [card], malformed: [], paletteVisibleCount: 1 });
  await act(async () => {
    render(<MemoryRouter><CommandPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessCommandStore.getState().isLoading).toBe(false));
}

/** The slash name the preview line was given. */
function previewedName(): string {
  const text = screen.getByTestId('cmd-create-preview').textContent ?? '';
  const prefix = 'harness.command.create.preview|';
  expect(text.startsWith(prefix), text).toBe(true);
  return (JSON.parse(text.slice(prefix.length)) as { slashName: string }).slashName;
}

/** The server's slash name for a relative path (harnessCommandService `deriveSlashName`). */
const serverSlashName = (relativePath: string) => `/${relativePath.replace(/\.md$/i, '').replace(/\//g, ':')}`;

describe('CommandPanel — RU-11.1.1 v2 verify14', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessCommandStore.getState().reset();
  });
  afterEach(() => {
    useHarnessCommandStore.getState().reset();
  });

  it.each([
    ['', 'abc ', '/abc', 'abc.md'],
    ['', ' abc', '/abc', 'abc.md'],
    [' tools', 'abc', '/tools:abc', 'tools/abc.md'],
    ['tools/sub ', ' abc ', '/tools:sub:abc', 'tools/sub/abc.md'],
    ['', 'abc.MD', '/abc', 'abc.md'],
    ['', 'abc.md', '/abc', 'abc.md'],
  ])('#30 directory %j + file %j → preview %j, and "Create" sends %j', async (dir, file, preview, relativePath) => {
    await renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'harness.command.create.title' }));
    fireEvent.change(screen.getByTestId('cmd-create-directory'), { target: { value: dir } });
    fireEvent.change(screen.getByTestId('cmd-create-filename'), { target: { value: file } });
    expect(previewedName()).toBe(preview);
    mockedCreate.mockResolvedValueOnce({} as never);
    fireEvent.click(screen.getByTestId('cmd-create-submit'));
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
    expect(mockedCreate.mock.calls[0][0]).toMatchObject({ relativePath });
    // What was previewed is what the server will call it.
    expect(serverSlashName(mockedCreate.mock.calls[0][0].relativePath)).toBe(preview);
  });

  it('#30 a rename typed with an upper-case .MD is sent with a single .md', async () => {
    await renderPanel();
    mockedCopy.mockResolvedValueOnce({
      success: true,
      target: { scope: 'user', absoluteFile: '/u/foo.md', relativePath: 'foo.md', slashName: '/foo' },
      skipped: true,
    });
    fireEvent.click(screen.getByRole('button', { name: 'harness.command.copy.menuLabel' }));
    fireEvent.click(await screen.findByRole('button', { name: 'harness.command.copy.toUser.label' }));
    const dialog = await screen.findByRole('dialog', { name: 'harness.command.copy.conflict.title' });
    fireEvent.click(within(dialog).getByRole('radio', { name: 'harness.command.copy.conflict.rename' }));
    fireEvent.change(within(dialog).getByTestId('cmd-rename-input'), { target: { value: 'bar.MD' } });
    mockedCopy.mockResolvedValueOnce({
      success: true,
      target: { scope: 'user', absoluteFile: '/u/bar.md', relativePath: 'bar.md', slashName: '/bar' },
      skipped: false,
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'harness.command.copy.conflict.submit' }));
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(2));
    expect(mockedCopy.mock.calls[1][0]).toMatchObject({ onConflict: 'rename', targetRelativePath: 'bar.md' });
  });
});
