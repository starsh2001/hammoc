/**
 * RU-10.1.1 v2 verify20 신규-A regression tests — CommandPanel: the copy conflict dialog
 * names the command the target scope already holds. A plugin command's card name carries
 * its plugin (`/tools:create-board-issue`); the copy in a project or user scope does not
 * (`/create-board-issue`), so the dialog takes the name from the server's target.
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

import { listCommands, copyCommand } from '../../../../services/api/harnessCommandsApi';
import { ApiError } from '../../../../services/api/client';
import { CommandPanel } from '../CommandPanel';
import { useHarnessCommandStore } from '../../../../stores/harnessCommandStore';

const mockedList = vi.mocked(listCommands);
const mockedCopy = vi.mocked(copyCommand);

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

async function renderPanel(cards: HarnessCommandCard[]) {
  mockedList.mockResolvedValue({ cards, malformed: [], paletteVisibleCount: cards.length });
  await act(async () => {
    render(<MemoryRouter><CommandPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessCommandStore.getState().isLoading).toBe(false));
}

function pluginCard(): HarnessCommandCard {
  return {
    ...cardOf('create-board-issue.md', 'plugin'),
    pluginKey: 'tools@r5',
    absoluteFile: '/plugins/tools/commands/create-board-issue.md',
    slashName: '/tools:create-board-issue',
  };
}

const projectTarget = {
  scope: 'project' as const,
  absoluteFile: '/p/.claude/commands/create-board-issue.md',
  projectSlug: 'slug',
  relativePath: 'create-board-issue.md',
  slashName: '/create-board-issue',
};

const conflictDialog = () => screen.findByRole('dialog', { name: 'harness.command.copy.conflict.title' });

describe('CommandPanel — RU-10.1.1 v2 verify20 신규-A', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessCommandStore.getState().reset();
  });
  afterEach(() => {
    useHarnessCommandStore.getState().reset();
  });

  it('copying a plugin command onto a project command names the project one', async () => {
    await renderPanel([pluginCard()]);
    mockedCopy.mockResolvedValueOnce({ success: true, target: projectTarget, skipped: true });
    fireEvent.click(screen.getAllByRole('button', { name: 'harness.command.copy.menuLabel' })[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'harness.command.copy.overrideToProject.label' }));
    const dialog = await conflictDialog();
    expect(dialog).toHaveTextContent('"slashName":"/create-board-issue"');
    expect(dialog).not.toHaveTextContent('/tools:create-board-issue');
  });

  it('a refused rename keeps naming the target the first try found', async () => {
    await renderPanel([pluginCard()]);
    mockedCopy.mockResolvedValueOnce({ success: true, target: projectTarget, skipped: true });
    fireEvent.click(screen.getAllByRole('button', { name: 'harness.command.copy.menuLabel' })[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'harness.command.copy.overrideToProject.label' }));
    const dialog = await conflictDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'harness.command.copy.conflict.rename' }));
    fireEvent.change(within(dialog).getByTestId('cmd-rename-input'), { target: { value: 'taken' } });
    mockedCopy.mockRejectedValueOnce(
      new ApiError(409, 'HARNESS_COMMAND_NAME_CONFLICT', 'rename target already exists: taken.md'),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'harness.command.copy.conflict.submit' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('rename target already exists: taken.md');
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(2));
    const again = await conflictDialog();
    expect(again).toHaveTextContent('"slashName":"/create-board-issue"');
  });
});
