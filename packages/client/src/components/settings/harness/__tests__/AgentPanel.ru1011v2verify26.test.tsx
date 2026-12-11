/**
 * RU-10.1.1 v2 verify26 regression tests (new-A, verdict #29) — AgentPanel: the create
 * dialog and the copy rename take every name the engine takes (upper case, a leading
 * digit, non-English letters) and refuse what it refuses; a 409 for a name that differs
 * from an existing agent only by letter case names that agent. Fail on the pre-fix code.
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

import { listAgents, copyAgent, createAgent } from '../../../../services/api/harnessAgentsApi';
import { ApiError } from '../../../../services/api/client';
import { AgentPanel } from '../AgentPanel';
import { useHarnessAgentStore } from '../../../../stores/harnessAgentStore';

const mockedList = vi.mocked(listAgents);
const mockedCopy = vi.mocked(copyAgent);
const mockedCreate = vi.mocked(createAgent);

const card: HarnessAgentCard = {
  scope: 'project',
  absoluteFile: '/p/.claude/agents/Rev.md',
  projectSlug: 'slug',
  name: 'Rev',
  description: 'Reviews.',
  toolsState: 'omitted',
  tools: [],
  hasExampleBlock: false,
  mtime: 'm0',
};

const caseConflict = () =>
  new ApiError(409, 'HARNESS_AGENT_NAME_CONFLICT', 'A sub-agent with that name already exists.', {
    existingName: 'myagent',
  });
const CASE_MESSAGE = 'harness.agent.create.errors.nameCaseConflict|{"name":"myagent"}';

const ENGINE_NAMES = ['MyAgent', '1agent', '코드리뷰어', 'a'.repeat(51), 'ab'];
const REFUSED_NAMES = ['-bad', 'a:b', 'a：b', 'a/b', 'a\\b', 'a.', 'a..b', 'a'.repeat(257)];

async function renderPanel() {
  mockedList.mockResolvedValue({ cards: [card], malformed: [] });
  await act(async () => {
    render(<MemoryRouter><AgentPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessAgentStore.getState().isLoading).toBe(false));
}

async function openCreate() {
  await renderPanel();
  fireEvent.click(screen.getByTestId('agent-create-cta'));
  fireEvent.change(screen.getByTestId('agent-create-description'), { target: { value: 'Helps.' } });
}

const typeName = (value: string) =>
  fireEvent.change(screen.getByTestId('agent-create-name'), { target: { value } });

async function startCopy() {
  fireEvent.click(screen.getByRole('button', { name: 'harness.agent.copy.menuLabel' }));
  fireEvent.click(await screen.findByTestId('agent-copy-action-toUser'));
}

const conflictDialog = () => screen.findByRole('dialog', { name: 'harness.agent.copy.conflict.title' });

describe('AgentPanel — RU-10.1.1 v2 verify26 (the engine\'s agent-name rule)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessAgentStore.getState().reset();
  });
  afterEach(() => {
    useHarnessAgentStore.getState().reset();
  });

  it('the create dialog takes the names the engine takes', async () => {
    await openCreate();
    for (const name of ENGINE_NAMES) {
      typeName(name);
      expect(screen.queryByTestId('agent-create-name-error')).not.toBeInTheDocument();
      expect(screen.getByTestId('agent-create-submit')).not.toBeDisabled();
    }
  });

  it('the create dialog refuses the names the engine or a file name refuses', async () => {
    await openCreate();
    for (const name of REFUSED_NAMES) {
      typeName(name);
      expect(screen.getByTestId('agent-create-name-error')).toHaveTextContent('harness.agent.create.errors.namePattern');
      expect(screen.getByTestId('agent-create-submit')).toBeDisabled();
    }
  });

  it('a create refused for a case-only twin names the agent that is there', async () => {
    await openCreate();
    typeName('MyAgent');
    mockedCreate.mockRejectedValueOnce(caseConflict());
    fireEvent.click(screen.getByTestId('agent-create-submit'));
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(CASE_MESSAGE)).toBeInTheDocument();
  });

  it('the copy rename takes an upper-case name and refuses a colon', async () => {
    await renderPanel();
    mockedCopy.mockResolvedValueOnce({ success: true, target: { scope: 'user', absoluteFile: '/u/Rev.md', name: 'Rev' }, skipped: true });
    await startCopy();
    const dialog = await conflictDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'harness.agent.copy.conflict.rename' }));
    const submit = within(dialog).getByRole('button', { name: 'harness.agent.copy.conflict.submit' });
    fireEvent.change(within(dialog).getByTestId('agent-rename-input'), { target: { value: 'RevCopy' } });
    expect(within(dialog).queryByTestId('agent-rename-error')).not.toBeInTheDocument();
    expect(submit).not.toBeDisabled();
    fireEvent.change(within(dialog).getByTestId('agent-rename-input'), { target: { value: 'Rev:Copy' } });
    expect(within(dialog).getByTestId('agent-rename-error')).toHaveTextContent('harness.agent.create.errors.namePattern');
    expect(submit).toBeDisabled();
  });

  it('a copy refused for a case-only twin opens the conflict dialog naming that agent', async () => {
    await renderPanel();
    mockedCopy.mockRejectedValueOnce(caseConflict());
    await startCopy();
    const dialog = await conflictDialog();
    expect(within(dialog).getByText(CASE_MESSAGE)).toBeInTheDocument();
  });
});
