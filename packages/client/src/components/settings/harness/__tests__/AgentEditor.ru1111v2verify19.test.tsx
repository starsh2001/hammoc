/**
 * RU-11.1.1 v2 verify19 regression tests — AgentEditor.
 *
 * #37: the body (Form) and Raw CodeMirror editors follow the app theme — under the dark
 * theme they get the dark theme instead of CodeMirror's default light one (white
 * background under the inherited light text).
 *
 * #38: a model the file names outside the offered aliases stays in the model dropdown
 * after another alias was picked (and saved), and across a Form→Raw→Form switch that
 * re-reads the file, so it can be picked back.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
  default: ({ value, onChange, theme }: { value: string; onChange?: (v: string) => void; theme?: unknown }) => (
    <textarea
      data-testid="cm-mock"
      data-theme={typeof theme === 'string' ? theme : theme === undefined ? 'none' : 'extension'}
      value={value}
      onChange={(e) => onChange?.(e.target.value)}
    />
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
import { useThemeStore, resetThemeStoreForTests } from '../../../../stores/themeStore';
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

function readOf(model: string, mtime = 'm0'): HarnessAgentReadResponse {
  return {
    source: { scope: 'project', absoluteFile: card.absoluteFile, projectSlug: 'slug', name: 'rev' },
    frontmatter: { name: 'rev', description: 'Reviews.', model },
    body: 'body0 <example>x</example>',
    raw: `---\nname: rev\ndescription: Reviews.\nmodel: ${model}\n---\nbody0`,
    mtime,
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

const modelSelect = () => screen.getByTestId('agent-frontmatter-model') as HTMLSelectElement;
const optionValues = () => Array.from(modelSelect().options).map((o) => o.value);

describe('AgentEditor — RU-11.1.1 v2 verify19', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedUpdate.mockReset();
  });

  afterEach(() => {
    resetThemeStoreForTests();
  });

  it('#37: the body and Raw editors take the app theme', async () => {
    useThemeStore.setState({ initialized: true, theme: 'dark' });
    mockedRead.mockResolvedValue(readOf('sonnet'));
    await openEditor();
    expect((await screen.findByTestId('cm-mock')).getAttribute('data-theme')).toBe('dark');

    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-mode-raw'));
    });
    await waitFor(() => expect(screen.queryByTestId('agent-frontmatter-description')).toBeNull());
    expect((await screen.findByTestId('cm-mock')).getAttribute('data-theme')).toBe('dark');

    act(() => useThemeStore.setState({ theme: 'light' }));
    expect(screen.getByTestId('cm-mock').getAttribute('data-theme')).toBe('light');
  });

  it('#38: a model outside the aliases can be picked back after another alias was saved', async () => {
    mockedRead.mockResolvedValue(readOf('claude-opus-5-5'));
    await openEditor();
    expect(modelSelect().value).toBe('claude-opus-5-5');

    mockedUpdate.mockResolvedValue(saved('m1'));
    fireEvent.change(modelSelect(), { target: { value: 'haiku' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[0][1].frontmatter).toMatchObject({ model: 'haiku' });
    expect(optionValues()).toContain('claude-opus-5-5');

    mockedUpdate.mockResolvedValue(saved('m2'));
    fireEvent.change(modelSelect(), { target: { value: 'claude-opus-5-5' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2), { timeout: 1500 });
    expect(mockedUpdate.mock.calls[1][1].frontmatter).toMatchObject({ model: 'claude-opus-5-5' });
    expect(modelSelect().value).toBe('claude-opus-5-5');
  });

  it('#38: the model the file named stays selectable across a Form→Raw→Form switch', async () => {
    mockedRead.mockResolvedValue(readOf('claude-opus-5-5'));
    await openEditor();

    mockedUpdate.mockResolvedValue(saved('m1'));
    fireEvent.change(modelSelect(), { target: { value: 'haiku' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1), { timeout: 1500 });

    // The disk now says haiku: both switches re-read it.
    mockedRead.mockResolvedValue(readOf('haiku', 'm1'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-mode-raw'));
    });
    await waitFor(() => expect(screen.queryByTestId('agent-frontmatter-description')).toBeNull());
    await act(async () => {
      fireEvent.click(screen.getByTestId('agent-mode-form'));
    });
    await screen.findByTestId('agent-frontmatter-description');
    expect(modelSelect().value).toBe('haiku');
    expect(optionValues()).toContain('claude-opus-5-5');
  });
});
