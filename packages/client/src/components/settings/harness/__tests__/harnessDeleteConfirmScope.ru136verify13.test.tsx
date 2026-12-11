/**
 * RU-13.6 verify13 #21 — the command and agent delete confirmations name the scope by its badge
 * word ("프로젝트" / "Project" / "プロジェクト"), not the raw scope id `project` / `user`, which
 * no screen shows. Rendered with the real translations.
 */

import { afterAll, afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { cleanup, render, screen, act, fireEvent } from '@testing-library/react';
import type { HarnessAgentCard, HarnessCommandCard } from '@hammoc/shared';
import i18n from '../../../../i18n';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value }: { value: string }) => <textarea data-testid="cm-mock" value={value} readOnly />,
}));

vi.mock('@codemirror/lang-markdown', () => ({
  markdown: () => ({ extension: 'markdown-mock' }),
}));

vi.mock('../commandTokenHighlight', () => ({
  commandTokenHighlightExtension: { extension: 'token-highlight-mock' },
}));

vi.mock('../agentExampleHighlight', () => ({
  agentExampleHighlightExtension: { extension: 'example-highlight-mock' },
}));

vi.mock('../../../../services/api/harnessCommandsApi', () => ({
  listCommands: vi.fn().mockResolvedValue({ cards: [], malformed: [], paletteVisibleCount: 0 }),
  readCommand: vi.fn(),
  updateCommand: vi.fn(),
  deleteCommand: vi.fn(),
}));

vi.mock('../../../../services/api/harnessAgentsApi', () => ({
  listAgents: vi.fn().mockResolvedValue({ cards: [], malformed: [] }),
  readAgent: vi.fn(),
  updateAgent: vi.fn(),
  deleteAgent: vi.fn(),
}));

vi.mock('../../../../hooks/useSlashCommands', () => ({
  invalidateSlashCommandsCache: vi.fn(),
  SLASH_COMMANDS_CHANGED_EVENT: 'hammoc:slashCommandsChanged',
}));

vi.mock('../../../../services/secretOnSharedRouter', () => ({
  getActionLabelKey: () => 'harness.tools.secretOnShared.action.replaceWithEnvRefCommand',
  routeToLocal: vi.fn(),
  appendGitignorePattern: vi.fn(),
  REQUIRED_LOCAL_PATTERN: '**/.claude/**/*.local.*',
}));

import { readCommand } from '../../../../services/api/harnessCommandsApi';
import { readAgent } from '../../../../services/api/harnessAgentsApi';
import { CommandEditor } from '../CommandEditor';
import { AgentEditor } from '../AgentEditor';

const commandCard = (scope: 'project' | 'user'): HarnessCommandCard => ({
  scope,
  absoluteFile: '/p/.claude/commands/foo.md',
  projectSlug: 'slug',
  relativePath: 'foo.md',
  slashName: '/foo',
  frontmatter: {},
  tokens: { usesPositionalArgs: false, usesArgumentsAll: false, usesFileRefs: false, usesBashExec: false, usesPluginRoot: false },
  mtime: 'm0',
  isBmadMirror: false,
});

const agentCard = (scope: 'project' | 'user'): HarnessAgentCard => ({
  scope,
  absoluteFile: '/p/.claude/agents/rev.md',
  projectSlug: 'slug',
  name: 'rev',
  description: 'Reviews.',
  toolsState: 'omitted',
  tools: [],
  hasExampleBlock: false,
  mtime: 'm0',
});

async function confirmText(kind: 'command' | 'agent', scope: 'project' | 'user'): Promise<string> {
  const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
  await act(async () => {
    render(
      kind === 'command'
        ? <CommandEditor card={commandCard(scope)} projectSlug="slug" onClose={() => {}} />
        : <AgentEditor card={agentCard(scope)} projectSlug="slug" onClose={() => {}} />,
    );
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByTestId(kind === 'command' ? 'cmd-frontmatter-description' : 'agent-frontmatter-description');
  fireEvent.click(screen.getByRole('button', { name: i18n.t(`settings:harness.${kind}.editor.delete.label`) }));
  expect(confirmSpy).toHaveBeenCalledTimes(1);
  const text = String(confirmSpy.mock.calls[0][0]);
  confirmSpy.mockRestore();
  return text;
}

beforeEach(() => {
  vi.mocked(readCommand).mockResolvedValue({
    source: { scope: 'project', absoluteFile: '/p/.claude/commands/foo.md', projectSlug: 'slug', relativePath: 'foo.md', slashName: '/foo' },
    frontmatter: { description: 'd' },
    body: 'body0',
    raw: '---\ndescription: d\n---\nbody0',
    mtime: 'm0',
    isBmadMirror: false,
  });
  vi.mocked(readAgent).mockResolvedValue({
    source: { scope: 'project', absoluteFile: '/p/.claude/agents/rev.md', projectSlug: 'slug', name: 'rev' },
    frontmatter: { name: 'rev', description: 'Reviews.' },
    body: 'body0',
    raw: '---\nname: rev\n---\nbody0',
    mtime: 'm0',
    toolsState: 'omitted',
    hasExampleBlock: false,
  });
});
afterEach(cleanup);
afterAll(() => i18n.changeLanguage('ko'));

describe.each(['ko', 'en', 'ja'])('verify13 #21 — delete confirmation scope word (%s)', (lng) => {
  it.each([
    ['command', 'project'],
    ['command', 'user'],
    ['agent', 'project'],
    ['agent', 'user'],
  ] as const)('%s in %s', async (kind, scope) => {
    await i18n.changeLanguage(lng);
    const text = await confirmText(kind, scope);
    expect(text).toContain(i18n.t(`settings:harness.${kind}.scopeBadge.${scope}`));
    expect(text).not.toMatch(/\b(project|user)\b/);
  });
});

// RU-13.6 verify16 #21 — Japanese and Chinese join the scope word to its neighbours.
describe.each([
  ['ja', 'command', 'プロジェクトから'],
  ['ja', 'agent', 'プロジェクトから'],
  ['zh-CN', 'command', '从项目中删除'],
  ['zh-CN', 'agent', '从项目删除'],
] as const)('verify16 #21 — %s %s delete confirmation has no space beside the scope word', (lng, kind, joined) => {
  it('joins the scope word', async () => {
    await i18n.changeLanguage(lng);
    expect(await confirmText(kind, 'project')).toContain(joined);
  });
});
