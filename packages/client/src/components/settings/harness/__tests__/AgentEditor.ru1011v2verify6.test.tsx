/**
 * RU-10.1.1 v2 verify6 #19 regression tests — AgentEditor: a file with no `model` /
 * `color` opens as "not set" and a description-only save sends neither (the server
 * leaves them absent); a model outside the four offered aliases shows and saves as
 * written.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import type { HarnessAgentCard, HarnessAgentReadResponse, HarnessAgentUpdateResponse } from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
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

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, onChange }: { value: string; onChange?: (v: string) => void }) => (
    <textarea data-testid="cm-mock" value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));

vi.mock('@codemirror/lang-markdown', () => ({
  markdown: () => ({ extension: 'markdown-mock' }),
}));

vi.mock('../agentExampleHighlight', () => ({
  agentExampleHighlightExtension: { extension: 'example-highlight-mock' },
}));

vi.mock('../../../../services/api/harnessAgentsApi', () => ({
  listAgents: vi.fn().mockResolvedValue({ cards: [], malformed: [] }),
  readAgent: vi.fn(),
  updateAgent: vi.fn(),
  deleteAgent: vi.fn(),
}));

vi.mock('../../../../services/secretOnSharedRouter', () => ({
  getActionLabelKey: () => 'harness.tools.secretOnShared.action.replaceWithEnvRefAgent',
  routeToLocal: vi.fn(),
  appendGitignorePattern: vi.fn(),
  REQUIRED_LOCAL_PATTERN: '**/.claude/**/*.local.*',
}));

import { readAgent, updateAgent } from '../../../../services/api/harnessAgentsApi';
import { AgentEditor } from '../AgentEditor';

const mockedRead = vi.mocked(readAgent);
const mockedUpdate = vi.mocked(updateAgent);

const card: HarnessAgentCard = {
  scope: 'project',
  absoluteFile: '/p/.claude/agents/rev.md',
  projectSlug: 'slug',
  name: 'rev',
  description: 'Reviews.',
  toolsState: 'omitted',
  tools: [],
  hasExampleBlock: true,
  mtime: 'm0',
};

function readOf(frontmatter: HarnessAgentReadResponse['frontmatter']): HarnessAgentReadResponse {
  return {
    source: { scope: 'project', absoluteFile: card.absoluteFile, projectSlug: 'slug', name: 'rev' },
    frontmatter,
    body: 'body0 <example>x</example>',
    raw: '---\nname: rev\n---\nbody0',
    mtime: 'm0',
    toolsState: 'omitted',
    hasExampleBlock: true,
  };
}

const saved = (mtime: string): HarnessAgentUpdateResponse => ({ success: true, mtime, toolsState: 'omitted', hasExampleBlock: true });

async function openEditor() {
  await act(async () => {
    render(<AgentEditor card={card} projectSlug="slug" onClose={() => {}} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByTestId('agent-frontmatter-description');
}

describe('AgentEditor — RU-10.1.1 v2 verify6 #19', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedUpdate.mockReset();
  });

  it('no model / color: opens as "not set" and a description save sends neither', async () => {
    mockedRead.mockResolvedValue(readOf({ name: 'rev', description: 'Reviews.' }));
    await openEditor();
    expect((screen.getByTestId('agent-frontmatter-model') as HTMLSelectElement).value).toBe('');
    mockedUpdate.mockResolvedValue(saved('m1'));
    fireEvent.change(screen.getByTestId('agent-frontmatter-description'), { target: { value: 'R2' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    const fm = mockedUpdate.mock.calls[0][1].frontmatter!;
    expect(fm).toEqual({ name: 'rev', description: 'R2' });
  });

  it('a model outside the offered aliases shows and saves as written', async () => {
    mockedRead.mockResolvedValue(readOf({ name: 'rev', description: 'Reviews.', model: 'fable', color: 'orange' }));
    await openEditor();
    expect((screen.getByTestId('agent-frontmatter-model') as HTMLSelectElement).value).toBe('fable');
    mockedUpdate.mockResolvedValue(saved('m1'));
    fireEvent.change(screen.getByTestId('agent-frontmatter-description'), { target: { value: 'R2' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[0][1].frontmatter).toMatchObject({ model: 'fable', color: 'orange' });
  });
});
