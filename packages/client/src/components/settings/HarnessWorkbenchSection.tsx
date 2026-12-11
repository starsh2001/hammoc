/**
 * Story 28.1: Harness Workbench section container.
 *
 * Lives inside the project settings tab. Story 28.1 ships a single sub-panel
 * ("Plugins"); later stories (28.2–28.6) will slot Skills, MCP, Hooks,
 * Commands and Agents panels into the same nav. Keeping the nav + router
 * component separate from the individual panels lets each panel stay
 * single-responsibility.
 */

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PluginPanel } from './harness/PluginPanel';
import { SkillPanel } from './harness/SkillPanel';
import { McpPanel } from './harness/McpPanel';
import { HookPanel } from './harness/HookPanel';
import { CodexHookPanel } from './harness/CodexHookPanel';
import { CommandPanel } from './harness/CommandPanel';
import { AgentPanel } from './harness/AgentPanel';
import { OutputStylePanel } from './harness/OutputStylePanel';
import { TranscriptRetentionPanel } from './harness/TranscriptRetentionPanel';
import { ClaudeMdPanel } from './harness/ClaudeMdPanel';
import { SnippetPanel } from './harness/SnippetPanel';
import { FavoritesPanel } from './harness/FavoritesPanel';
import { ModeBanner } from './harness/ModeBanner';
import { LintRulePreferencesDialog } from './harness/LintRulePreferencesDialog';
import type { LintCardDomain } from '@hammoc/shared';
import { useHarnessPluginStore } from '../../stores/harnessPluginStore';
import { useHarnessSkillStore } from '../../stores/harnessSkillStore';
import { useHarnessMcpStore } from '../../stores/harnessMcpStore';
import { useHarnessHookStore } from '../../stores/harnessHookStore';
import { useHarnessCommandStore } from '../../stores/harnessCommandStore';
import { useHarnessAgentStore } from '../../stores/harnessAgentStore';
import { useHarnessOutputStyleStore } from '../../stores/harnessOutputStyleStore';
import { useClaudeMdStore } from '../../stores/claudeMdStore';
import { useSnippetStore } from '../../stores/snippetStore';
import { useHarnessShareScopeStore } from '../../stores/harnessShareScopeStore';
import { useHarnessLintStore } from '../../stores/harnessLintStore';
import { getSocket } from '../../services/socket';
import type { HarnessExternalChangeEvent } from '@hammoc/shared';
import { useSecretOnSharedDialogStore } from '../../stores/secretOnSharedDialogStore';
import { useTextExpansionStore } from '../../stores/textExpansionStore';
import { describeSecretGuidance } from '../../services/secretOnSharedRouter';
import { SecretOnSharedDialog } from './harness/SecretOnSharedDialog';
import { BundleEntryButton } from './harness/BundleEntryButton';
import { BundleExportDialog } from './harness/BundleExportDialog';
import { BundleImportDialog } from './harness/BundleImportDialog';
import { useHarnessBundleStore } from '../../stores/harnessBundleStore';

export type HarnessSubSection =
  | 'plugins'
  | 'skills'
  | 'mcps'
  | 'hooks'
  | 'commands'
  | 'agents'
  | 'outputStyles'
  | 'transcripts'
  | 'claudeMd'
  | 'snippets'
  | 'favorites';

export const HARNESS_SUB_SECTIONS: readonly HarnessSubSection[] = [
  'plugins',
  'skills',
  'mcps',
  'hooks',
  'commands',
  'agents',
  'outputStyles',
  'transcripts',
  'claudeMd',
  'snippets',
  'favorites',
] as const;

export type HookEngine = 'claude' | 'codex';

interface Props {
  projectSlug: string;
  activeSubSection: HarnessSubSection;
  /** Which engine the hooks sub-section opens on (Story BS-40 deep link). Default Claude. */
  initialHookEngine?: HookEngine;
}

export const LINT_DOMAIN_BY_SECTION: Partial<Record<HarnessSubSection, LintCardDomain>> = {
  skills: 'skill',
  mcps: 'mcp',
  hooks: 'hook',
  commands: 'command',
  agents: 'agent',
};

