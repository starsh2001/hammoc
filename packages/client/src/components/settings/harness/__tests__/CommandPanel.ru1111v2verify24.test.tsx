/**
 * RU-11.1.1 v2 verify24 신규-A (verdict #41) — CommandPanel: a command card's ⋮ copy list
 * closes on Escape and on a press outside it, like the app's other menus.
 */

import { describe, it, vi, beforeEach, afterEach, expect } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessCommandCard } from '@hammoc/shared';
import { expectCopyMenuDismissal } from './copyMenuDismissal';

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
      t: (key: string) => key,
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

describe('CommandPanel — RU-11.1.1 v2 verify24', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessCommandStore.getState().reset();
  });
  afterEach(() => {
    useHarnessCommandStore.getState().reset();
  });

  it('new-A: the ⋮ copy list closes on Escape and on a press outside it', async () => {
    const cards = [cardOf('bar.md'), cardOf('foo.md')];
    vi.mocked(listCommands).mockResolvedValue({ cards, malformed: [], paletteVisibleCount: cards.length });
    vi.mocked(copyCommand).mockRejectedValue(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await act(async () => {
      render(<MemoryRouter><CommandPanel projectSlug="slug" /></MemoryRouter>);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    await waitFor(() => expect(useHarnessCommandStore.getState().isLoading).toBe(false));
    expectCopyMenuDismissal(() => screen.getAllByRole('button', { name: 'harness.command.copy.menuLabel' }));
  });
});
