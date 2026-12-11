/**
 * Guards the "break-all on token elements only" rule (RU-13.2 v2 verify10 #20).
 *
 * The Korean line-break rule (index.css, verify8 #20) sits in @layer base so an element's
 * own `break-all` wins — meant for paths, hashes and IDs. On an element that wraps a whole
 * sentence, label, spaced command or error message the utility beats it instead: Korean
 * splits between syllables again and English/commands split mid-word ("instal / l restic").
 * Such an element drops `break-all` (inherited `overflow-wrap: break-word` still breaks a
 * long token), or uses `[overflow-wrap:anywhere]` where a shrinking flex item would
 * otherwise widen to its longest token. jsdom does no layout, so this reads each site's
 * opening tag from source; real wrapping is checked by Z-layout.
 */

import { describe, it, expect } from 'vitest';
import claudeLoginFlow from '../components/ClaudeLoginFlow.tsx?raw';
import codexLoginFlow from '../components/CodexLoginFlow.tsx?raw';
import accountSettings from '../components/settings/AccountSettingsSection.tsx?raw';
import relocationDialog from '../components/ProjectRelocationDialog.tsx?raw';
import unfinishedBanner from '../components/UnfinishedRelocationBanner.tsx?raw';
import backupSettings from '../components/settings/BackupSettingsSection.tsx?raw';
import backupRestore from '../components/settings/BackupRestoreSection.tsx?raw';
import backupRun from '../components/settings/BackupRunSection.tsx?raw';
import backupCapacity from '../components/settings/BackupCapacitySection.tsx?raw';
import traceTree from '../components/scriptRunner/RunnerTraceTree.tsx?raw';
import restoreFailure from '../components/scriptRunner/RestoreFailurePanel.tsx?raw';
import claudeMdEditor from '../components/settings/harness/ClaudeMdEditor.tsx?raw';
import copySecretDialog from '../components/settings/harness/CopySecretConfirmDialog.tsx?raw';
import attachmentStorage from '../components/settings/AttachmentStoragePanel.tsx?raw';
import bundleImport from '../components/settings/harness/BundleImportDialog.tsx?raw';
import toolCard from '../components/ToolCard.tsx?raw';
import planApproval from '../components/PlanApproval.tsx?raw';
import toolPathDisplay from '../components/ToolPathDisplay.tsx?raw';
import messageBubble from '../components/MessageBubble.tsx?raw';
import confirmationCard from '../components/HumanConfirmationCard.tsx?raw';
import runnerInstancePage from '../pages/ProjectRunnerInstancePage.tsx?raw';
import reviewEvidence from '../components/overview/grovespec/GrovespecReviewEvidence.tsx?raw';
import codexHookPanel from '../components/settings/harness/CodexHookPanel.tsx?raw';
import outputStylePanel from '../components/settings/harness/OutputStylePanel.tsx?raw';
import codexHookApprove from '../components/settings/harness/CodexHookApproveDialog.tsx?raw';
import hookCopyWarning from '../components/settings/harness/HookCopyTypeWarningDialog.tsx?raw';

/** `none` = prose, drop break-all · `anywhere` = prose in a shrinking flex item · `token` = keep break-all */
type Expect = 'none' | 'anywhere' | 'token';

interface Site {
  name: string;
  src: string;
  /** Unique text inside the element's opening tag or right after it. */
  anchor: string;
  /** Start of the element's opening tag, searched backwards from the anchor. */
  open?: string;
  /** Character that ends the opening tag (`;` for a class constant). */
  end?: string;
  expect: Expect;
  /** Class constants the tag must not use (they carry break-all). */
  forbid?: string[];
}