export function HarnessWorkbenchSection({ projectSlug, activeSubSection, initialHookEngine = 'claude' }: Props) {
  const { t } = useTranslation('settings');
  const [lintPrefsOpen, setLintPrefsOpen] = useState(false);
  // Story BS-40: the hooks sub-section shows one engine at a time. The Codex
  // side is read on demand (it starts a Codex app-server), so it is not in the
  // prefetch below.
  const [hookEngine, setHookEngine] = useState<HookEngine>(initialHookEngine);
  useEffect(() => setHookEngine(initialHookEngine), [initialHookEngine]);
  const shareMode = useHarnessShareScopeStore((s) => s.mode);
  const secretDialogPayload = useSecretOnSharedDialogStore((s) => s.payload);
  const closeSecretDialog = useSecretOnSharedDialogStore((s) => s.close);
  // RU-11.3 v2 verify15 new-A: a save refused from the fullscreen expansion
  // (command / agent body or Raw) opens its dialog here, under the expansion
  // that still covers the screen. Close the expansion so the dialog, the
  // re-read replaced body and the editor's notices all show in the editor
  // modal. Nothing is lost — the expansion forwarded every keystroke to the
  // host editor's draft.
  useEffect(() => {
    if (secretDialogPayload && useTextExpansionStore.getState().isOpen) {
      useTextExpansionStore.getState().close();
    }
  }, [secretDialogPayload]);

  // Prefetch every sub-section's data in parallel as soon as the user enters
  // the workbench, so switching between sub-sections feels instant. Each
  // store's load() is stale-while-revalidate (the panel components also call
  // load() on mount, but a warm cache means no skeleton flash).
  useEffect(() => {
    void useHarnessPluginStore.getState().load(projectSlug);
    void useHarnessSkillStore.getState().load(projectSlug);
    void useHarnessMcpStore.getState().load(projectSlug);
    void useHarnessHookStore.getState().load(projectSlug);
    void useHarnessCommandStore.getState().load(projectSlug);
    void useHarnessAgentStore.getState().load(projectSlug);
    // Story BS-27: output style cards + engine-reported active style.
    void useHarnessOutputStyleStore.getState().load(projectSlug);
    // Story 29.1: prefetch both CLAUDE.md columns in parallel.
    void useClaudeMdStore.getState().load('user');
    void useClaudeMdStore.getState().load('project', projectSlug);
    // Story 29.2: prefetch the snippet card grid for the active project.
    void useSnippetStore.getState().load(projectSlug);
    // Story 30.1: prefetch the project's share-scope verdicts (drives the
    // ShareBadge on every panel + the ModeBanner above the nav).
    void useHarnessShareScopeStore.getState().load(projectSlug);
    // Story 30.2: prefetch the lint issues (drives the count badges on the
    // sub-section nav + the inline marker on every card header).
    void useHarnessLintStore.getState().load(projectSlug);
  }, [projectSlug]);

  // Story 30.1 (AC2): subscribe to harness:external-change at the workbench
  // level so a single watcher event reaches the share-scope store. Sub-panels
  // already manage their own subscriptions for their own data; the Mode
  // verdict is workbench-wide, so it lives here.
  useEffect(() => {
    const socket = getSocket();
    socket.emit('harness:subscribe', { scope: 'project', projectSlug });
    const handler = (payload: HarnessExternalChangeEvent) => {
      useHarnessShareScopeStore.getState().handleExternalChange(payload, projectSlug);
      useHarnessLintStore.getState().handleExternalChange(payload, projectSlug);
    };
    socket.on('harness:external-change', handler);
    return () => {
      socket.off('harness:external-change', handler);
      socket.emit('harness:unsubscribe', { scope: 'project', projectSlug });
    };
  }, [projectSlug]);

  // RU-11.3 v2 #2: a save made in a workbench editor is the server's own write —
  // the watcher drops it, so no external-change event re-runs the lint. Every
  // save (and toggle, copy, delete) re-reads its card list, so a list that
  // changes once loaded re-runs the lint as an outside change would.
  useEffect(() => {
    const schedule = () => useHarnessLintStore.getState().scheduleReload(projectSlug);
    const reloaded = (
      s: { isLoading: boolean; lastProjectSlug?: string },
      prev: { isLoading: boolean },
      changed: boolean,
    ) => changed && !prev.isLoading && !s.isLoading && s.lastProjectSlug === projectSlug;
    const unsubscribers = [
      useHarnessSkillStore.subscribe((s, p) => { if (reloaded(s, p, s.cards !== p.cards)) schedule(); }),
      useHarnessMcpStore.subscribe((s, p) => { if (reloaded(s, p, s.cards !== p.cards)) schedule(); }),
      useHarnessHookStore.subscribe((s, p) => { if (reloaded(s, p, s.cardsByEvent !== p.cardsByEvent)) schedule(); }),
      useHarnessCommandStore.subscribe((s, p) => { if (reloaded(s, p, s.cards !== p.cards)) schedule(); }),
      useHarnessAgentStore.subscribe((s, p) => { if (reloaded(s, p, s.cards !== p.cards)) schedule(); }),
    ];
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
  }, [projectSlug]);

  return (
    <div className="flex flex-col gap-3">
      {/* Story 30.1 (AC3.b): Mode banner sits above the sub-section nav so
          the verdict is workbench-wide and not duplicated per panel. */}
      {/* Story 30.6 — Mode B 에서 Export CTA 활성 (Story 30.4 인계 종결).
          The CTA opens the BundleExportDialog mounted below this tree. */}
      <ModeBanner
        mode={shareMode}
        onExportClick={() => void useHarnessBundleStore.getState().openExport(projectSlug)}
      />
      {/* Story 30.2 (AC4.a) / Story 30.6 (AC8.b): "lint 규칙" + "번들" entry
          points sit above the sub-section nav as a workbench-wide meta line —
          siblings inside the same flex-end wrap container so they share the
          mobile wrap slot. */}
      <div className="flex justify-end gap-2 flex-wrap">
        <button
          type="button"
          onClick={() => setLintPrefsOpen(true)}
          data-testid="lint-rule-prefs-trigger"
          className="px-2.5 py-1 text-xs rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700"
        >
          {t('harness.tools.lint.preferences.title')}
        </button>
        <BundleEntryButton projectSlug={projectSlug} />
      </div>
    {activeSubSection === 'plugins' && <PluginPanel projectSlug={projectSlug} />}
    {activeSubSection === 'skills' && (
      <SkillPanel
        projectSlug={projectSlug}
        onOpenLintPreferences={() => setLintPrefsOpen(true)}
      />
    )}
    {activeSubSection === 'mcps' && (
      <McpPanel
        projectSlug={projectSlug}
        onOpenLintPreferences={() => setLintPrefsOpen(true)}
      />
    )}
    {activeSubSection === 'hooks' && (
      <div className="flex flex-col gap-3 min-w-0">
        <div
          role="tablist"
          aria-label={t('harness.hook.engineSwitch.label')}
          className="inline-flex self-start rounded-md border border-gray-300 dark:border-gray-700 overflow-hidden"
        >
          {(['claude', 'codex'] as const).map((engine) => (
            <button
              key={engine}
              type="button"
              role="tab"
              aria-selected={hookEngine === engine}
              data-testid={`hook-engine-${engine}`}
              onClick={() => setHookEngine(engine)}
              className={
                'px-3 py-1 text-xs '
                + (hookEngine === engine
                  ? 'bg-blue-600 text-white font-medium'
                  : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700')
              }
            >
              {t(`harness.hook.engineSwitch.${engine}`)}
            </button>
          ))}
        </div>
        {hookEngine === 'claude' ? (
          <HookPanel
            projectSlug={projectSlug}
            onOpenLintPreferences={() => setLintPrefsOpen(true)}
          />
        ) : (
          <CodexHookPanel projectSlug={projectSlug} />
        )}
      </div>
    )}
    {activeSubSection === 'commands' && (
      <CommandPanel
        projectSlug={projectSlug}
        onOpenLintPreferences={() => setLintPrefsOpen(true)}
      />
    )}
    {activeSubSection === 'agents' && (
      <AgentPanel
        projectSlug={projectSlug}
        onOpenLintPreferences={() => setLintPrefsOpen(true)}
      />
    )}
    {activeSubSection === 'outputStyles' && <OutputStylePanel projectSlug={projectSlug} />}
    {activeSubSection === 'transcripts' && <TranscriptRetentionPanel projectSlug={projectSlug} />}
    {activeSubSection === 'claudeMd' && <ClaudeMdPanel projectSlug={projectSlug} />}
    {activeSubSection === 'snippets' && <SnippetPanel projectSlug={projectSlug} />}
    {activeSubSection === 'favorites' && <FavoritesPanel projectSlug={projectSlug} />}
    <LintRulePreferencesDialog open={lintPrefsOpen} onClose={() => setLintPrefsOpen(false)} />
    {/* Story 30.6 — Bundle dialogs mount once per workbench. Open/close state
        is owned by harnessBundleStore so dialog lifecycle stays inside the
        store rather than threading through props. */}
    <BundleExportDialog projectSlug={projectSlug} />
    <BundleImportDialog projectSlug={projectSlug} />
    {secretDialogPayload && (
      <SecretOnSharedDialog
        targetPath={secretDialogPayload.targetPath}
        {...describeSecretGuidance(secretDialogPayload.origin, secretDialogPayload)}
        secretLocations={secretDialogPayload.secretLocations}
        actionLabelKey={secretDialogPayload.actionLabelKey}
        consequenceKey={secretDialogPayload.consequenceKey}
        onMoveToLocal={() => {
          secretDialogPayload.onMoveToLocal();
          closeSecretDialog();
        }}
        onMarkNotSecret={() => {
          secretDialogPayload.onMarkNotSecret();
          closeSecretDialog();
        }}
        onCancel={closeSecretDialog}
      />
    )}
    </div>
  );
}
