/**
 * RU-11.1.1 v2 verify24 신규-A (verdict #41) — AgentPanel: an agent card's ⋮ copy list
 * closes on Escape and on a press outside it, like the app's other menus.
 */

import { describe, it, vi, beforeEach, afterEach, expect } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessAgentCard } from '@hammoc/shared';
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

vi.mock('../../../../services/api/harnessAgentsApi', () => ({
  listAgents: vi.fn(),
  copyAgent: vi.fn(),
  readAgent: vi.fn(),
  createAgent: vi.fn(),
  updateAgent: vi.fn(),
  deleteAgent: vi.fn(),
}));

import { listAgents, copyAgent } from '../../../../services/api/harnessAgentsApi';
import { ApiError } from '../../../../services/api/client';
import { AgentPanel } from '../AgentPanel';
import { useHarnessAgentStore } from '../../../../stores/harnessAgentStore';

function cardOf(name: string): HarnessAgentCard {
  return {
    scope: 'project',
    absoluteFile: `/p/.claude/agents/${name}.md`,
    projectSlug: 'slug',
    name,
    description: 'Reviews.',
    model: 'sonnet',
    color: 'blue',
    toolsState: 'omitted',
    tools: [],
    hasExampleBlock: false,
    mtime: 'm0',
  };
}

describe('AgentPanel — RU-11.1.1 v2 verify24', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessAgentStore.getState().reset();
  });
  afterEach(() => {
    useHarnessAgentStore.getState().reset();
  });

  it('new-A: the ⋮ copy list closes on Escape and on a press outside it', async () => {
    vi.mocked(listAgents).mockResolvedValue({ cards: [cardOf('alpha'), cardOf('beta')], malformed: [] });
    vi.mocked(copyAgent).mockRejectedValue(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await act(async () => {
      render(<MemoryRouter><AgentPanel projectSlug="slug" /></MemoryRouter>);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    await waitFor(() => expect(useHarnessAgentStore.getState().isLoading).toBe(false));
    expectCopyMenuDismissal(() => screen.getAllByRole('button', { name: 'harness.agent.copy.menuLabel' }));
  });
});
