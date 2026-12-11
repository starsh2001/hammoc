/**
 * RU-11.1.1 v2 verify33 신규-A (verdict #46) — AgentPanel: the empty state speaks only for a
 * list that was read. A failed first read shows the error band without "no sub-agents", and
 * a copy error left on the store does not make the next read wipe a good list.
 */

import { describe, it, vi, beforeEach, afterEach, expect } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessAgentCard, HarnessAgentListResponse } from '@hammoc/shared';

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

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const EMPTY_TITLE = 'harness.agent.empty.title';

async function renderPanel() {
  await act(async () => {
    render(<MemoryRouter><AgentPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
}

describe('AgentPanel — RU-11.1.1 v2 verify33', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessAgentStore.getState().reset();
  });
  afterEach(() => {
    useHarnessAgentStore.getState().reset();
  });

  it('new-A: a failed first read shows the error band only — no empty state', async () => {
    vi.mocked(listAgents).mockRejectedValue(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await renderPanel();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('boom'));
    expect(screen.queryByText(EMPTY_TITLE)).toBeNull();
  });

  it('new-A: a copy failure left on the list does not make the next read wipe it', async () => {
    vi.mocked(listAgents).mockResolvedValueOnce({ cards: [cardOf('alpha'), cardOf('beta')], malformed: [] });
    await renderPanel();
    await waitFor(() => expect(useHarnessAgentStore.getState().cards).toHaveLength(2));

    act(() => { useHarnessAgentStore.getState().reportCopyFailure(new Error('copy failed')); });
    const pending = deferred<HarnessAgentListResponse>();
    vi.mocked(listAgents).mockReturnValueOnce(pending.promise);
    act(() => { void useHarnessAgentStore.getState().load('slug'); });
    const s = useHarnessAgentStore.getState();
    expect(s.cards).toHaveLength(2);
    expect(s.isLoading).toBe(false);
    await act(async () => { pending.resolve({ cards: [cardOf('alpha'), cardOf('beta')], malformed: [] }); });
  });

  it('new-A: a failed warm read keeps the earlier list beside the error', async () => {
    vi.mocked(listAgents).mockResolvedValueOnce({ cards: [cardOf('alpha')], malformed: [] });
    await renderPanel();
    await waitFor(() => expect(useHarnessAgentStore.getState().cards).toHaveLength(1));
    vi.mocked(listAgents).mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await act(async () => { await useHarnessAgentStore.getState().load('slug'); });
    expect(screen.getByRole('alert').textContent).toContain('boom');
    expect(useHarnessAgentStore.getState().cards).toHaveLength(1);
    expect(screen.queryByText(EMPTY_TITLE)).toBeNull();
  });

  it('new-A: a list read as empty still shows the empty state', async () => {
    vi.mocked(listAgents).mockResolvedValue({ cards: [], malformed: [] });
    await renderPanel();
    await waitFor(() => expect(screen.getByText(EMPTY_TITLE)).toBeTruthy());
  });
});
