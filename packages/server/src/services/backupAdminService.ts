/**
 * Story 61.9: the backup settings screen's steps that used to live only inside the REST
 * controller, as server functions the controller and the Hammoc MCP backup tools share (hard
 * constraint 4) — the snapshot listing, the two-snapshot diff, the manual-maintenance guidance,
 * the targets change, the capacity measurement, and the restic binary path / rescan.
 *
 * Every function keeps the controller's graceful shape (`ok:false` + `reason`, `rejected`)
 * and adds no time limit of its own — the restic wrapper's caps apply.
 */

import type {
  BackupBinaryStatus,
  BackupCapacityRefreshResponse,
  BackupMaintenanceGuidanceResponse,
  BackupSettingsSummary,
  BackupSnapshotDiffResponse,
  BackupSnapshotSummary,
  BackupSnapshotsResponse,
  BackupTargetsRequest,
  BackupTargetsResponse,
} from '@hammoc/shared';
import path from 'node:path';
import { backupSettingsService, destinationNeedsConnector, isBackupReady } from './backupSettingsService.js';
import { backupCapacityService } from './backupCapacityService.js';
import { resticService, resticFailureReason, summarizeStderr } from './resticService.js';
import { buildMaintenanceGuidance } from '../utils/backupMaintenanceGuidance.js';
import { nasKnownHostsLine } from '../utils/backupNasRemote.js';
import { getManagedRclonePath } from './resticInstallService.js';
import { createDiffAccumulator } from '../utils/backupDiff.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('backupAdmin');

/** Snapshot ids as restic prints them — full (64) or short (8+) hex (Story 49.4). */
export const BACKUP_SNAPSHOT_ID_PATTERN = /^[0-9a-f]{8,64}$/i;

/** The binary-status envelope the binary path / rescan / install answers share. */
export interface BackupBinaryEnvelope {
  binary: BackupBinaryStatus;
  settings: BackupSettingsSummary;
  ready: boolean;
}

async function binaryEnvelope(): Promise<BackupBinaryEnvelope> {
  const binary = await resticService.getBinaryStatus();
  const settings = await backupSettingsService.getSummary();
  return { binary, settings, ready: isBackupReady(settings, binary) };
}

/**
 * The repository's snapshots, newest first, each with the same-machine judgment (Story 49.4
 * AC1). A remote round-trip (60 s cap). Read-only — nothing in Hammoc deletes a snapshot.
 */
export async function listSnapshotSummaries(): Promise<BackupSnapshotsResponse> {
  const listed = await resticService.listSnapshots();
  if (!listed.ok) {
    return {
      ok: false,
      reason: listed.reason,
      ...(listed.errorMessage ? { errorMessage: listed.errorMessage } : {}),
    };
  }
  const snapshots: BackupSnapshotSummary[] = await Promise.all(
    listed.snapshots.map(async (snapshot) => {
      const parsedTime = snapshot.time ? Date.parse(snapshot.time) : NaN;
      return {
        id: snapshot.id,
        ...(snapshot.short_id ? { shortId: snapshot.short_id } : {}),
        ...(Number.isFinite(parsedTime) ? { time: parsedTime } : {}),
        // THE same-machine judgment (Task 5.1) — the same function startRestore refuses
        // with, so the lock icon and the refusal can never disagree.
        foreign: !(await backupSettingsService.isSnapshotFromThisMachine(snapshot)),
        paths: snapshot.paths ?? [],
        ...(typeof snapshot.summary?.total_bytes_processed === 'number'
          ? { sizeBytes: snapshot.summary.total_bytes_processed }
          : {}),
        ...(typeof snapshot.summary?.total_files_processed === 'number'
          ? { fileCount: snapshot.summary.total_files_processed }
          : {}),
      };
    }),
  );
  snapshots.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
  return { ok: true, snapshots };
}

/** Two-point comparison (Story 49.4 AC2): exhaustive counts, a capped display list. */
export async function diffSnapshots(fromId: string, toId: string): Promise<BackupSnapshotDiffResponse> {
  const accumulator = createDiffAccumulator(fromId, toId);
  const result = await resticService.diff(fromId, toId, {
    onLine: (line, stream) => {
      if (stream === 'stdout') accumulator.consumeLine(line);
    },
  });
  if (result.code !== 0) {
    return {
      ok: false,
      reason: resticFailureReason(result),
      ...(summarizeStderr(result.stderr) ? { errorMessage: summarizeStderr(result.stderr) } : {}),
    };
  }
  return { ok: true, diff: accumulator.result() };
}

/**
 * The display-only manual maintenance procedure (Story 49.6 AC3/4): settings file in, strings
 * out — no remote round-trip, no process, the password as a placeholder. A NAS over SFTP gets
 * its known-hosts file written so the shown commands can use it.
 */
export async function readMaintenanceGuidance(): Promise<BackupMaintenanceGuidanceResponse> {
  const settings = await backupSettingsService.ensureSettings();
  if (!settings.destination) return { ok: false, reason: 'not-ready' };
  return {
    ok: true,
    guidance: buildMaintenanceGuidance({
      destination: settings.destination,
      machineId: settings.machineId,
      platform: process.platform,
      ...(destinationNeedsConnector(settings.destination) ? { nasConnectorDir: path.dirname(getManagedRclonePath()) } : {}),
      ...(settings.destination.kind === 'nas' && settings.destination.protocol === 'sftp'
        ? { nasKnownHostsFile: await backupSettingsService.materializeNasKnownHosts(nasKnownHostsLine(settings.destination)) }
        : {}),
    }),
  };
}

/**
 * What the next round includes (Story 49.2 AC1/AC2c): the optional `file-history` root and one
 * classification decision. A refused classification (`protected-entry` / `invalid-name`) is
 * the settings service's own refusal, returned as `rejected`.
 */
export async function applyBackupTargets(input: BackupTargetsRequest): Promise<BackupTargetsResponse> {
  if (input.includeFileHistory !== undefined) {
    await backupSettingsService.setIncludeFileHistory(input.includeFileHistory);
  }
  if (input.classification) {
    const { scope, name, decision } = input.classification;
    const outcome = await backupSettingsService.setClassificationDecision(scope, name, decision);
    if (outcome.rejected) {
      log.info(`Backup classification refused (${outcome.rejected}) for ${scope}/${name}`);
      return { settings: outcome.summary, rejected: outcome.rejected };
    }
  }
  return { settings: await backupSettingsService.getSummary() };
}

/** Measure the repository size now (Story 49.6 AC1) — joins a measurement already running. */
export async function refreshBackupCapacity(): Promise<BackupCapacityRefreshResponse> {
  const outcome = await backupCapacityService.measureNow();
  const settings = await backupSettingsService.getSummary();
  return {
    ok: outcome.ok,
    settings,
    ...(outcome.ok
      ? {}
      : {
          reason: outcome.reason,
          ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
        }),
  };
}

/**
 * Save (or clear — null / empty) the manual restic path, then resolve again: the status read
 * runs `<path> version`, and every later restic call runs that file.
 */
export async function setManualBinaryPath(manualResticPath: string | null): Promise<BackupBinaryEnvelope> {
  await backupSettingsService.setManualResticPath(manualResticPath);
  resticService.invalidateResolvedPath();
  return binaryEnvelope();
}

/** Drop the cached resolution and look again — the button that does not wait out the miss TTL. */
export async function rescanBackupBinary(): Promise<BackupBinaryEnvelope> {
  resticService.invalidateResolvedPath();
  return binaryEnvelope();
}
