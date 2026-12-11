/**
 * RU-11.3 v2 verify15 new-A — a save refused from the fullscreen expansion.
 *
 * The secret-on-shared dialog mounts in the workbench (z-50); the expansion
 * overlay mounts at the app root (z-70) and covers the screen. A command /
 * agent save refused while typing in the expansion used to open the dialog
 * underneath it — unseen, unclickable, first on the Escape stack — and the
 * expansion kept the old secret body after the env-ref replacement. The
 * workbench now closes the expansion when the dialog opens: the dialog, the
 * replaced body and the editor notices all show in the editor modal.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HarnessAgentCard, HarnessAgentReadResponse, HarnessCommandCard, HarnessCommandReadResponse } from '@hammoc/shared';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { create } = require('zustand') as typeof import('zustand');
  const cardStore = (key: 'cards' | 'cardsByEvent') =>
    create<Record<string, unknown>>(() => ({
      [key]: key === 'cards' ? [] : {},
      isLoading: false,
      lastProjectSlug: 'slug',
      load: () => Promise.resolve(),
    }));
  const stub = () => {
    const state = { mode: null, load: () => Promise.resolve(), handleExternalChange: () => {}, openExport: () => {} };
    return Object.assign((sel: (s: unknown) => unknown) => sel(state), { getState: () => state, subscribe: () => () => {} });
  };
  return {
    stub,
    skill: cardStore('cards'),
    mcp: cardStore('cards'),
    hook: cardStore('cardsByEvent'),
    lint: Object.assign(() => null, {
      getState: () => ({ load: () => Promise.resolve(), handleExternalChange: () => {}, scheduleReload: () => {} }),
    }),
  };
});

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
vi.mock('../../../services/socket', () => ({
  getSocket: () => ({ connected: true, emit: () => {}, on: () => {}, off: () => {} }),
}));
// The editor modals' CodeMirror and the expansion's lazy CodeMirror, as plain text areas.
vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, onChange }: { value: string; onChange?: (v: string) => void }) => (
    <textarea data-testid="cm-mock" value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));
vi.mock('../../editor/WrappedCodeMirror', () => ({
  default: ({ value, onChange }: { value: string; onChange?: (v: string) => void }) => (
    <textarea data-testid="expanded-cm" value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));
vi.mock('../../MarkdownRenderer', () => ({ MarkdownRenderer: () => null }));
vi.mock('@codemirror/lang-markdown', () => ({ markdown: () => ({ extension: 'markdown-mock' }) }));
vi.mock('../harness/commandTokenHighlight', () => ({ commandTokenHighlightExtension: { extension: 'x' } }));
vi.mock('../harness/agentExampleHighlight', () => ({ agentExampleHighlightExtension: { extension: 'x' } }));
vi.mock('../../../hooks/useSlashCommands', () => ({
  invalidateSlashCommandsCache: vi.fn(),
  SLASH_COMMANDS_CHANGED_EVENT: 'hammoc:slashCommandsChanged',
}));
vi.mock('../../../services/api/harnessCommandsApi', () => ({
  listCommands: vi.fn().mockResolvedValue({ cards: [], malformed: [], paletteVisibleCount: 0 }),
  readCommand: vi.fn(),
  updateCommand: vi.fn(),
  deleteCommand: vi.fn(),
}));
vi.mock('../../../services/api/harnessAgentsApi', () => ({
  listAgents: vi.fn().mockResolvedValue({ cards: [], malformed: [] }),
  readAgent: vi.fn(),
  updateAgent: vi.fn(),
  deleteAgent: vi.fn(),
}));
vi.mock('../../../services/secretOnSharedRouter', async (orig) => ({
  ...(await orig<typeof import('../../../services/secretOnSharedRouter')>()),
  routeToLocal: vi.fn(),
  appendGitignorePattern: vi.fn(),
}));
// The workbench frame around the real editors: its panels and the stores it only prefetches.
vi.mock('../harness/PluginPanel', () => ({ PluginPanel: () => null }));
vi.mock('../harness/SkillPanel', () => ({ SkillPanel: () => null }));
vi.mock('../harness/McpPanel', () => ({ McpPanel: () => null }));
vi.mock('../harness/HookPanel', () => ({ HookPanel: () => null }));
vi.mock('../harness/CodexHookPanel', () => ({ CodexHookPanel: () => null }));
vi.mock('../harness/CommandPanel', () => ({ CommandPanel: () => null }));
vi.mock('../harness/AgentPanel', () => ({ AgentPanel: () => null }));
vi.mock('../harness/OutputStylePanel', () => ({ OutputStylePanel: () => null }));
vi.mock('../harness/TranscriptRetentionPanel', () => ({ TranscriptRetentionPanel: () => null }));
vi.mock('../harness/ClaudeMdPanel', () => ({ ClaudeMdPanel: () => null }));
vi.mock('../harness/SnippetPanel', () => ({ SnippetPanel: () => null }));
vi.mock('../harness/FavoritesPanel', () => ({ FavoritesPanel: () => null }));
vi.mock('../harness/ModeBanner', () => ({ ModeBanner: () => null }));
vi.mock('../harness/LintRulePreferencesDialog', () => ({ LintRulePreferencesDialog: () => null }));
vi.mock('../harness/BundleEntryButton', () => ({ BundleEntryButton: () => null }));
vi.mock('../harness/BundleExportDialog', () => ({ BundleExportDialog: () => null }));
vi.mock('../harness/BundleImportDialog', () => ({ BundleImportDialog: () => null }));
vi.mock('../../../stores/harnessPluginStore', () => ({ useHarnessPluginStore: h.stub() }));
vi.mock('../../../stores/harnessSkillStore', () => ({ useHarnessSkillStore: h.skill }));
vi.mock('../../../stores/harnessMcpStore', () => ({ useHarnessMcpStore: h.mcp }));
vi.mock('../../../stores/harnessHookStore', () => ({ useHarnessHookStore: h.hook }));
vi.mock('../../../stores/harnessOutputStyleStore', () => ({ useHarnessOutputStyleStore: h.stub() }));
vi.mock('../../../stores/claudeMdStore', () => ({ useClaudeMdStore: h.stub() }));
vi.mock('../../../stores/snippetStore', () => ({ useSnippetStore: h.stub() }));
vi.mock('../../../stores/harnessShareScopeStore', () => ({ useHarnessShareScopeStore: h.stub() }));
vi.mock('../../../stores/harnessLintStore', () => ({ useHarnessLintStore: h.lint }));
vi.mock('../../../stores/harnessBundleStore', () => ({ useHarnessBundleStore: h.stub() }));

import { HarnessWorkbenchSection } from '../HarnessWorkbenchSection';
import { CommandEditor } from '../harness/CommandEditor';
import { AgentEditor } from '../harness/AgentEditor';
import { ExpandedTextEditor } from '../../editor/ExpandedTextEditor';
import { readCommand, updateCommand } from '../../../services/api/harnessCommandsApi';
import { readAgent, updateAgent } from '../../../services/api/harnessAgentsApi';
import { routeToLocal } from '../../../services/secretOnSharedRouter';
import { ApiError } from '../../../services/api/client';
import { useSecretOnSharedDialogStore } from '../../../stores/secretOnSharedDialogStore';
import { useTextExpansionStore } from '../../../stores/textExpansionStore';

const commandCard: HarnessCommandCard = {
  scope: 'project',
  absoluteFile: '/p/.claude/commands/foo.md',
  projectSlug: 'slug',
  relativePath: 'foo.md',
  slashName: '/foo',
  frontmatter: {},
  tokens: { usesPositionalArgs: false, usesArgumentsAll: false, usesFileRefs: false, usesBashExec: false, usesPluginRoot: false },
  mtime: 'm0',
  isBmadMirror: false,
};
const commandRead = (body: string, mtime: string): HarnessCommandReadResponse => ({
  source: { scope: 'project', absoluteFile: commandCard.absoluteFile, projectSlug: 'slug', relativePath: 'foo.md', slashName: '/foo' },
  frontmatter: { description: 'd' },
  body,
  raw: `---\ndescription: d\n---\n${body}`,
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
const agentRead = (body: string, mtime: string): HarnessAgentReadResponse => ({
  source: { scope: 'project', absoluteFile: agentCard.absoluteFile, projectSlug: 'slug', name: 'rev' },
  frontmatter: { name: 'rev', description: 'Reviews.', model: 'sonnet', color: 'blue' },
  body,
  raw: `---\nname: rev\n---\n${body}`,
  mtime,
  toolsState: 'omitted',
  hasExampleBlock: false,
});

const cases = [
  {
    name: 'command body',
    expand: 'cmd-body-expand',
    ready: 'cmd-frontmatter-description',
    editor: (onClose: () => void) => <CommandEditor card={commandCard} projectSlug="slug" onClose={onClose} />,
    arrange: (body: string, mtime: string) => vi.mocked(readCommand).mockResolvedValue(commandRead(body, mtime)),
    refuse: () => vi.mocked(updateCommand).mockRejectedValue(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret')),
  },
  {
    name: 'agent system prompt',
    expand: 'agent-body-expand',
    ready: 'agent-frontmatter-description',
    editor: (onClose: () => void) => <AgentEditor card={agentCard} projectSlug="slug" onClose={onClose} />,
    arrange: (body: string, mtime: string) => vi.mocked(readAgent).mockResolvedValue(agentRead(body, mtime)),
    refuse: () => vi.mocked(updateAgent).mockRejectedValue(new ApiError(403, 'HARNESS_SECRET_ON_SHARED', 'secret')),
  },
];

async function mount(c: (typeof cases)[number], onClose: () => void) {
  await act(async () => {
    render(
      <>
        <HarnessWorkbenchSection projectSlug="slug" activeSubSection="commands" />
        {c.editor(onClose)}
        <ExpandedTextEditor />
      </>,
    );
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByTestId(c.ready);
}

const editorBody = () => screen.getAllByTestId('cm-mock')[0] as HTMLTextAreaElement;

beforeEach(() => {
  vi.mocked(updateCommand).mockReset();
  vi.mocked(updateAgent).mockReset();
  vi.mocked(routeToLocal).mockReset();
  useTextExpansionStore.getState().close();
  useSecretOnSharedDialogStore.getState().close();
});

describe('verify15 new-A — the workbench frame closes the expansion when the secret dialog opens', () => {
  it('an open expansion is closed and the dialog is drawn', async () => {
    const onChange = vi.fn();
    render(<HarnessWorkbenchSection projectSlug="slug" activeSubSection="commands" />);
    act(() => useTextExpansionStore.getState().open({ label: 'Body', content: 'x', onChange }));
    act(() => useSecretOnSharedDialogStore.getState().open({
      origin: 'command',
      targetPath: '.claude/commands/x.md',
      secretLocations: [],
      onMoveToLocal: () => {},
      onMarkNotSecret: () => {},
    }));
    expect(useTextExpansionStore.getState().isOpen).toBe(false);
    expect(screen.getByTestId('secret-on-shared-dialog')).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe.each(cases)('verify15 new-A — a $name save refused from the expansion', (c) => {
  it('closes the expansion, shows the dialog over the editor and keeps the typed text', async () => {
    c.arrange('body0', 'm0');
    const onClose = vi.fn();
    await mount(c, onClose);
    c.refuse();
    fireEvent.click(screen.getByTestId(c.expand));
    const expanded = await screen.findByTestId('expanded-cm');
    fireEvent.change(expanded, { target: { value: 'export TOKEN=sk-ant-api03-abc' } });

    await screen.findByTestId('secret-on-shared-dialog', {}, { timeout: 1500 });
    expect(screen.queryByTestId('expanded-text-editor')).toBeNull();
    expect(editorBody().value).toBe('export TOKEN=sk-ant-api03-abc');

    // One Escape closes the dialog — the top layer the user sees — and only it.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('secret-on-shared-dialog')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(editorBody().value).toBe('export TOKEN=sk-ant-api03-abc');
  });

  it('the env-ref replacement leaves the replaced body on screen, with no stale expansion to write it back', async () => {
    c.arrange('body0', 'm0');
    await mount(c, () => {});
    c.refuse();
    fireEvent.click(screen.getByTestId(c.expand));
    fireEvent.change(await screen.findByTestId('expanded-cm'), { target: { value: 'export TOKEN=sk-ant-api03-abc' } });
    await screen.findByTestId('secret-on-shared-dialog', {}, { timeout: 1500 });

    vi.mocked(routeToLocal).mockResolvedValue({ ok: true } as never);
    c.arrange('export TOKEN=${TOKEN}', 'm5');
    await act(async () => { fireEvent.click(screen.getByTestId('secret-on-shared-move-to-local')); });
    await waitFor(() => expect(editorBody().value).toBe('export TOKEN=${TOKEN}'));
    expect(screen.queryByTestId('expanded-text-editor')).toBeNull();
    expect(useTextExpansionStore.getState().isOpen).toBe(false);
  });
});
