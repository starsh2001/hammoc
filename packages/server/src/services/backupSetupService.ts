/**
 * Story BS-39: backup setup assistant — the server half that is not an MCP tool.
 *
 *  · `nextBackupSetupStep` — THE judgment of what a guided setup does next, pure.
 *  · `installBackupComponent` — the managed installs, shared with the REST controller so the
 *    "a fresh install clears the stale manual path" rule has one home.
 *  · `disconnectBackupDestination` — the disconnect, with the cards it orphans withdrawn.
 *  · the input-request ledger — which chat session is waiting for a secret-input card.
 *    Memory only, one request per session (a new one replaces the old), gone on restart:
 *    the AI asks again, and nothing secret is ever held here — only the card's kind.
 */

import { randomUUID } from 'node:crypto';
import type {
  BackupBinaryStatus,
  BackupRunState,
  BackupSettingsSummary,
  BackupSetupInputKind,
  BackupSetupInputRequest,
  BackupSetupStep,
  BackupVerifyResult,
} from '@hammoc/shared';
import { backupSettingsService, destinationNeedsConnector } from './backupSettingsService.js';
import { resticService } from './resticService.js';
import { resticInstallService, rcloneInstallService, type ResticInstallResult } from './resticInstallService.js';
import { getIO } from '../handlers/websocket.js';
import { notificationService } from './notificationService.js';
import { viewerPresence } from './viewerPresenceService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('backupSetup');

/**
 * The next step of a guided setup, in the order the readiness gate checks its axes
 * (`isBackupReady`), followed by the two steps past readiness: switching backups on and the
 * first round.
 *
 * `local` never stops at `enter-credentials`: its only secret is the repository password,
 * minted when the destination is saved. A round that is running, or one that just wrote a
 * snapshot, ends the setup's interest — the run state says the rest.
 */
export function nextBackupSetupStep(
  summary: BackupSettingsSummary,
  binary: BackupBinaryStatus,
  run: Pick<BackupRunState, 'status' | 'operation'>,
): BackupSetupStep {
  if (!binary.installed || binary.versionSupported !== true) return 'install-restic';
  if (!summary.destination) return 'choose-destination';
  if (destinationNeedsConnector(summary.destination) && binary.connectorInstalled !== true) return 'install-connector';
  if (!summary.hasCredentials) return 'enter-credentials';
  if (summary.lastVerifiedAt === undefined) return 'verify';
  if (!summary.passwordAcknowledged) return 'store-repository-password';
  if (!summary.enabled) return 'enable';
  const backupRound = (run.operation ?? 'backup') === 'backup';
  const roundWroteSnapshot = backupRound && (run.status === 'succeeded' || run.status === 'partial');
  if (summary.schedule.lastSuccessAt === undefined && !roundWroteSnapshot) return 'first-backup';
  return 'done';
}

export type BackupInstallComponent = 'restic' | 'connector';

/**
 * Run a managed install. A successful restic install also CLEARS the manual path: the
 * install is a newer statement of intent than any stored override, and a stale manual path
 * pointing at a vanished binary would otherwise shadow the file just installed (manual
 * outranks managed by design). The connector has no override to clear.
 */
export async function installBackupComponent(component: BackupInstallComponent): Promise<ResticInstallResult> {
  if (component === 'connector') return rcloneInstallService.install();
  const result = await resticInstallService.install();
  if (result.ok) await backupSettingsService.setManualResticPath(null);
  resticService.invalidateResolvedPath();
  return result;
}

const setupInputNoticeKey = (requestId: string) => `backup-setup-input:${requestId}`;

/** Whether a card of `kind` still has its premise: a saved destination that needs that secret. */
function setupInputStillApplies(kind: BackupSetupInputKind, summary: Pick<BackupSettingsSummary, 'destination'>): boolean {
  // Story BS-50: the Google Drive card CHOOSES the destination (sign-in, folder, save) — it
  // needs none saved, so no settings write takes it down; the person resolves it.
  if (kind === 'google-drive') return true;
  if (!summary.destination) return false;
  return !(kind === 'storage-credentials' && summary.destination.kind === 'local');
}

class BackupSetupInputLedger {
  private readonly requests = new Map<string, BackupSetupInputRequest>();

  get(sessionId: string): BackupSetupInputRequest | null {
    return this.requests.get(sessionId) ?? null;
  }

