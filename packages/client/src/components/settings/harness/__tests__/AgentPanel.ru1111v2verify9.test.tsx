/**
 * RU-11.1.1 v2 verify9 regression tests — AgentPanel: copy results are announced with
 * the plugin-root warning (#21), secrets are confirmed in their own dialog before the
 * conflict dialog, which opens only on a real conflict (#23), agent names are checked as
 * they are typed with the button disabled (#24), and the conflict dialog names the scope
 * (#27).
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

import { toast } from 'sonner';
import { listAgents, copyAgent, readAgent, createAgent } from '../../../../services/api/harnessAgentsApi';
import { ApiError } from '../../../../services/api/client';
import { AgentPanel } from '../AgentPanel';
import { useHarnessAgentStore } from '../../../../stores/harnessAgentStore';

const mockedList = vi.mocked(listAgents);
const mockedCopy = vi.mocked(copyAgent);
const mockedRead = vi.mocked(readAgent);
const mockedCreate = vi.mocked(createAgent);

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

describe('AgentPanel — RU-11.1.1 v2 verify9', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessAgentStore.getState().reset();
  });
  afterEach(() => {
    useHarnessAgentStore.getState().reset();
  });

  describe('#21 copy results', () => {
    it('a copy that happened says so once, in the scope name', async () => {
      await renderPanel();
      mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: false });
      await startCopy();
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
      expect(toast.success).toHaveBeenCalledWith(
        'harness.agent.copy.result.success|{"name":"rev","scope":"harness.agent.scopeBadge.user"}',
      );
      expect(toast.warning).not.toHaveBeenCalled();
    });

    it('a ${CLAUDE_PLUGIN_ROOT} reference is warned about', async () => {
      await renderPanel([cardOf('plugin')]);
      mockedCopy.mockResolvedValueOnce({
        success: true,
        target: { ...target, scope: 'project' },
        skipped: false,
        warnings: ['plugin-root-reference'],
      });
      await startCopy('overrideToProject');
      await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1));
      expect(toast.warning).toHaveBeenCalledWith(
        'harness.agent.copy.result.pluginRootWarning|{"scope":"harness.agent.scopeBadge.project"}',
      );
    });

    it('a skipped copy announces nothing and "Skip" sends nothing more', async () => {
      await renderPanel();
      mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: true });
      await startCopy();
      const dialog = await conflictDialog();
      fireEvent.click(within(dialog).getByRole('radio', { name: 'harness.agent.copy.conflict.skip' }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'harness.agent.copy.conflict.submit' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(mockedCopy).toHaveBeenCalledTimes(1);
      expect(toast.success).not.toHaveBeenCalled();
    });
  });

  describe('#23 secret confirmation before the conflict dialog', () => {
    it('a reported secret opens its own dialog with the matched line; the confirmed copy with no conflict ends there', async () => {
      await renderPanel();
      mockedCopy.mockRejectedValueOnce(secretAsk());
      mockedRead.mockResolvedValueOnce({ raw: '---\ndescription: sk-abcdefghijklmnopqrstuvwx\n---\n' } as never);
      await startCopy();
      const dialog = await screen.findByTestId('copy-secret-confirm');
      expect(within(dialog).getByText(/"line":2/)).toHaveTextContent('sk-abcdefghijklmnopqrstuvwx');
      expect(screen.queryByRole('dialog', { name: 'harness.agent.copy.conflict.title' })).not.toBeInTheDocument();
      expect(useHarnessAgentStore.getState().error).toBeUndefined();
      mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: false });
      fireEvent.click(within(dialog).getByRole('checkbox'));
      fireEvent.click(within(dialog).getByRole('button', { name: 'harness.agent.copy.secret.submit' }));
      await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(2));
      expect(mockedCopy.mock.calls[1][0]).toMatchObject({ onConflict: 'skip', acknowledgedSecret: true });
      await waitFor(() => expect(screen.queryByTestId('copy-secret-confirm')).not.toBeInTheDocument());
      expect(screen.queryByRole('dialog', { name: 'harness.agent.copy.conflict.title' })).not.toBeInTheDocument();
    });

    it('a real conflict after the confirmation opens the conflict dialog, keeping the acknowledgement', async () => {
      await renderPanel();
      mockedCopy.mockRejectedValueOnce(secretAsk());
      mockedRead.mockResolvedValueOnce({ raw: 'a\nb\n' } as never);
      await startCopy();
      const dialog = await screen.findByTestId('copy-secret-confirm');
      mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: true });
      fireEvent.click(within(dialog).getByRole('checkbox'));
      fireEvent.click(within(dialog).getByRole('button', { name: 'harness.agent.copy.secret.submit' }));
      const conflict = await conflictDialog();
      mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: false });
      fireEvent.click(within(conflict).getByRole('button', { name: 'harness.agent.copy.conflict.submit' }));
      await waitFor(() => expect(mockedCopy).toHaveBeenCalledTimes(3));
      expect(mockedCopy.mock.calls[2][0]).toMatchObject({ onConflict: 'overwrite', acknowledgedSecret: true });
    });
  });

  describe('#24 names checked as they are typed', () => {
    async function openCreate() {
      await renderPanel();
      fireEvent.click(screen.getByTestId('agent-create-cta'));
    }

    it('a malformed name shows its error and disables Create before any click', async () => {
      await openCreate();
      fireEvent.change(screen.getByTestId('agent-create-name'), { target: { value: '-bad' } });
      fireEvent.change(screen.getByTestId('agent-create-description'), { target: { value: 'x' } });
      expect(screen.getByTestId('agent-create-name-error')).toHaveTextContent('harness.agent.create.errors.namePattern');
      expect(screen.getByTestId('agent-create-submit')).toBeDisabled();
      fireEvent.submit(screen.getByTestId('agent-create-submit').closest('form')!);
      expect(mockedCreate).not.toHaveBeenCalled();
    });

    it('a valid name has no error and enables Create', async () => {
      await openCreate();
      fireEvent.change(screen.getByTestId('agent-create-name'), { target: { value: 'my-helper' } });
      fireEvent.change(screen.getByTestId('agent-create-description'), { target: { value: 'Helps.' } });
      expect(screen.queryByTestId('agent-create-name-error')).not.toBeInTheDocument();
      expect(screen.getByTestId('agent-create-submit')).not.toBeDisabled();
    });

    it('an emptied description shows its error and disables Create', async () => {
      await openCreate();
      fireEvent.change(screen.getByTestId('agent-create-name'), { target: { value: 'my-helper' } });
      fireEvent.change(screen.getByTestId('agent-create-description'), { target: { value: 'x' } });
      fireEvent.change(screen.getByTestId('agent-create-description'), { target: { value: '' } });
      expect(screen.getByTestId('agent-create-description-error')).toBeInTheDocument();
      expect(screen.getByTestId('agent-create-submit')).toBeDisabled();
    });

    it('the copy rename is checked as it is typed, Continue disabled while refused', async () => {
      await renderPanel();
      mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: true });
      await startCopy();
      const dialog = await conflictDialog();
      fireEvent.click(within(dialog).getByRole('radio', { name: 'harness.agent.copy.conflict.rename' }));
      const submit = within(dialog).getByRole('button', { name: 'harness.agent.copy.conflict.submit' });
      fireEvent.change(within(dialog).getByTestId('agent-rename-input'), { target: { value: '-bad' } });
      expect(within(dialog).getByTestId('agent-rename-error')).toHaveTextContent('harness.agent.create.errors.namePattern');
      expect(submit).toBeDisabled();
      fireEvent.change(within(dialog).getByTestId('agent-rename-input'), { target: { value: 'rev-copy' } });
      expect(within(dialog).queryByTestId('agent-rename-error')).not.toBeInTheDocument();
      expect(submit).not.toBeDisabled();
    });
  });

  it('#27: the conflict dialog names the scope, not its internal key', async () => {
    await renderPanel();
    mockedCopy.mockResolvedValueOnce({ success: true, target, skipped: true });
    await startCopy();
    const dialog = await conflictDialog();
    expect(dialog).toHaveTextContent('"scope":"harness.agent.scopeBadge.user"');
  });
});
