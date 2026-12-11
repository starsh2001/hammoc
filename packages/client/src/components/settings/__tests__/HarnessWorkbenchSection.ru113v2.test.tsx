/**
 * RU-11.3 v2 #2 · #15 — the workbench frame.
 *
 *   #2 a workbench save brings no watcher event (the server's own write), so a
 *      card list that changes once loaded re-runs the lint.
 *   #15 the secret dialog tells of a new `*.local.*` file only for the origins
 *       that write one (hook, output style) — not for command / agent (env-ref
 *       substitution in the same file) or MCP (`~/.claude.json`).
 */

import { act, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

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
  const scheduleReload = vi.fn();
  return {
    stub,
    scheduleReload,
    skill: cardStore('cards'),
    mcp: cardStore('cards'),
    hook: cardStore('cardsByEvent'),
    command: cardStore('cards'),
    agent: cardStore('cards'),
    lint: Object.assign(() => null, {
      getState: () => ({ load: () => Promise.resolve(), handleExternalChange: () => {}, scheduleReload }),
    }),
  };
});

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) };
});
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
vi.mock('../../../stores/harnessCommandStore', () => ({ useHarnessCommandStore: h.command }));
vi.mock('../../../stores/harnessAgentStore', () => ({ useHarnessAgentStore: h.agent }));
vi.mock('../../../stores/harnessOutputStyleStore', () => ({ useHarnessOutputStyleStore: h.stub() }));
vi.mock('../../../stores/claudeMdStore', () => ({ useClaudeMdStore: h.stub() }));
vi.mock('../../../stores/snippetStore', () => ({ useSnippetStore: h.stub() }));
vi.mock('../../../stores/harnessShareScopeStore', () => ({ useHarnessShareScopeStore: h.stub() }));
vi.mock('../../../stores/harnessLintStore', () => ({ useHarnessLintStore: h.lint }));
vi.mock('../../../stores/harnessBundleStore', () => ({ useHarnessBundleStore: h.stub() }));
vi.mock('../../../services/socket', () => ({ getSocket: () => ({ emit: () => {}, on: () => {}, off: () => {} }) }));

import { HarnessWorkbenchSection } from '../HarnessWorkbenchSection';
import { useSecretOnSharedDialogStore } from '../../../stores/secretOnSharedDialogStore';

beforeEach(() => {
  h.scheduleReload.mockClear();
  useSecretOnSharedDialogStore.getState().close();
});

describe('#2 — a workbench save re-runs the lint', () => {
  it.each([
    ['agent', () => h.agent.setState({ cards: [{ name: 'dev' }] })],
    ['command', () => h.command.setState({ cards: [{ slashName: '/x' }] })],
    ['skill', () => h.skill.setState({ cards: [{ name: 's' }] })],
    ['mcp', () => h.mcp.setState({ cards: [{ name: 'm' }] })],
    ['hook', () => h.hook.setState({ cardsByEvent: { PreToolUse: [] } })],
  ])('when the %s list is re-read after it loaded', (_name, reread) => {
    render(<HarnessWorkbenchSection projectSlug="slug" activeSubSection="agents" />);
    act(() => reread());
    expect(h.scheduleReload).toHaveBeenCalledWith('slug');
  });

  it("not for a list's first load (the workbench entry already reads the lint)", () => {
    render(<HarnessWorkbenchSection projectSlug="slug" activeSubSection="agents" />);
    act(() => h.agent.setState({ isLoading: true, cards: [] }));
    act(() => h.agent.setState({ isLoading: false, cards: [{ name: 'dev' }] }));
    expect(h.scheduleReload).not.toHaveBeenCalled();
  });
});

describe('#15 — the secret dialog tells of a new file only where one is made', () => {
  const NOTICE = 'harness.tools.secretOnShared.autoCreateSiblingNotice';
  it.each([
    ['command', '.claude/commands/x.md', false],
    ['agent', '.claude/agents/x.md', false],
    ['mcp', '.mcp.json', false],
    ['hook', '.claude/settings.json', true],
    ['outputStyle', '.claude/settings.json', true],
  ] as const)('%s', (origin, targetPath, shown) => {
    render(<HarnessWorkbenchSection projectSlug="slug" activeSubSection="agents" />);
    act(() => useSecretOnSharedDialogStore.getState().open({
      origin,
      targetPath,
      secretLocations: [],
      localSiblingExists: false,
      onMoveToLocal: () => {},
      onMarkNotSecret: () => {},
    }));
    expect(screen.getByTestId('secret-on-shared-dialog')).toBeInTheDocument();
    if (shown) expect(screen.getByText(NOTICE)).toBeInTheDocument();
    else expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});

describe('#22 — the secret dialog says where the value really goes', () => {
  const NOTICE = 'harness.tools.secretOnShared.autoCreateSiblingNotice';
  const open = (payload: Partial<Parameters<ReturnType<typeof useSecretOnSharedDialogStore.getState>['open']>[0]>) => {
    render(<HarnessWorkbenchSection projectSlug="slug" activeSubSection="agents" />);
    act(() => useSecretOnSharedDialogStore.getState().open({
      origin: 'hook',
      targetPath: '.claude/settings.json',
      secretLocations: [],
      onMoveToLocal: () => {},
      onMarkNotSecret: () => {},
      ...payload,
    }));
  };

  it.each(['hook', 'outputStyle'] as const)('%s: settings.local.json already there — no "new file"', (origin) => {
    open({ origin, localSiblingExists: true });
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(screen.getByTestId('secret-on-shared-body')).toHaveTextContent('harness.tools.secretOnShared.body');
  });

  it('a turned-off hook: the local backup, never hooks.disabled.local.json', () => {
    open({
      targetPath: '.claude/hooks.disabled.json',
      disabledByBackup: true,
      localSiblingExists: false,
      actionLabelKey: 'harness.tools.secretOnShared.action.routeToLocalDisabledHook',
    });
    expect(screen.getByTestId('secret-on-shared-body')).toHaveTextContent('harness.tools.secretOnShared.bodyDisabledHook');
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(screen.getByTestId('secret-on-shared-move-to-local')).toHaveTextContent(
      'harness.tools.secretOnShared.action.routeToLocalDisabledHook',
    );
  });

  it.each([
    ['mcp', '.mcp.json', 'harness.tools.secretOnShared.bodyMcp'],
    ['command', '.claude/commands/x.md', 'harness.tools.secretOnShared.bodyEnvRef'],
    ['agent', '.claude/agents/x.md', 'harness.tools.secretOnShared.bodyEnvRef'],
  ] as const)('%s: the body names its own handling, not a *.local.* sibling', (origin, targetPath, bodyKey) => {
    open({ origin, targetPath });
    expect(screen.getByTestId('secret-on-shared-body')).toHaveTextContent(bodyKey);
  });
});
