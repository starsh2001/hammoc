/**
 * RU-11.1.1 v2 verify21 regression tests — CommandPanel.
 *
 * new-B: a copy refused while a dialog asked for it (the conflict dialog's rename or
 * overwrite, the copy after the secret confirmation) shows only in that dialog — no
 * error band above the list, before or after the dialog is cancelled. A failed first try
 * from the card menu still shows in the band.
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

// Keys come back with their interpolation values, so a test sees which message was chosen.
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

import {
  listCommands,
  copyCommand,
  readCommand,
} from '../../../../services/api/harnessCommandsApi';
import { ApiError } from '../../../../services/api/client';
import { CommandPanel } from '../CommandPanel';
import { useHarnessCommandStore } from '../../../../stores/harnessCommandStore';

const mockedList = vi.mocked(listCommands);
const mockedCopy = vi.mocked(copyCommand);
const mockedRead = vi.mocked(readCommand);

function cardOf(relativePath: string, scope: 'project' | 'plugin' = 'project'): HarnessCommandCard {
  return {
    scope,
    absoluteFile: `/p/.claude/commands/${relativePath}`,
    ...(scope === 'project' ? { projectSlug: 'slug' } : { pluginKey: 'pk@m' }),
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

const target = { scope: 'user' as const, absoluteFile: '/u/foo.md', relativePath: 'foo.md', slashName: '/foo' };
const secretAsk = () => new ApiError(403, 'HARNESS_FORBIDDEN', 'forbidden', {
  cause: 'secret-not-acknowledged',
  secretLines: [3],
});

async function renderPanel(cards: HarnessCommandCard[] = [cardOf('foo.md')]) {
  mockedList.mockResolvedValue({ cards, malformed: [], paletteVisibleCount: cards.length });
  await act(async () => {
    render(<MemoryRouter><CommandPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessCommandStore.getState().isLoading).toBe(false));
}

async function startCopy(menuItem = 'harness.command.copy.toUser.label') {
  fireEvent.click(screen.getAllByRole('button', { name: 'harness.command.copy.menuLabel' })[0]);
  fireEvent.click(await screen.findByRole('button', { name: menuItem }));
}

const conflictDialog = () => screen.findByRole('dialog', { name: 'harness.command.copy.conflict.title' });

/** An error shown outside the dialogs — the band above the list. */
const inBand = (message: string) =>
  screen.queryAllByText(message).filter((el) => !el.closest('[role="dialog"], [data-testid="copy-secret-confirm"]'));

const NAME_TAKEN = 'A slash command with that path already exists.';

describe('CommandPanel — RU-11.1.1 v2 verify21', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessCommandStore.getState().reset();
  });
  afterEach(() => {
    useHarnessCommandStore.getState().reset();
  });

  it('new-B: a rename that conflicts again shows only in the dialog, and cancelling leaves no band', async () => {
    await renderPanel();
    mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: true });
    await startCopy();
    const dialog = await conflictDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'harness.command.copy.conflict.rename' }));
    fireEvent.change(within(dialog).getByTestId('cmd-rename-input'), { target: { value: 'taken.md' } });
    mockedCopy.mockRejectedValueOnce(new ApiError(409, 'HARNESS_COMMAND_NAME_CONFLICT', NAME_TAKEN));
    fireEvent.click(within(dialog).getByRole('button', { name: 'harness.command.copy.conflict.submit' }));
    expect(await within(await conflictDialog()).findByText(NAME_TAKEN)).toBeInTheDocument();
    expect(inBand(NAME_TAKEN)).toHaveLength(0);
    expect(useHarnessCommandStore.getState().error).toBeUndefined();

    fireEvent.click(within(await conflictDialog()).getByRole('button', { name: 'harness.command.copy.conflict.cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(inBand(NAME_TAKEN)).toHaveLength(0);
    expect(useHarnessCommandStore.getState().error).toBeUndefined();
  });

  it('new-B: an overwrite refused with a 500 shows only in the conflict dialog', async () => {
    await renderPanel();
    mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: true });
    await startCopy();
    const dialog = await conflictDialog();
    mockedCopy.mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'disk full'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'harness.command.copy.conflict.submit' }));
    expect(await within(await conflictDialog()).findByText('disk full')).toBeInTheDocument();
    expect(inBand('disk full')).toHaveLength(0);
    expect(useHarnessCommandStore.getState().error).toBeUndefined();
  });

  it('new-B: a copy refused after the secret confirmation shows only in that dialog', async () => {
    await renderPanel();
    mockedCopy.mockRejectedValueOnce(secretAsk());
    mockedRead.mockResolvedValueOnce({ raw: 'a\nb\n' } as never);
    await startCopy();
    const dialog = await screen.findByTestId('copy-secret-confirm');
    mockedCopy.mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'disk full'));
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'harness.command.copy.secret.submit' }));
    expect(await within(await screen.findByTestId('copy-secret-confirm')).findByText('disk full')).toBeInTheDocument();
    expect(inBand('disk full')).toHaveLength(0);
    expect(useHarnessCommandStore.getState().error).toBeUndefined();
  });

  it('new-B: a failed first try from the card menu still shows in the band', async () => {
    await renderPanel();
    mockedCopy.mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'disk full'));
    await startCopy();
    await waitFor(() => expect(inBand('disk full')).toHaveLength(1));
    expect(useHarnessCommandStore.getState().error).toMatchObject({ code: 'INTERNAL_ERROR', message: 'disk full' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('new-B: the secret question on the first try opens its dialog without a band (#23)', async () => {
    await renderPanel();
    mockedCopy.mockRejectedValueOnce(secretAsk());
    mockedRead.mockResolvedValueOnce({ raw: 'a\nb\n' } as never);
    await startCopy();
    await screen.findByTestId('copy-secret-confirm');
    expect(useHarnessCommandStore.getState().error).toBeUndefined();
  });
});
