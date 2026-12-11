/**
 * RU-11.1.1 v2 verify21 regression tests — AgentPanel.
 *
 * new-B: a copy refused while a dialog asked for it (the conflict dialog's rename or
 * overwrite, the copy after the secret confirmation) shows only in that dialog — no
 * error band above the list, before or after the dialog is cancelled. A failed first try
 * from the card menu still shows in the band.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HarnessAgentCard } from '@hammoc/shared';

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

vi.mock('../../../../services/api/harnessAgentsApi', () => ({
  listAgents: vi.fn(),
  copyAgent: vi.fn(),
  readAgent: vi.fn(),
  createAgent: vi.fn(),
  updateAgent: vi.fn(),
  deleteAgent: vi.fn(),
}));

import { listAgents, copyAgent, readAgent } from '../../../../services/api/harnessAgentsApi';
import { ApiError } from '../../../../services/api/client';
import { AgentPanel } from '../AgentPanel';
import { useHarnessAgentStore } from '../../../../stores/harnessAgentStore';

const mockedList = vi.mocked(listAgents);
const mockedCopy = vi.mocked(copyAgent);
const mockedRead = vi.mocked(readAgent);

function cardOf(scope: 'project' | 'plugin' = 'project'): HarnessAgentCard {
  return {
    scope,
    absoluteFile: '/p/.claude/agents/rev.md',
    ...(scope === 'project' ? { projectSlug: 'slug' } : { pluginKey: 'pk@m' }),
    name: 'rev',
    description: 'Reviews.',
    model: 'sonnet',
    color: 'blue',
    toolsState: 'omitted',
    tools: [],
    hasExampleBlock: true,
    mtime: 'm0',
  };
}

const target = { scope: 'user' as const, absoluteFile: '/u/rev.md', name: 'rev' };
const secretAsk = () => new ApiError(403, 'HARNESS_FORBIDDEN', 'forbidden', {
  cause: 'secret-not-acknowledged',
  secretLines: [2],
});

async function renderPanel(cards: HarnessAgentCard[] = [cardOf()]) {
  mockedList.mockResolvedValue({ cards, malformed: [] });
  await act(async () => {
    render(<MemoryRouter><AgentPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessAgentStore.getState().isLoading).toBe(false));
}

async function startCopy(action = 'toUser') {
  fireEvent.click(screen.getByRole('button', { name: 'harness.agent.copy.menuLabel' }));
  fireEvent.click(await screen.findByTestId(`agent-copy-action-${action}`));
}

const conflictDialog = () => screen.findByRole('dialog', { name: 'harness.agent.copy.conflict.title' });

/** An error shown outside the dialogs — the band above the list. */
const inBand = (message: string) =>
  screen.queryAllByText(message).filter((el) => !el.closest('[role="dialog"], [data-testid="copy-secret-confirm"]'));

const NAME_TAKEN = 'A sub-agent with that name already exists.';

describe('AgentPanel — RU-11.1.1 v2 verify21', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessAgentStore.getState().reset();
  });
  afterEach(() => {
    useHarnessAgentStore.getState().reset();
  });

  it('new-B: a rename that conflicts again shows only in the dialog, and cancelling leaves no band', async () => {
    await renderPanel();
    mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: true });
    await startCopy();
    const dialog = await conflictDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'harness.agent.copy.conflict.rename' }));
    fireEvent.change(within(dialog).getByTestId('agent-rename-input'), { target: { value: 'taken' } });
    mockedCopy.mockRejectedValueOnce(new ApiError(409, 'HARNESS_AGENT_NAME_CONFLICT', NAME_TAKEN));
    fireEvent.click(within(dialog).getByRole('button', { name: 'harness.agent.copy.conflict.submit' }));
    expect(await within(await conflictDialog()).findByText(NAME_TAKEN)).toBeInTheDocument();
    expect(inBand(NAME_TAKEN)).toHaveLength(0);
    expect(useHarnessAgentStore.getState().error).toBeUndefined();

    fireEvent.click(within(await conflictDialog()).getByRole('button', { name: 'harness.agent.copy.conflict.cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(inBand(NAME_TAKEN)).toHaveLength(0);
    expect(useHarnessAgentStore.getState().error).toBeUndefined();
  });

  it('new-B: an overwrite refused with a 500 shows only in the conflict dialog', async () => {
    await renderPanel();
    mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: true });
    await startCopy();
    const dialog = await conflictDialog();
    mockedCopy.mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'disk full'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'harness.agent.copy.conflict.submit' }));
    expect(await within(await conflictDialog()).findByText('disk full')).toBeInTheDocument();
    expect(inBand('disk full')).toHaveLength(0);
    expect(useHarnessAgentStore.getState().error).toBeUndefined();
  });

  it('new-B: a copy refused after the secret confirmation shows only in that dialog', async () => {
    await renderPanel();
    mockedCopy.mockRejectedValueOnce(secretAsk());
    mockedRead.mockResolvedValueOnce({ raw: 'a\nb\n' } as never);
    await startCopy();
    const dialog = await screen.findByTestId('copy-secret-confirm');
    mockedCopy.mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'disk full'));
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'harness.agent.copy.secret.submit' }));
    expect(await within(await screen.findByTestId('copy-secret-confirm')).findByText('disk full')).toBeInTheDocument();
    expect(inBand('disk full')).toHaveLength(0);
    expect(useHarnessAgentStore.getState().error).toBeUndefined();
  });

  it('new-B: a failed first try from the card menu still shows in the band', async () => {
    await renderPanel();
    mockedCopy.mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'disk full'));
    await startCopy();
    await waitFor(() => expect(inBand('disk full')).toHaveLength(1));
    expect(useHarnessAgentStore.getState().error).toMatchObject({ code: 'INTERNAL_ERROR', message: 'disk full' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('new-B: the secret question on the first try opens its dialog without a band (#23)', async () => {
    await renderPanel();
    mockedCopy.mockRejectedValueOnce(secretAsk());
    mockedRead.mockResolvedValueOnce({ raw: 'a\nb\n' } as never);
    await startCopy();
    await screen.findByTestId('copy-secret-confirm');
    expect(useHarnessAgentStore.getState().error).toBeUndefined();
  });
});
