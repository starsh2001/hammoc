/**
 * RU-11.1.1 v2 verify9 regression tests — AgentEditor: the "no example" warning looks at
 * the description, where "+ Add example" inserts and what the engine picks a sub-agent
 * by, and is not shown on a read-only plugin agent (#25).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import type { HarnessAgentCard, HarnessAgentReadResponse } from '@hammoc/shared';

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

import { readAgent, updateAgent } from '../../../../services/api/harnessAgentsApi';
import { AgentEditor } from '../AgentEditor';

const mockedRead = vi.mocked(readAgent);
const mockedUpdate = vi.mocked(updateAgent);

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
    hasExampleBlock: false,
    mtime: 'm0',
  };
}

function readOf(description: string, body: string, scope: 'project' | 'plugin' = 'project'): HarnessAgentReadResponse {
  return {
    source: { scope, absoluteFile: '/p/.claude/agents/rev.md', name: 'rev' },
    frontmatter: { name: 'rev', description, model: 'sonnet', color: 'blue' },
    body,
    raw: `---\nname: rev\ndescription: ${JSON.stringify(description)}\n---\n${body}`,
    mtime: 'm0',
    toolsState: 'omitted',
    // The server's flag looks at the body; the warning must not follow it.
    hasExampleBlock: /<example>/.test(body),
  };
}

async function openEditor(card = cardOf()) {
  await act(async () => {
    render(<AgentEditor card={card} projectSlug="slug" onClose={() => {}} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByTestId('agent-frontmatter-description');
}

const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

describe('AgentEditor — RU-11.1.1 v2 verify9 #25', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedUpdate.mockResolvedValue({ success: true, mtime: 'm1', toolsState: 'omitted', hasExampleBlock: false });
  });

  it('no example anywhere → warning; "+ Add example" clears it', async () => {
    mockedRead.mockResolvedValue(readOf('Reviews.', 'plain body'));
    await openEditor();
    expect(screen.getByTestId('agent-no-example-warning')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('agent-insert-example'));
    await pause(200);
    expect(screen.queryByTestId('agent-no-example-warning')).not.toBeInTheDocument();
  });

  it('a description that has an example shows no warning from the start', async () => {
    mockedRead.mockResolvedValue(readOf('Reviews. <example>user: x</example>', 'plain body'));
    await openEditor();
    expect(screen.queryByTestId('agent-no-example-warning')).not.toBeInTheDocument();
  });

  it('an example only in the body still warns', async () => {
    mockedRead.mockResolvedValue(readOf('Reviews.', 'body <example>case</example>'));
    await openEditor();
    await pause(200);
    expect(screen.getByTestId('agent-no-example-warning')).toBeInTheDocument();
  });

  it('a read-only plugin agent does not point at a button it cannot use', async () => {
    mockedRead.mockResolvedValue(readOf('Reviews.', 'plain body', 'plugin'));
    await openEditor(cardOf('plugin'));
    await pause(200);
    await waitFor(() => expect(screen.queryByTestId('agent-no-example-warning')).not.toBeInTheDocument());
  });
});
