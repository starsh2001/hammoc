/**
 * RU-11.1.1 v2 verify16 regression test — CommandPanel: the card's ⋮ button tells assistive
 * technology whether its copy list is open, and the list is a plain list of buttons, not a
 * menu without menu items (new-A).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessCommandCard } from '@hammoc/shared';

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

import { listCommands } from '../../../../services/api/harnessCommandsApi';
import { CommandPanel } from '../CommandPanel';
import { useHarnessCommandStore } from '../../../../stores/harnessCommandStore';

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

describe('CommandPanel — RU-11.1.1 v2 verify16', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessCommandStore.getState().reset();
  });
  afterEach(() => {
    useHarnessCommandStore.getState().reset();
  });

  it('new-A: the ⋮ button reports its list open and closed; the list is not a menu', async () => {
    vi.mocked(listCommands).mockResolvedValue({ cards: [card], malformed: [], paletteVisibleCount: 1 });
    await act(async () => {
      render(<MemoryRouter><CommandPanel projectSlug="slug" /></MemoryRouter>);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    await waitFor(() => expect(useHarnessCommandStore.getState().isLoading).toBe(false));
    const kebab = screen.getByRole('button', { name: 'harness.command.copy.menuLabel' });
    expect(kebab).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(kebab);
    expect(kebab).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('harness.command.copy.toUser.label')).toBeInTheDocument();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    fireEvent.click(kebab);
    expect(kebab).toHaveAttribute('aria-expanded', 'false');
  });
});
