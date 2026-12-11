/**
 * RU-11.1.1 v2 verify16 regression tests — CommandEditor and AgentEditor: the "changed
 * externally" banner is raised by a refused save and by a watcher event alike, and the
 * screen keeps the user's draft in both cases — so in no language may it claim the save was
 * rejected or the latest contents were loaded (new-B). Uses the real translation resources.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';
import {
  SUPPORTED_LANGUAGES,
  type HarnessAgentCard,
  type HarnessAgentReadResponse,
  type HarnessCommandCard,
  type HarnessCommandReadResponse,
} from '@hammoc/shared';
import i18n from '../../../../i18n';

const { socketHandlers } = vi.hoisted(() => ({
  socketHandlers: new Map<string, (payload: unknown) => void>(),
}));

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({
    connected: true,
    emit: vi.fn(),
    on: (event: string, handler: (payload: unknown) => void) => socketHandlers.set(event, handler),
    off: vi.fn(),
  }),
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

import { readCommand } from '../../../../services/api/harnessCommandsApi';
import { readAgent } from '../../../../services/api/harnessAgentsApi';
import { CommandEditor } from '../CommandEditor';
import { AgentEditor } from '../AgentEditor';

const commandCard: HarnessCommandCard = {
  scope: 'project',
  absoluteFile: '/p/.claude/commands/foo.md',
  projectSlug: 'slug',
  relativePath: 'foo.md',
  slashName: '/foo',
  frontmatter: {},
  tokens: {
    usesPositionalArgs: false,
    usesArgumentsAll: false,
    usesFileRefs: false,
    usesBashExec: false,
    usesPluginRoot: false,
  },
  mtime: 'm0',
  isBmadMirror: false,
};

const commandRead = (mtime: string): HarnessCommandReadResponse => ({
  source: { scope: 'project', absoluteFile: commandCard.absoluteFile, projectSlug: 'slug', relativePath: 'foo.md', slashName: '/foo' },
  frontmatter: { description: 'd' },
  body: 'body0',
  raw: '---\ndescription: d\n---\nbody0',
  mtime,
  isBmadMirror: false,
});

const agentCard: HarnessAgentCard = {
  scope: 'project',
  absoluteFile: '/p/.claude/agents/rev.md',
  projectSlug: 'slug',
  name: 'rev',
  description: 'Reviews.',
  model: 'sonnet',
  color: 'blue',
  toolsState: 'omitted',
  tools: [],
  hasExampleBlock: false,
  mtime: 'm0',
};

const agentRead = (mtime: string): HarnessAgentReadResponse => ({
  source: { scope: 'project', absoluteFile: agentCard.absoluteFile, name: 'rev' },
  frontmatter: { name: 'rev', description: 'Reviews.', model: 'sonnet', color: 'blue' },
  body: 'body0',
  raw: '---\nname: rev\ndescription: Reviews.\n---\nbody0',
  mtime,
  toolsState: 'omitted',
  hasExampleBlock: false,
});

/** Words of the old banner: a save that was rejected, contents that were loaded. */
const FALSE_CLAIMS: Record<string, RegExp> = {
  ko: /거부|불러왔|로드됐/,
  en: /rejected|loaded/i,
  ja: /拒否|キャンセル|読み込みました|読み込まれました/,
  'zh-CN': /拒绝|已加载/,
  es: /rechaz|se cargó/i,
  pt: /rejeitad|carregado/i,
};

const cases = [
  {
    domain: 'command',
    file: 'foo.md',
    arrange: () => vi.mocked(readCommand).mockResolvedValueOnce(commandRead('m0')).mockResolvedValue(commandRead('m1')),
    view: () => <CommandEditor card={commandCard} projectSlug="slug" onClose={() => {}} />,
  },
  {
    domain: 'agent',
    file: 'rev.md',
    arrange: () => vi.mocked(readAgent).mockResolvedValueOnce(agentRead('m0')).mockResolvedValue(agentRead('m1')),
    view: () => <AgentEditor card={agentCard} projectSlug="slug" onClose={() => {}} />,
  },
] as const;

describe('Command/Agent editor stale banner — RU-11.1.1 v2 verify16 new-B', () => {
  const initialLanguage = i18n.language;
  beforeEach(() => {
    vi.clearAllMocks();
    socketHandlers.clear();
  });
  afterEach(async () => {
    cleanup();
    await act(async () => { await i18n.changeLanguage(initialLanguage); });
  });

  for (const c of cases) {
    it.each([...SUPPORTED_LANGUAGES])(`${c.domain} [%s] a watcher event raises a banner that claims no refused save or load`, async (lang) => {
      c.arrange();
      await act(async () => { await i18n.changeLanguage(lang); });
      await act(async () => {
        render(c.view());
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      });
      // An outside edit nobody saved over: the watcher reports it, the re-read finds a new generation.
      await act(async () => {
        socketHandlers.get('harness:external-change')?.({ scope: 'project', path: `/p/.claude/x/${c.file}` });
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      });
      const banner = (await screen.findAllByRole('alert'))
        .find((el) => el.textContent?.includes(i18n.t(`settings:harness.${c.domain}.editor.staleReload`)));
      expect(banner, `${lang}: no stale banner`).toBeDefined();
      const text = banner!.textContent ?? '';
      expect(text).toContain(i18n.t(`settings:harness.${c.domain}.editor.staleBanner`));
      expect(text, `${lang}: ${text}`).not.toMatch(FALSE_CLAIMS[lang]);
    });
  }
});
