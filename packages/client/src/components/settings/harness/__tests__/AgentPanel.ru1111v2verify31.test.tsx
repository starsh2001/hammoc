/**
 * RU-11.1.1 v2 verify31 신규-A (verdict #45) — AgentPanel: two agents of the same plugin with
 * the same name from different files (default `agents/` + manifest `agents` path) are two cards
 * with keys of their own. Re-rendering the list with a card added before them keeps the card
 * count equal to the server's, and each card's ⋮ opens only its own copy list.
 */

import { describe, it, vi, beforeEach, afterEach, expect } from 'vitest';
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

import { listAgents, copyAgent } from '../../../../services/api/harnessAgentsApi';
import { AgentPanel } from '../AgentPanel';
import { useHarnessAgentStore } from '../../../../stores/harnessAgentStore';

function base(name: string): Omit<HarnessAgentCard, 'scope' | 'absoluteFile'> {
  return {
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

function projectCard(name: string): HarnessAgentCard {
  return { ...base(name), scope: 'project', projectSlug: 'slug', absoluteFile: `/p/.claude/agents/${name}.md` };
}

function pluginCard(file: string): HarnessAgentCard {
  return {
    ...base('reviewer'),
    scope: 'plugin',
    pluginKey: 'review-kit@r5',
    absoluteFile: `/cache/review-kit/${file}`,
  };
}

const pluginA = pluginCard('agents/reviewer.md');
const pluginB = pluginCard('extra/reviewer.md');

const allCards = () => document.querySelectorAll('[data-testid^="agent-card-"]');
const pluginCards = () => document.querySelectorAll('[data-testid="agent-card-plugin-reviewer"]');

describe('AgentPanel — RU-11.1.1 v2 verify31', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessAgentStore.getState().reset();
  });
  afterEach(() => {
    useHarnessAgentStore.getState().reset();
  });

  async function renderWith(cards: HarnessAgentCard[]) {
    vi.mocked(listAgents).mockResolvedValue({ cards, malformed: [] });
    vi.mocked(copyAgent).mockResolvedValue({
      success: true,
      target: { scope: 'project', projectSlug: 'slug', name: 'reviewer', absoluteFile: '/p/.claude/agents/reviewer.md' },
      skipped: false,
    });
    await act(async () => {
      render(<MemoryRouter><AgentPanel projectSlug="slug" /></MemoryRouter>);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    await waitFor(() => expect(useHarnessAgentStore.getState().isLoading).toBe(false));
    expect(allCards()).toHaveLength(cards.length);
    expect(pluginCards()).toHaveLength(2);
  }

  it('new-A: same-name plugin agents from two files stay two cards when the list is read again', async () => {
    await renderWith([projectCard('alpha'), projectCard('beta'), pluginA, pluginB]);

    // A new project agent sorts before every plugin card — the list is read again.
    const next = [projectCard('aaa-new'), projectCard('alpha'), projectCard('beta'), pluginA, pluginB];
    vi.mocked(listAgents).mockResolvedValue({ cards: next, malformed: [] });
    await act(async () => {
      await useHarnessAgentStore.getState().load('slug');
    });
    expect(allCards()).toHaveLength(next.length);
    expect(pluginCards()).toHaveLength(2);
  });

  it("new-A: each same-name plugin card's ⋮ opens only its own list, and its item runs", async () => {
    await renderWith([projectCard('alpha'), pluginA, pluginB]);
    const kebab = pluginCards()[0].querySelector<HTMLElement>('button[aria-expanded]')!;
    fireEvent.click(kebab);
    expect(screen.getAllByTestId('agent-copy-action-overrideToProject')).toHaveLength(1);
    expect(pluginCards()[1].querySelector('ul')).toBeNull();
    const item = pluginCards()[0].querySelector<HTMLElement>('[data-testid="agent-copy-action-overrideToProject"]')!;
    fireEvent.mouseDown(item);
    fireEvent.click(item);
    await waitFor(() => expect(copyAgent).toHaveBeenCalledTimes(1));
  });
});
