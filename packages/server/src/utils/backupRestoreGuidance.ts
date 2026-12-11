/**
 * Story 49.4 (AC8): build the post-restore "what is empty, what survived" guidance.
 *
 * ## Why a pure function
 *
 * The guidance has a 2-state branch per item (`empty` = act now, `kept` = your live value
 * survived — SM Decision 8), and every combination must be testable from a fixture without a
 * filesystem. So this module computes; the runner performs the existence checks and hands the
 * results in. The split mirrors `backupPlan.ts` (pure plan) vs `backupRunService` (effects).
 *
 * ## Why these kinds, and only these
 *
 * The existence-check surface is exactly the nine {@link CREDENTIAL_EXCLUSIONS} entries plus
 * the redaction fields — nothing else was ever left out of the snapshot, so nothing else can
 * be "empty because of the backup". Some of the nine get a DEDICATED kind because their
 * failure mode is silent and needs its own words on screen:
 *
 *  - `tls`      — key.pem/cert.pem absent ⇒ the server quietly falls back to HTTP.
 *  - `web-push` — vapid-keys/push-subscriptions absent ⇒ the browser still SHOWS
 *                 "subscribed" while pushes silently stop (the server-side ledger is gone).
 *  - `claude-login` — accounts.json is the SOURCE for the engine credential file, so one
 *                 re-login restores both.
 *  - `codex-login`  — a completely separate login surface; folding it into the Claude item
 *                 would hide a second required action behind a completed first one.
 *  - `auth-secrets` — config.json holds the login password hash + session secret.
 *
 * The rest fold into one `credential-file` item, and the redaction fields into
 * `redacted-field` (reinjection verdict — SM Decision 6).
 */

import type {
  BackupPlanReport,
  BackupRestoreGuidance,
  BackupRestoreGuidanceItem,
} from '@hammoc/shared';
import { CREDENTIAL_EXCLUSIONS, REDACTIONS } from './backupPlan.js';

/** Dedicated-kind mapping over home-relative exclusion paths. Order-independent. */
const KIND_GROUPS: Array<{
  kind: BackupRestoreGuidanceItem['kind'];
  paths: readonly string[];
}> = [
  { kind: 'tls', paths: ['.hammoc/key.pem', '.hammoc/cert.pem'] },
  { kind: 'web-push', paths: ['.hammoc/vapid-keys.json', '.hammoc/push-subscriptions.json'] },
  { kind: 'claude-login', paths: ['.hammoc/accounts.json'] },
  { kind: 'codex-login', paths: ['.codex/auth.json'] },
  { kind: 'auth-secrets', paths: ['.hammoc/config.json'] },
];

/** Exclusion entries not claimed by a dedicated kind — the generic `credential-file` bucket. */
const GENERIC_CREDENTIAL_PATHS: readonly string[] = CREDENTIAL_EXCLUSIONS.filter(
  (entry) => !KIND_GROUPS.some((group) => group.paths.includes(entry)),
);

export interface RestoreGuidanceInput {
  /**
   * Existence on disk RIGHT NOW (post-restore) for each {@link CREDENTIAL_EXCLUSIONS} entry,
   * keyed by the home-relative path exactly as the constant spells it. A missing key reads
   * as "absent" — fail toward `empty`, which is the state that carries instructions.
   */
  credentialFileExists: Record<string, boolean>;
  /**
   * Whether the live redaction-field values (the `REDACTIONS` constant — currently the
   * Telegram bot token) were preserved by reinjection during the copy-back (Task 7.1).
   * False when the live file or field did not exist — exactly the case the owner must act on.
   */
  redactedFieldsPreserved: boolean;
  /** The plan report read from the restored snapshot's staging artifact, or null if absent. */
  planReport: BackupPlanReport | null;
}

export function buildRestoreGuidance(input: RestoreGuidanceInput): BackupRestoreGuidance {
  const items: BackupRestoreGuidanceItem[] = [];
  const missing = (relPath: string): boolean => input.credentialFileExists[relPath] !== true;

  for (const group of KIND_GROUPS) {
    const absent = group.paths.filter(missing);
    items.push({
      kind: group.kind,
      state: absent.length > 0 ? 'empty' : 'kept',
      ...(absent.length > 0 ? { detail: absent } : {}),
    });
  }

  const genericAbsent = GENERIC_CREDENTIAL_PATHS.filter(missing);
  items.push({
    kind: 'credential-file',
    state: genericAbsent.length > 0 ? 'empty' : 'kept',
    ...(genericAbsent.length > 0 ? { detail: genericAbsent } : {}),
  });

  items.push({
    kind: 'redacted-field',
    state: input.redactedFieldsPreserved ? 'kept' : 'empty',
    detail: REDACTIONS.flatMap((redaction) => redaction.fields.map((field) => `${redaction.name}:${field}`)),
  });

  if (input.planReport && input.planReport.unclassified.length > 0) {
    items.push({
      kind: 'unclassified',
      // Always `empty`: an unclassified entry was left OUT of the snapshot fail-closed, so
      // after a restore its snapshot-era content is by definition not back.
      state: 'empty',
      detail: input.planReport.unclassified.map((entry) => `${entry.scope}:${entry.name}`),
    });
  }

  return { items, planReportAvailable: input.planReport !== null };
}
