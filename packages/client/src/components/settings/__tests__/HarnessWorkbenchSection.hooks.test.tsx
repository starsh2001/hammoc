/**
 * HarnessWorkbenchSection — hooks engine switch Tests
 * [Source: Story BS-40 - Task 6.1 / 9.4]
 *
 * Every panel and store is stubbed: this file is about which hook panel the
 * switch shows, its default, the deep-link start, and that entering the
 * workbench never reads Codex (that read starts an app-server).
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { codexLoad } = vi.hoisted(() => ({ codexLoad: vi.fn() }));

const stubStore = vi.hoisted(() => () => {
  const state = { mode: null, payload: null, close: () => {}, load: () => Promise.resolve(), handleExternalChange: () => {}, openExport: () => {} };
  return Object.assign((sel: (s: unknown) => unknown) => sel(state), { getState: () => state, subscribe: () => () => {} });
});

vi.mock('../harness/PluginPanel', () => ({ PluginPanel: () => null }));
vi.mock('../harness/SkillPanel', () => ({ SkillPanel: () => null }));
vi.mock('../harness/McpPanel', () => ({ McpPanel: () => null }));
vi.mock('../harness/HookPanel', () => ({ HookPanel: () => <div data-testid="claude-hook-panel" /> }));
vi.mock('../harness/CodexHookPanel', () => ({ CodexHookPanel: () => <div data-testid="codex-hook-panel-stub" /> }));
vi.mock('../harness/CommandPanel', () => ({ CommandPanel: () => null }));
vi.mock('../harness/AgentPanel', () => ({ AgentPanel: () => null }));
vi.mock('../harness/OutputStylePanel', () => ({ OutputStylePanel: () => null }));
vi.mock('../harness/ClaudeMdPanel', () => ({ ClaudeMdPanel: () => null }));
vi.mock('../harness/SnippetPanel', () => ({ SnippetPanel: () => null }));
vi.mock('../harness/FavoritesPanel', () => ({ FavoritesPanel: () => null }));
vi.mock('../harness/ModeBanner', () => ({ ModeBanner: () => null }));
vi.mock('../harness/LintRulePreferencesDialog', () => ({ LintRulePreferencesDialog: () => null }));
vi.mock('../harness/SecretOnSharedDialog', () => ({ SecretOnSharedDialog: () => null }));
vi.mock('../harness/BundleEntryButton', () => ({ BundleEntryButton: () => null }));
vi.mock('../harness/BundleExportDialog', () => ({ BundleExportDialog: () => null }));
vi.mock('../harness/BundleImportDialog', () => ({ BundleImportDialog: () => null }));
vi.mock('../../../stores/harnessPluginStore', () => ({ useHarnessPluginStore: stubStore() }));
vi.mock('../../../stores/harnessSkillStore', () => ({ useHarnessSkillStore: stubStore() }));
vi.mock('../../../stores/harnessMcpStore', () => ({ useHarnessMcpStore: stubStore() }));
vi.mock('../../../stores/harnessHookStore', () => ({ useHarnessHookStore: stubStore() }));
vi.mock('../../../stores/harnessCommandStore', () => ({ useHarnessCommandStore: stubStore() }));
vi.mock('../../../stores/harnessAgentStore', () => ({ useHarnessAgentStore: stubStore() }));
vi.mock('../../../stores/harnessOutputStyleStore', () => ({ useHarnessOutputStyleStore: stubStore() }));
vi.mock('../../../stores/claudeMdStore', () => ({ useClaudeMdStore: stubStore() }));
vi.mock('../../../stores/snippetStore', () => ({ useSnippetStore: stubStore() }));
vi.mock('../../../stores/harnessShareScopeStore', () => ({ useHarnessShareScopeStore: stubStore() }));
vi.mock('../../../stores/harnessLintStore', () => ({ useHarnessLintStore: stubStore() }));
vi.mock('../../../stores/harnessBundleStore', () => ({ useHarnessBundleStore: stubStore() }));
vi.mock('../../../stores/secretOnSharedDialogStore', () => ({
  useSecretOnSharedDialogStore: stubStore(),
  deriveLocalSiblingPath: () => null,
}));
vi.mock('../../../stores/codexHookStore', () => ({
  useCodexHookStore: Object.assign(() => null, { getState: () => ({ load: codexLoad }) }),
}));
vi.mock('../../../services/socket', () => ({ getSocket: () => ({ emit: () => {}, on: () => {}, off: () => {} }) }));

import { HarnessWorkbenchSection } from '../HarnessWorkbenchSection';

describe('HarnessWorkbenchSection — hooks engine switch (Story BS-40)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('defaults to Claude Code — the existing hook panel, unchanged', () => {
    render(<HarnessWorkbenchSection projectSlug="slug" activeSubSection="hooks" />);

    expect(screen.getByTestId('claude-hook-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('codex-hook-panel-stub')).not.toBeInTheDocument();
    expect(screen.getByTestId('hook-engine-claude')).toHaveAttribute('aria-selected', 'true');
  });

  it('switching to Codex shows the Codex panel, and back', () => {
    render(<HarnessWorkbenchSection projectSlug="slug" activeSubSection="hooks" />);

    fireEvent.click(screen.getByTestId('hook-engine-codex'));
    expect(screen.getByTestId('codex-hook-panel-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('claude-hook-panel')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('hook-engine-claude'));
    expect(screen.getByTestId('claude-hook-panel')).toBeInTheDocument();
  });

  it('a deep link can open on the Codex side', () => {
    render(<HarnessWorkbenchSection projectSlug="slug" activeSubSection="hooks" initialHookEngine="codex" />);

    expect(screen.getByTestId('codex-hook-panel-stub')).toBeInTheDocument();
  });

  it('entering the workbench never reads Codex', () => {
    render(<HarnessWorkbenchSection projectSlug="slug" activeSubSection="plugins" />);

    expect(codexLoad).not.toHaveBeenCalled();
    expect(screen.queryByTestId('hook-engine-claude')).not.toBeInTheDocument();
  });
});