const SITES: Site[] = [
  // RU-06.2
  { name: 'Claude login "open in browser" button', src: claudeLoginFlow, anchor: 'href={url}', open: '<a', expect: 'none' },
  { name: 'Codex login "open in browser" button', src: codexLoginFlow, anchor: 'href={url}', open: '<a', expect: 'none' },
  { name: 'account drift line (actual)', src: accountSettings, anchor: "{t('account.multiAccount.driftActual')}", open: '<p', expect: 'none' },
  { name: 'account drift line (ledger)', src: accountSettings, anchor: "{t('account.multiAccount.driftLedger')}", open: '<p', expect: 'none' },
  { name: 'account drift value (actual)', src: accountSettings, anchor: 'data-testid="account-drift-actual"', open: '<span', expect: 'token' },
  { name: 'account drift value (ledger)', src: accountSettings, anchor: 'data-testid="account-drift-ledger"', open: '<span', expect: 'token' },
  // RU-09.2.1
  { name: 'relocation step line', src: relocationDialog, anchor: "{t('relocation.progress.step'", open: '<p', expect: 'none' },
  { name: 'relocation long-step line (icon + text)', src: relocationDialog, anchor: '<Loader2 className="w-4 h-4 animate-spin flex-shrink-0"', open: '<p', expect: 'anywhere' },
  { name: 'relocation warning (icon + text)', src: relocationDialog, anchor: "relocation.warning.sourceDeleteFailed'", open: '<p key={i}', expect: 'anywhere' },
  { name: 'relocation recent move sentence', src: relocationDialog, anchor: "{t('relocation.recent', {", open: '<p', expect: 'none' },
  { name: 'relocation new path line', src: relocationDialog, anchor: 'data-testid="relocation-target"', open: '<p', expect: 'none' },
  { name: 'relocation new path value', src: relocationDialog, anchor: "{target || '—'}", open: '<span', expect: 'token' },
  { name: 'relocation result path', src: relocationDialog, anchor: '{run.result.toPath}</p>', open: '<p', expect: 'token' },
  { name: 'unfinished relocation banner (icon + text)', src: unfinishedBanner, anchor: "relocation.unfinished', { from", open: '<p', expect: 'anywhere' },
  // RU-13.5
  { name: 'backup load error', src: backupSettings, anchor: '{loadError}</p>', open: '<p', expect: 'anywhere' },
  { name: 'backup install command', src: backupSettings, anchor: '{binary?.setupCommands.install}\n', open: '<code', expect: 'none' },
  { name: 'backup binary install error', src: backupSettings, anchor: '{binaryInstallError.errorMessage}\n', open: '<p', expect: 'anywhere' },
  { name: 'backup connector install error', src: backupSettings, anchor: '{connectorInstallError.errorMessage}\n', open: '<p', expect: 'anywhere' },
  { name: 'backup host key confirmed sentence', src: backupSettings, anchor: 'data-testid="backup-nas-host-key"', open: '<span', expect: 'none' },
  { name: 'backup repository path line', src: backupSettings, anchor: "{t('backup.destination.repositoryPath')}:", open: '<p', expect: 'none' },
  { name: 'backup repository path value', src: backupSettings, anchor: '{settings.repositoryPath}</span>', open: '<span', expect: 'token' },
  { name: 'backup reconnect error', src: backupSettings, anchor: '{reconnectResult.errorMessage}\n', open: '<p', expect: 'anywhere' },
  { name: 'backup verify error', src: backupSettings, anchor: '{verify.errorMessage}</p>', open: '<p', expect: 'anywhere' },
  { name: 'backup resolved binary path', src: backupSettings, anchor: '{binary.resolvedPath}</dd>', open: '<dd', expect: 'token' },
  { name: 'backup snapshot list error', src: backupRestore, anchor: '{snapshotsError.errorMessage}\n', open: '<p', expect: 'anywhere' },
  { name: 'backup run entry (name + scope label)', src: backupRun, anchor: '{entry.name}\n', open: '<span', expect: 'anywhere' },
  { name: 'backup capacity error', src: backupCapacity, anchor: '{capacityError.errorMessage}\n', open: '<span', expect: 'none' },
  { name: 'backup maintenance command', src: backupCapacity, anchor: 'className="flex-1 font-mono text-[11px]', open: '<code', expect: 'anywhere' },
  // RU-15.2
  { name: 'runner trace child line', src: traceTree, anchor: "{t('runnerHub.trace.child'", open: '<span', expect: 'anywhere' },
  { name: 'runner restore failure row', src: restoreFailure, anchor: "{isTableRow ? t('runnerHub.restoreFailures.tableRow')", open: '<span', expect: 'anywhere' },
  { name: 'runner detail script name', src: runnerInstancePage, anchor: "{instance.scriptName ?? t('runnerHub.detail.adHoc')}", open: '<span', expect: 'anywhere' },
  // RU-11.x
  { name: 'CLAUDE.md create location box', src: claudeMdEditor, anchor: '-create-confirm-path`}', open: '<div', expect: 'none' },
  { name: 'copy secret line previews', src: copySecretDialog, anchor: '{lines.map(({ line, snippet })', open: '<ul', expect: 'anywhere' },
  { name: 'bundle import JSON error', src: bundleImport, anchor: '{detail.jsonError}</p>', open: '<p', expect: 'none' },
  { name: 'Codex hook problems list', src: codexHookPanel, anchor: 'data-testid="codex-hooks-problems"', open: '<ul', expect: 'none' },
  { name: 'output style current name', src: outputStylePanel, anchor: 'data-testid="output-style-effective"', open: '<span', expect: 'anywhere' },
  { name: 'output style card name', src: outputStylePanel, anchor: '{styleLabel(card.name)}</div>', open: '<div', expect: 'anywhere' },
  { name: 'Codex hook fact value cell', src: codexHookApprove, anchor: 'data-testid={testId}', open: '<dd', expect: 'none' },
  { name: 'Codex hook command to approve', src: codexHookApprove, anchor: "{hook.command ?? ''}", open: '<pre', expect: 'none' },
  { name: 'hook copy warning body', src: hookCopyWarning, anchor: '{body}\n', open: '<pre', expect: 'none' },
  // RU-13.2
  { name: 'attachment storage load error', src: attachmentStorage, anchor: '{loadError}</span>', open: '<span', expect: 'none' },
  // RU-03.2.x
  { name: 'produced image fallback label', src: toolCard, anchor: ">{img.name || t('tool.producedImage'", open: '<span', expect: 'anywhere' },
  { name: 'tool permission line', src: planApproval, anchor: '<span className="font-mono text-blue-600 dark:text-blue-400">{ap.tool}', open: '<span', expect: 'none' },
  { name: 'todo item', src: toolCard, anchor: '{item.content}', open: '<span', expect: 'none' },
  { name: 'expanded tool info', src: toolPathDisplay, anchor: '{isExpanded ? displayInfo : collapsedText}', open: '<span', expect: 'anywhere' },
  { name: 'tool extra param line', src: toolPathDisplay, anchor: '<span className="font-medium">{p.label}', open: '<div', expect: 'anywhere' },
  { name: 'attachment bubble fallback label', src: messageBubble, anchor: '{img.name || t(img.mimeType', open: '<span', expect: 'anywhere' },
  { name: 'confirmation card links', src: confirmationCard, anchor: " = 'font-medium text-blue-600", open: 'const linkClass', end: ';', expect: 'none' },
  { name: 'confirmation tool argument value', src: confirmationCard, anchor: '{item.value}</code>', open: '<code', expect: 'none' },
  // RU-04.2.1
  { name: 'GroveSpec current HEAD sentence', src: reviewEvidence, anchor: "{t(k('currentHead')", open: '<p', expect: 'none', forbid: ['MONO'] },
  { name: 'GroveSpec scope header sentence', src: reviewEvidence, anchor: "{t(k('scopeHeader')", open: '<p', expect: 'none', forbid: ['MONO'] },
  { name: 'GroveSpec last test command', src: reviewEvidence, anchor: '{lt.command}', open: '<span', expect: 'none', forbid: ['MONO'] },
];

