/**
 * RU-11.1.1 v2 verify16 regression test — AgentPanel: the card's ⋮ button tells assistive
 * technology whether its copy list is open, and the list is a plain list of buttons, not a
 * menu without menu items (new-A).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessAgentCard } from '@hammoc/shared';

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

vi.mock('../../../../services/api/harnessAgentsApi', () => ({
  listAgents: vi.fn(),
  copyAgent: vi.fn(),
  readAgent: vi.fn(),
  createAgent: vi.fn(),
  updateAgent: vi.fn(),
  deleteAgent: vi.fn(),
}));

import { listAgents } from '../../../../services/api/harnessAgentsApi';
import { AgentPanel } from '../AgentPanel';
import { useHarnessAgentStore } from '../../../../stores/harnessAgentStore';

const card: HarnessAgentCard = {
  scope: 'project',
  absoluteFile: '/p/.claude/agents/rev.md',
  projectSlug: 'slug',
  name: 'rev',
  description: 'Reviews.',
  model: 'sonnet',
  color: 'blue',
  toolsState: 'omitted',
  tools: [],
  hasExampleBlock: true,
  mtime: 'm0',
};

describe('AgentPanel — RU-11.1.1 v2 verify16', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessAgentStore.getState().reset();
  });
  afterEach(() => {
    useHarnessAgentStore.getState().reset();
  });

  it('new-A: the ⋮ button reports its list open and closed; the list is not a menu', async () => {
    vi.mocked(listAgents).mockResolvedValue({ cards: [card], malformed: [] });
    await act(async () => {
      render(<MemoryRouter><AgentPanel projectSlug="slug" /></MemoryRouter>);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    await waitFor(() => expect(useHarnessAgentStore.getState().isLoading).toBe(false));
    const kebab = screen.getByRole('button', { name: 'harness.agent.copy.menuLabel' });
    expect(kebab).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(kebab);
    expect(kebab).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('agent-copy-action-toUser')).toBeInTheDocument();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    fireEvent.click(kebab);
    expect(kebab).toHaveAttribute('aria-expanded', 'false');
  });
});
