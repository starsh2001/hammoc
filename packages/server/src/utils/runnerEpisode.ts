/**
 * Runner error-pause EPISODE identity (SR-B #6/#7).
 *
 * An auto-resume reservation is a decision about ONE pause episode, but the
 * ledger/observer/fire sides only compared the instance's current STATE —
 * so a manual resume followed by a different pause still fired the old
 * reservation, and a server restart re-observing an unchanged pause
 * re-booked a reservation the user had cancelled. The episode's identity is
 * the instance meta.json mtime (ms, floored): every lifecycle transition
 * rewrites meta, so the value changes exactly when the episode the
 * reservation was booked for ends (manual resume, re-pause, boot-time state
 * correction) and survives a restart while the pause itself does. No
 * checkpoint-format change — the timestamp is the file's own.
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { getInstanceDir } from '../services/scriptRunner/paths.js';

export function runnerInstanceEpisode(
  projectSlug: string,
  instanceId: string,
  rootOverride?: string,
): number | undefined {
  try {
    return Math.floor(statSync(join(getInstanceDir(projectSlug, instanceId, rootOverride), 'meta.json')).mtimeMs);
  } catch {
    return undefined; // meta unreadable/absent — callers fall back to state-only behavior
  }
}
