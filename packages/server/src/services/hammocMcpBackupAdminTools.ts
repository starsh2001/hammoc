/**
 * Story 61.9: Hammoc MCP backup additions — what the backup settings screen does beyond the
 * setup flow BS-39's seven tools cover: list the repository's snapshots, compare two, show the
 * manual maintenance procedure, change what the next round includes, measure the repository
 * size now, set the size guidance threshold, cancel a running backup / restore, acknowledge a
 * mass-deletion alert, find the restic binary again, disconnect the destination (R5 — RU-13.4 v2
 * #29) — and set or clear its manual path (R4,
 * the `settings` bundle: an executable Hammoc runs with the repository secrets in its
 * environment).
 *
 * Every tool registers through the grade gate (registerGradedTool — Story 61.1) and is global
 * (no project). The calls are the ones the backup REST controller makes (the shared
 * services/backupAdminService functions and the backup services), with the same input checks
 * and the same graceful outcomes. Restoring, reconnecting and the repository password stay the
 * person's (decision 3); there is no maintenance-command execution anywhere in Hammoc.
 *
 * Deps are injectable so unit tests cover every handler judgment with fakes; production defaults
 * dereference service bindings ONLY inside function bodies (40.3/40.4 cyclic-import discipline).
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
  BackupCapacityRefreshResponse,
  BackupMaintenanceGuidanceResponse,
  BackupRunState,
  BackupSettingsSummary,
  BackupSnapshotDiffResponse,
  BackupSnapshotsResponse,
  BackupTargetsRequest,
  BackupTargetsResponse,
  BackupVerifyFailureReason,
} from '@hammoc/shared';
import { mcpToolError, toolResult } from '../utils/mcpToolPolicy.js';
import { GradeTargetError, registerGradedTool, type GradeGateDeps } from './hammocMcpGradeGate.js';
import {
  BACKUP_SNAPSHOT_ID_PATTERN,
  applyBackupTargets,
  diffSnapshots,
  listSnapshotSummaries,
  readMaintenanceGuidance,
  refreshBackupCapacity,
  rescanBackupBinary,
  setManualBinaryPath,
  type BackupBinaryEnvelope,
} from './backupAdminService.js';
import { backupSettingsService } from './backupSettingsService.js';
import { disconnectBackupDestination } from './backupSetupService.js';
import { backupRunService } from './backupRunService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('hammocMcpBackupAdmin');

export const HAMMOC_BACKUP_BINARY_PATH_TOOL = 'hammoc_backup_binary_path';
export const HAMMOC_BACKUP_SNAPSHOTS_TOOL = 'hammoc_backup_snapshots';
export const HAMMOC_BACKUP_SNAPSHOT_DIFF_TOOL = 'hammoc_backup_snapshot_diff';
export const HAMMOC_BACKUP_MAINTENANCE_GUIDANCE_TOOL = 'hammoc_backup_maintenance_guidance';
export const HAMMOC_BACKUP_TARGETS_UPDATE_TOOL = 'hammoc_backup_targets_update';
export const HAMMOC_BACKUP_CAPACITY_REFRESH_TOOL = 'hammoc_backup_capacity_refresh';
export const HAMMOC_BACKUP_CAPACITY_THRESHOLD_TOOL = 'hammoc_backup_capacity_threshold';
export const HAMMOC_BACKUP_CANCEL_TOOL = 'hammoc_backup_cancel';
export const HAMMOC_BACKUP_LOSS_ALERT_ACK_TOOL = 'hammoc_backup_loss_alert_ack';
export const HAMMOC_BACKUP_BINARY_RESCAN_TOOL = 'hammoc_backup_binary_rescan';
export const HAMMOC_BACKUP_DISCONNECT_TOOL = 'hammoc_backup_disconnect';

/** Bounds of what the backup additions return (hard constraint 8). */
export const BACKUP_ADMIN_TOOL_LIMITS = {
  /** Snapshot rows (newest first) — snapshots are never deleted, so the list grows each round. */
  snapshotRows: 50,
  /** Recorded backup paths per snapshot row. */
  pathsPerSnapshot: 20,
  /** Characters of an error summary relayed to the model. */
  errorChars: 500,
} as const;

