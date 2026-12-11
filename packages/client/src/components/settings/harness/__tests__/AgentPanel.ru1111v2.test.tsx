/**
 * RU-11.1.1 v2 regression tests — AgentPanel: a single copy never overwrites a
 * same-name file unasked (#5), and the panel re-joins the harness rooms and re-reads its
 * list after a reconnect (#14).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessAgentCard } from '@hammoc/shared';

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

const mockedList = vi.mocked(listAgents);
const mockedCopy = vi.mocked(copyAgent);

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

async function renderPanel() {
  mockedList.mockResolvedValue({ cards: [card], malformed: [] });
  await act(async () => {
    render(<MemoryRouter><AgentPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessAgentStore.getState().isLoading).toBe(false));
}

describe('AgentPanel — RU-11.1.1 v2', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    socketHandlers.clear();
    useHarnessAgentStore.getState().reset();
  });
  afterEach(() => {
    useHarnessAgentStore.getState().reset();
  });

  it('#5: a copy without secrets asks before overwriting a same-name file', async () => {
    await renderPanel();
    mockedCopy.mockResolvedValueOnce({
      success: true,
      target: { scope: 'user', absoluteFile: '/u/rev.md', name: 'rev' },
      skipped: true,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Copy actions' }));
    fireEvent.click(await screen.findByTestId('agent-copy-action-toUser'));
    await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(1));
    expect(mockedCopy.mock.calls[0][0]).toMatchObject({ onConflict: 'skip' });
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('#14: a reconnect joins the harness rooms again and re-reads the list', async () => {
    await renderPanel();
    const lists = mockedList.mock.calls.length;
    socketEmit.mockClear();
    await act(async () => { socketHandlers.get('connect')?.(undefined); });
    expect(socketEmit).toHaveBeenCalledWith('harness:subscribe', { scope: 'project', projectSlug: 'slug' });
    await waitFor(() => expect(mockedList.mock.calls.length).toBeGreaterThan(lists));
  });
});