  /**
   * Put a card in front of `sessionId`, replacing any earlier one. A person who is not
   * looking at that conversation is told a card waits for them (RU-13.3 v2 #26 —
   * notification matrix N-19): the request, never the secret — the approval card's viewer
   * rule and switch. `projectSlug` lets the notice open the conversation. A person looking
   * at it when the card opens is told the first time nobody is, while the card still waits
   * (SR-A v2 #18's rule — RU-01.2.1 v2 #39).
   */
  request(sessionId: string, kind: BackupSetupInputKind, projectSlug?: string): BackupSetupInputRequest {
    const request: BackupSetupInputRequest = { id: randomUUID(), kind, requestedAt: Date.now() };
    const replaced = this.requests.get(sessionId);
    if (replaced) viewerPresence.forgive(setupInputNoticeKey(replaced.id));
    this.requests.set(sessionId, request);
    this.emit(sessionId, request);
    const notice = () => {
      void notificationService
        .notifyBackupSetupInput({ sessionId, ...(projectSlug ? { projectSlug } : {}) })
        .catch((err) => log.warn(`setup-input notice failed: ${err instanceof Error ? err.message : String(err)}`));
    };
    if (notificationService.shouldNotify(viewerPresence.countViewing(sessionId))) notice();
    else viewerPresence.owe(setupInputNoticeKey(request.id), sessionId, notice);
    return request;
  }

  /**
   * Take the card down. `id` names the request the card was opened for, so a card that sat
   * open while the AI replaced its request cannot clear the newer one. Returns whether
   * anything was cleared.
   */
  resolve(sessionId: string, id: string): boolean {
    const current = this.requests.get(sessionId);
    if (!current || current.id !== id) return false;
    this.requests.delete(sessionId);
    viewerPresence.forgive(setupInputNoticeKey(id));
    this.emit(sessionId, null);
    return true;
  }

  /**
   * Pin a save's connection-check verdict onto the card it was made from (RU-13.5 v2 #21):
   * a failure becomes the request's `lastFailure`, a success clears it, and the session's
   * room is told — so the failure line and "notify the AI" are the same on every viewer and
   * after a reload, not only on the screen that pressed save. `requestId` must still be the
   * pending request: a save that lands after the AI raised a newer card does not mark it.
   * Returns whether the card was updated.
   */
  recordSaveOutcome(sessionId: string, requestId: string, verify: BackupVerifyResult): boolean {
    const current = this.requests.get(sessionId);
    if (!current || current.id !== requestId) return false;
    const next: BackupSetupInputRequest = { ...current };
    if (verify.ok) delete next.lastFailure;
    else next.lastFailure = verify.reason ?? 'unknown';
    this.requests.set(sessionId, next);
    this.emit(sessionId, next);
    return true;
  }

  /**
   * Take down every card whose premise the saved settings no longer hold (RU-13.4 v2 #30).
   * A card is bound to the destination already saved — the request tool opens none without
   * one, and no storage-credentials card for a local folder — so a write that removes that
   * premise (a disconnect, a save or reconnect onto a local folder) withdraws it here: the
   * owed notice is forgiven and the conversation's room is told the card is gone, exactly as
   * a person's resolve does. Not an answer — nothing reaches the AI.
   */
  withdrawStale(summary: Pick<BackupSettingsSummary, 'destination'>): void {
    for (const [sessionId, request] of this.requests) {
      if (setupInputStillApplies(request.kind, summary)) continue;
      this.requests.delete(sessionId);
      viewerPresence.forgive(setupInputNoticeKey(request.id));
      this.emit(sessionId, null);
    }
  }

  private emit(sessionId: string, request: BackupSetupInputRequest | null): void {
    try {
      getIO().to(`session:${sessionId}`).emit('backup:setup-input', { sessionId, request });
    } catch (err) {
      // No socket server (unit tests, early boot): the REST read still answers.
      log.debug(`setup-input push skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  resetForTests(): void {
    for (const request of this.requests.values()) viewerPresence.forgive(setupInputNoticeKey(request.id));
    this.requests.clear();
  }
}

export const backupSetupInputLedger = new BackupSetupInputLedger();

/**
 * Disconnect (RU-13.4 v2 #29) as ONE action, shared by the REST controller and the Hami tool:
 * the settings forget the destination and its secrets, then the cards that asked for them
 * come down (#30). Here and not in the settings service — settings is a leaf and never
 * reaches the ledger.
 */
export async function disconnectBackupDestination(): Promise<BackupSettingsSummary> {
  const summary = await backupSettingsService.disconnectDestination();
  backupSetupInputLedger.withdrawStale(summary);
  return summary;
}