/** Injectable dependencies (production defaults = the real modules, resolved at call time). */
export interface BackupAdminToolDeps {
  setBinaryPath(path: string | null): Promise<BackupBinaryEnvelope>;
  rescanBinary(): Promise<BackupBinaryEnvelope>;
  listSnapshots(): Promise<BackupSnapshotsResponse>;
  /** The secret-free settings summary (the current mass-deletion alert rides on it). */
  readSummary(): Promise<BackupSettingsSummary>;
  diffSnapshots(fromId: string, toId: string): Promise<BackupSnapshotDiffResponse>;
  maintenanceGuidance(): Promise<BackupMaintenanceGuidanceResponse>;
  setTargets(input: BackupTargetsRequest): Promise<BackupTargetsResponse>;
  refreshCapacity(): Promise<BackupCapacityRefreshResponse>;
  setCapacityThreshold(warnBytes: number | null): Promise<BackupSettingsSummary>;
  cancelRun(): BackupRunState;
  acknowledgeLossAlert(fromId: string, toId: string): Promise<{ summary: BackupSettingsSummary; ignored?: true }>;
  /** RU-13.4 v2 #29: forget the destination and its secrets (the repository is not touched). */
  disconnect(): Promise<BackupSettingsSummary>;
}

function defaultDeps(): BackupAdminToolDeps {
  // Cyclic-import discipline: dereference bindings only when invoked.
  return {
    setBinaryPath: (p) => setManualBinaryPath(p),
    rescanBinary: () => rescanBackupBinary(),
    listSnapshots: () => listSnapshotSummaries(),
    readSummary: () => backupSettingsService.getSummary(),
    diffSnapshots: (from, to) => diffSnapshots(from, to),
    maintenanceGuidance: () => readMaintenanceGuidance(),
    setTargets: (input) => applyBackupTargets(input),
    refreshCapacity: () => refreshBackupCapacity(),
    setCapacityThreshold: (warnBytes) => backupSettingsService.setCapacityThreshold(warnBytes),
    cancelRun: () => backupRunService.cancel(),
    acknowledgeLossAlert: (fromId, toId) => backupSettingsService.acknowledgeLossAlert(fromId, toId),
    disconnect: () => disconnectBackupDestination(),
  };
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────

function cutText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function errText(err: unknown): string {
  return cutText(err instanceof Error ? err.message : String(err), BACKUP_ADMIN_TOOL_LIMITS.errorChars);
}

const snapshotId = z.string().regex(BACKUP_SNAPSHOT_ID_PATTERN).describe(`Snapshot id (8–64 hex) from ${HAMMOC_BACKUP_SNAPSHOTS_TOOL}.`);

/** Why a repository round-trip failed, with the next step. */
function failureText(reason: string | undefined, errorMessage: string | undefined): string {
  // A full Record, not Partial: a new failure reason must come with its next step or this fails to compile.
  const hint: Record<BackupVerifyFailureReason | 'not-ready', string> = {
    'not-ready': 'backup is not set up yet — see hammoc_backup_status',
    'binary-missing': 'the backup engine (restic) is not installed — hammoc_backup_install',
    'version-unsupported': 'the installed restic is too old — hammoc_backup_install',
    'connector-missing': 'the network-storage connector is not installed — hammoc_backup_install { component: "connector" }',
    'credentials-rejected':
      'the storage refused the password or keys — a person re-enters them (hammoc_backup_request_input { kind: "storage-credentials" }, or Settings › Backup)',
    'bucket-missing': "the bucket does not exist — a person creates it in the storage provider's console, then try again",
    network: 'the storage could not be reached (or the round-trip timed out) — check that it is on and reachable, then try again',
    'permission-denied': 'the account may not use that folder — a person grants the permission on the storage, or picks another destination',
    'repo-locked': 'another backup process holds the repository lock — wait a few minutes',
    'host-key-mismatch':
      'the server answering at this address is not the one confirmed — save the destination again to re-confirm its fingerprint (hammoc_backup_set_destination)',
    'repository-missing':
      'the backup repository that was here is not there now — a person checks that the disk or network share is connected, then try again',
    'gdrive-signed-out':
      'the Google sign-in was revoked or expired — a person signs in again (hammoc_backup_request_input { kind: "google-drive" }, or Settings › Backup)',
    unknown: 'unknown',
  };
  const why = (reason && hint[reason as BackupVerifyFailureReason]) ?? reason ?? 'unknown';
  return `${why}${errorMessage ? ` (${cutText(errorMessage, BACKUP_ADMIN_TOOL_LIMITS.errorChars)})` : ''}`;
}

function binaryView(env: BackupBinaryEnvelope) {
  return {
    binary: {
      installed: env.binary.installed,
      ...(env.binary.resolvedPath ? { resolvedPath: env.binary.resolvedPath } : {}),
      ...(env.binary.version ? { version: env.binary.version } : {}),
      ...(env.binary.versionSupported !== undefined ? { versionSupported: env.binary.versionSupported } : {}),
      minVersion: env.binary.minVersion,
      manualPath: env.binary.manualPath === true,
    },
    manualResticPath: env.settings.manualResticPath ?? null,
    ready: env.ready,
  };
}

function runView(run: BackupRunState) {
  return {
    status: run.status,
    operation: run.operation ?? 'backup',
    ...(run.trigger ? { trigger: run.trigger } : {}),
    ...(run.startedAt ? { startedAt: new Date(run.startedAt).toISOString() } : {}),
    ...(run.progress?.percentDone !== undefined ? { percentDone: Math.round(run.progress.percentDone * 100) } : {}),
  };
}

// ── Registrar ────────────────────────────────────────────────────────────────────────────

/**
 * Register the Story 61.9 backup additions on an McpServer. Called per MCP session by
 * `hammocMcpService.buildServer()` (the bundle-guarded server — the binary path is the
 * `settings` bundle's, the other ten the `backup` bundle's). `gateDeps` overrides the grade
 * gate's deps in unit tests.
 */
export function registerBackupAdminTools(server: McpServer, deps: BackupAdminToolDeps = defaultDeps(), gateDeps?: GradeGateDeps): void {
  const L = BACKUP_ADMIN_TOOL_LIMITS;

  // ── R4: hammoc_backup_binary_path ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BACKUP_BINARY_PATH_TOOL,
      grade: 'R4',
      title: 'Set the restic executable Hammoc runs for backups',
      description:
        "Set the manual path of the restic executable Hammoc runs for backups, as the backup settings' manual path " +
        'does — or clear it (`null` or "") to go back to the managed install / PATH. Saving runs `<path> version` at ' +
        'once and every later backup runs that file with the repository secrets in its environment, so setting or ' +
        'clearing it is allowed only from a Bypass session; a confirmation card asks a person from any other session — do not send it again while that card is open. Returns ' +
        'the saved value and the binary it now resolves to (path, version). To just look again without a path use ' +
        `${HAMMOC_BACKUP_BINARY_RESCAN_TOOL}; to install restic use hammoc_backup_install.`,
      inputSchema: { path: z.string().nullable().describe('Absolute path to the restic executable; null or "" = automatic.') },
      annotations: { openWorldHint: false },
      target: () => ({ global: true }),
      screen: 'backup',
    },
    async (args) => {
      const value = args.path && args.path.length > 0 ? args.path : null;
      let env: BackupBinaryEnvelope;
      try {
        env = await deps.setBinaryPath(value);
      } catch (err) {
        return mcpToolError(`Could not save the restic path: ${errText(err)}`);
      }
      log.info(`MCP backup_binary_path: ${value === null ? 'cleared' : 'set'}, installed=${env.binary.installed}`);
      return toolResult(
        `${value === null ? 'Cleared the manual restic path' : 'Saved the manual restic path'} — restic ${env.binary.installed ? `resolves to ${env.binary.resolvedPath ?? '?'}` : 'is not found'}.`,
        binaryView(env),
      );
    },
    gateDeps,
  );

  // ── R2: hammoc_backup_binary_rescan ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BACKUP_BINARY_RESCAN_TOOL,
      grade: 'R2',
      title: 'Look for the restic executable again',
      description:
        "Look for the restic executable again now, as the backup settings' rescan button does (instead of waiting for " +
        'the cached miss to expire) — e.g. after restic was installed outside Hammoc. The saved manual path is not ' +
        'changed. A Codex session needs the danger-full-access sandbox. Returns what it resolves to.',
      inputSchema: {},
      annotations: { openWorldHint: false },
      target: () => ({ global: true }),
      screen: 'backup',
    },
    async () => {
      let env: BackupBinaryEnvelope;
      try {
        env = await deps.rescanBinary();
      } catch (err) {
        return mcpToolError(`Could not look for restic again: ${errText(err)}`);
      }
      return toolResult(env.binary.installed ? `restic resolves to ${env.binary.resolvedPath ?? '?'}.` : 'restic is still not found.', binaryView(env));
    },
    gateDeps,
  );

  // ── R1: hammoc_backup_snapshots ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BACKUP_SNAPSHOTS_TOOL,
      grade: 'R1',
      title: 'List the backup snapshots',
      description:
        "List the backup repository's snapshots, newest first, as the restore section does: id, short id, time (epoch " +
        "ms), whether another machine wrote it (`foreign` — it cannot be restored here), the recorded backup paths, size " +
        'and file count — and `lossAlert`, the unacknowledged mass-deletion alert between two of them, if any. A remote ' +
        `round-trip (up to 60 s). Compare two with ${HAMMOC_BACKUP_SNAPSHOT_DIFF_TOOL}. ` +
        "Restoring is the person's, in the backup settings.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
      target: () => ({}),
    },
    async () => {
      let res: BackupSnapshotsResponse;
      let summary: BackupSettingsSummary;
      try {
        [res, summary] = await Promise.all([deps.listSnapshots(), deps.readSummary()]);
      } catch (err) {
        return mcpToolError(`Could not list the snapshots: ${errText(err)}`);
      }
      if (!res.ok) return mcpToolError(`The snapshots could not be listed: ${failureText(res.reason, res.errorMessage)}.`);
      const all = res.snapshots ?? [];
      const snapshots = all.slice(0, L.snapshotRows).map((s) => ({
        ...s,
        paths: s.paths.slice(0, L.pathsPerSnapshot),
        ...(s.paths.length > L.pathsPerSnapshot ? { pathsTruncated: true, pathCount: s.paths.length } : {}),
      }));
      return toolResult(`${snapshots.length} of ${all.length} snapshot(s), newest first.`, {
        snapshots,
        total: all.length,
        truncated: all.length > snapshots.length,
        ...(summary.lossAlert && !summary.lossAlert.acknowledged ? { lossAlert: summary.lossAlert } : {}),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_backup_snapshot_diff ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BACKUP_SNAPSHOT_DIFF_TOOL,
      grade: 'R1',
      title: 'Compare two backup snapshots',
      description:
        'Compare two snapshots as the restore section does: exhaustive counts of added / removed / changed files and a ' +
        `capped list of the changed paths (\`entriesTruncated\` says the list was cut). Ids come from ${HAMMOC_BACKUP_SNAPSHOTS_TOOL}. ` +
        'A remote round-trip (up to 120 s).',
      inputSchema: { from: snapshotId, to: snapshotId },
      annotations: { readOnlyHint: true, openWorldHint: true },
      target: () => ({}),
    },
    async (args) => {
      let res: BackupSnapshotDiffResponse;
      try {
        res = await deps.diffSnapshots(args.from, args.to);
      } catch (err) {
        return mcpToolError(`Could not compare the snapshots: ${errText(err)}`);
      }
      if (!res.ok || !res.diff) return mcpToolError(`The snapshots could not be compared: ${failureText(res.reason, res.errorMessage)}.`);
      const d = res.diff;
      return toolResult(`${d.added} added, ${d.removed} removed, ${d.changed} changed between ${d.fromId} and ${d.toId}.`, { diff: d });
    },
    gateDeps,
  );

  // ── R1: hammoc_backup_maintenance_guidance ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BACKUP_MAINTENANCE_GUIDANCE_TOOL,
      grade: 'R1',
      title: 'Show the manual backup maintenance procedure',
      description:
        'Show the manual maintenance procedure the backup settings show (removing old snapshots, freeing space, clearing ' +
        'a stale lock): the repository it applies to and each step with its copyable commands. The repository password ' +
        "appears only as a `<password>` placeholder. A person runs these by hand — Hammoc never runs a cleanup command.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async () => {
      let res: BackupMaintenanceGuidanceResponse;
      try {
        res = await deps.maintenanceGuidance();
      } catch (err) {
        return mcpToolError(`Could not build the maintenance procedure: ${errText(err)}`);
      }
      if (!res.ok || !res.guidance) return mcpToolError('There is no backup destination yet, so there is nothing to maintain — see hammoc_backup_status.');
      return toolResult('The manual maintenance procedure — a person runs these steps by hand; Hammoc does not run cleanup commands.', {
        guidance: res.guidance,
      });
    },
    gateDeps,
  );

  // ── R2: hammoc_backup_targets_update ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BACKUP_TARGETS_UPDATE_TOOL,
      grade: 'R2',
      title: 'Change what the next backup includes',
      description:
        "Change what the next backup round includes, as the backup settings' targets section does: " +
        '`includeFileHistory` — also back up Claude\'s file-history folder (large; off by default); `classification` — ' +
        "decide one unclassified top-level entry of Hammoc's config folders (`scope: 'global'` = ~/.hammoc, " +
        "`'project'` = every project's .hammoc): `include`, `ignore`, or `null` to withdraw the decision. Entries the " +
        'code protects (secrets, excluded files) cannot be included. Applies from the next round. A Codex session ' +
        'needs the danger-full-access sandbox.',
      inputSchema: {
        includeFileHistory: z.boolean().optional(),
        classification: z
          .object({
            scope: z.enum(['global', 'project']),
            name: z.string(),
            decision: z.enum(['include', 'ignore']).nullable(),
          })
          .optional(),
      },
      annotations: { openWorldHint: false },
      target: () => ({ global: true }),
      screen: 'backup',
    },
    async (args) => {
      if (args.includeFileHistory === undefined && !args.classification) {
        return mcpToolError('Nothing to change — give `includeFileHistory` and / or `classification`.');
      }
      let res: BackupTargetsResponse;
      try {
        res = await deps.setTargets({
          ...(args.includeFileHistory !== undefined ? { includeFileHistory: args.includeFileHistory } : {}),
          ...(args.classification ? { classification: args.classification } : {}),
        });
      } catch (err) {
        return mcpToolError(`Could not save the backup targets: ${errText(err)}`);
      }
      const saved = args.includeFileHistory !== undefined ? ` includeFileHistory was saved (${res.settings.includeFileHistory}).` : '';
      if (res.rejected) {
        const c = args.classification!;
        return mcpToolError(
          (res.rejected === 'protected-entry'
            ? `The decision was refused: "${c.name}" (${c.scope}) is an entry the backup rules protect (secrets and excluded files) — no setting includes or ignores it, the backup settings screen included; leave it as it is.`
            : `The decision was refused: "${c.name}" is not an entry name (a single top-level name, no path separators).`) + saved,
        );
      }
      log.info(`MCP backup_targets_update: fileHistory=${args.includeFileHistory ?? '-'}, classification=${args.classification ? `${args.classification.scope}/${args.classification.decision ?? 'withdrawn'}` : '-'}`);
      return toolResult('Saved the backup targets — they apply from the next backup round.', {
        includeFileHistory: res.settings.includeFileHistory,
        classificationDecisions: res.settings.classificationDecisions,
      });
    },
    gateDeps,
  );

  // ── R2: hammoc_backup_capacity_refresh ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BACKUP_CAPACITY_REFRESH_TOOL,
      grade: 'R2',
      title: 'Measure the backup repository size now',
      description:
        "Measure the backup repository's size now, as the capacity section's refresh does (a remote round-trip, up to " +
        '120 s; joins a measurement already running). The measurement is kept in the capacity history. A Codex ' +
        'session needs the danger-full-access sandbox. Returns the latest measurement, the monthly growth and the threshold.',
      inputSchema: {},
      annotations: { openWorldHint: true },
      target: () => ({ global: true }),
      screen: 'backup',
    },
    async () => {
      let res: BackupCapacityRefreshResponse;
      try {
        res = await deps.refreshCapacity();
      } catch (err) {
        return mcpToolError(`Could not measure the repository: ${errText(err)}`);
      }
      if (!res.ok) return mcpToolError(`The repository could not be measured: ${failureText(res.reason, res.errorMessage)}.`);
      const cap = res.settings.capacity;
      return toolResult(cap?.last ? `The repository holds ${cap.last.totalBytes} byte(s).` : 'Measured the repository.', {
        ...(cap?.last ? { last: cap.last } : {}),
        ...(cap?.monthlyGrowthBytes !== undefined ? { monthlyGrowthBytes: cap.monthlyGrowthBytes } : {}),
        capacityThresholds: res.settings.capacityThresholds,
      });
    },
    gateDeps,
  );

  // ── R2: hammoc_backup_capacity_threshold ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BACKUP_CAPACITY_THRESHOLD_TOOL,
      grade: 'R2',
      title: 'Set the backup size guidance threshold',
      description:
        'Set the repository size at which the backup settings show the "time to clean up" guidance card — in BYTES ' +
        '(the screen takes GiB: 1 GiB = 1073741824 bytes) — or clear it with `null` (no card; the default). Nothing is ' +
        'cleaned up automatically. A Codex session needs the danger-full-access sandbox.',
      inputSchema: { warnBytes: z.number().int().positive().nullable().describe('Bytes (whole, positive), or null to clear.') },
      annotations: { openWorldHint: false },
      target: () => ({ global: true }),
      screen: 'backup',
    },
    async (args) => {
      let settings: BackupSettingsSummary;
      try {
        settings = await deps.setCapacityThreshold(args.warnBytes);
      } catch (err) {
        return mcpToolError(`Could not save the threshold: ${errText(err)}`);
      }
      log.info(`MCP backup_capacity_threshold: ${args.warnBytes === null ? 'cleared' : 'set'}`);
      return toolResult(args.warnBytes === null ? 'Cleared the size guidance threshold.' : `The guidance card shows from ${args.warnBytes} byte(s).`, {
        capacityThresholds: settings.capacityThresholds,
      });
    },
    gateDeps,
  );

  // ── R2: hammoc_backup_cancel ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BACKUP_CANCEL_TOOL,
      grade: 'R2',
      title: 'Cancel the running backup or restore',
      description:
        'Ask the running backup or restore round to stop, as the backup settings\' cancel button does (one cancel for ' +
        'both). Nothing running: nothing happens and the current state is returned. Cancelling a restore to the ' +
        'original location can leave it partly restored. A Codex session needs the danger-full-access sandbox.',
      inputSchema: {},
      annotations: { openWorldHint: false },
      target: () => ({ global: true }),
      screen: 'backup',
    },
    async () => {
      let run: BackupRunState;
      try {
        run = deps.cancelRun();
      } catch (err) {
        return mcpToolError(`Could not cancel: ${errText(err)}`);
      }
      const cancelling = run.status === 'cancelling';
      if (cancelling) log.info(`MCP backup_cancel: ${run.operation ?? 'backup'}`);
      const restoreInPlace = cancelling && run.operation === 'restore' && run.restoreDetail?.mode === 'in-place';
      return toolResult(cancelling ? `Cancelling the ${run.operation ?? 'backup'} round.` : `Nothing was running (status: ${run.status}).`, {
        run: runView(run),
        ...(restoreInPlace ? { notice: 'The restore wrote to the original locations — files restored so far stay; the rest were not restored.' } : {}),
      });
    },
    gateDeps,
  );

  // ── R2: hammoc_backup_loss_alert_ack ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BACKUP_LOSS_ALERT_ACK_TOOL,
      grade: 'R2',
      title: 'Acknowledge a backup mass-deletion alert',
      description:
        'Mark the current mass-deletion alert as a known deletion, as the alert banner\'s button does — the red ' +
        'warning on the home screen and in the backup settings goes away and the same interval is not reported again. ' +
        'Only when the person said they meant that deletion. `fromId` / `toId` must name the alert\'s interval exactly ' +
        `(\`lossAlert\` in ${HAMMOC_BACKUP_SNAPSHOTS_TOOL}); a different interval is ignored. A Codex session needs the ` +
        'danger-full-access sandbox.',
      inputSchema: { fromId: snapshotId, toId: snapshotId },
      annotations: { openWorldHint: false },
      target: () => ({ global: true }),
      screen: 'backup',
    },
    async (args) => {
      let outcome: { summary: BackupSettingsSummary; ignored?: true };
      try {
        outcome = await deps.acknowledgeLossAlert(args.fromId, args.toId);
      } catch (err) {
        return mcpToolError(`Could not acknowledge the alert: ${errText(err)}`);
      }
      const alert = outcome.summary.lossAlert;
      if (outcome.ignored) {
        return toolResult(
          `Ignored: that is not the current alert's interval — nothing changed. Read the current interval from \`lossAlert\` (below, or in ${HAMMOC_BACKUP_SNAPSHOTS_TOOL}); with no \`lossAlert\` there is nothing to acknowledge.`,
          {
            ignored: 'interval-mismatch',
            ...(alert ? { lossAlert: alert } : {}),
          },
        );
      }
      log.info('MCP backup_loss_alert_ack: acknowledged');
      return toolResult('Acknowledged the alert as a known deletion — the warning is gone.', { ...(alert ? { lossAlert: alert } : {}) });
    },
    gateDeps,
  );

  // ── R5: hammoc_backup_disconnect ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_BACKUP_DISCONNECT_TOOL,
      grade: 'R5',
      title: 'Disconnect the backup destination',
      description:
        "Disconnect the backup destination, as the backup settings' disconnect button does: this PC forgets the " +
        'destination and every secret it stored for it (the repository password, S3 keys, NAS password), backups ' +
        'switch off, and this PC takes a new machine id. The repository and its snapshots are NOT deleted. Getting ' +
        "those snapshots back later takes the repository password and the old machine id (the last part of the " +
        "repository path) with the backup settings' \"reconnect to an existing backup\" — so first ask the person " +
        'whether they have stored that password elsewhere. Use it only when the person asked for it. `confirm` must ' +
        'restate `repositoryPath` from hammoc_backup_status exactly. Returns the repository path it was connected to.',
      inputSchema: { confirm: z.string().describe('`repositoryPath` from hammoc_backup_status — confirms the disconnect.') },
      annotations: { destructiveHint: true, openWorldHint: false },
      target: async () => {
        const summary = await deps.readSummary();
        if (!summary.repositoryPath) {
          throw new GradeTargetError('Refused: no backup destination is connected, so there is nothing to disconnect. Nothing was changed.');
        }
        return { global: true, confirm: summary.repositoryPath };
      },
      screen: 'backup',
    },
    async (args) => {
      let settings: BackupSettingsSummary;
      try {
        settings = await deps.disconnect();
      } catch (err) {
        return mcpToolError(`Could not disconnect the backup destination: ${errText(err)}`);
      }
      log.info('MCP backup_disconnect: disconnected');
      return toolResult(
        'Disconnected the backup destination — its settings and secrets are gone from this PC and backups are off. ' +
          'The repository and its snapshots were left as they are.',
        { previousRepositoryPath: args.confirm, enabled: settings.enabled, hasCredentials: settings.hasCredentials },
      );
    },
    gateDeps,
  );
}