const normalize = (s: string) => s.replace(/\r\n/g, '\n');

function openingTag(site: Site): string {
  const src = normalize(site.src);
  const idx = src.indexOf(site.anchor);
  expect(idx, `anchor not found: ${site.anchor}`).toBeGreaterThanOrEqual(0);
  expect(src.indexOf(site.anchor, idx + 1), `anchor not unique: ${site.anchor}`).toBe(-1);
  const start = src.lastIndexOf(site.open ?? '<', idx - 1);
  expect(start, `tag start not found before: ${site.anchor}`).toBeGreaterThanOrEqual(0);
  return src.slice(start, src.indexOf(site.end ?? '>', start) + 1);
}

describe('break-all stays on token elements only', () => {
  it.each(SITES.map((s) => [s.name, s] as const))('%s', (_name, site) => {
    const tag = openingTag(site);
    if (site.expect === 'token') {
      expect(tag).toContain('break-all');
      return;
    }
    expect(tag).not.toContain('break-all');
    for (const name of site.forbid ?? []) expect(tag).not.toMatch(new RegExp(`\\b${name}\\b`));
    if (site.expect === 'anywhere') expect(tag).toContain('[overflow-wrap:anywhere]');
  });

  // A grid with no column template below `sm` gets one implicit `auto` track, which grows to
  // its items' min-content — once a sentence drops `break-all`, a token in it (the host key
  // fingerprint) widens the form past a phone screen. `grid-cols-1` is `minmax(0, 1fr)`.
  it.each([
    ['S3', 'endpoint'],
    ['NAS', 'nasProtocol'],
  ])('backup %s form grid gives phones a shrinkable column', (_name, firstLabelKey) => {
    const formGrid = new RegExp(
      `<div className="([^"]*)"[^>]*>\\s*<label className="block">\\s*<span className=\\{labelClass\\}>\\{t\\('backup\\.destination\\.${firstLabelKey}'\\)`,
    );
    const classes = normalize(backupSettings).match(formGrid)?.[1];
    expect(classes, `form grid not found before ${firstLabelKey}`).toContain('sm:grid-cols-2');
    expect(classes!.split(' ')).toContain('grid-cols-1');
  });

  it('states the rule next to the Korean line-break rule', async () => {
    const css = (await import('../index.css?raw')).default;
    expect(css).toMatch(/break-all goes on token elements only/);
  });
});
