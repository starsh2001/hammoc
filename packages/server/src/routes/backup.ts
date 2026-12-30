/**
 * Backup Routes (Story 49.1, Epic 49)
 *
 * GET  /status              — binary + settings summary + readiness (one round-trip)
 * POST /binary              — save/clear the manual restic path, then re-resolve
 * POST /binary/install      — managed install: download the pinned restic into ~/.hammoc/bin
 * POST /binary/rescan       — drop the resolution cache without waiting out the miss TTL
 * POST /connector/install   — managed install of the network-storage connector (Story BS-23)
 * PUT  /destination         — save destination + credentials, verify, one-time password reveal
 * DELETE /destination       — disconnect: forget the destination and its secrets (RU-13.4 v2 #29)
 * POST /verify              — re-run the connection round-trip
 * GET  /password            — explicit password re-reveal
 * POST /password/acknowledge— the owner stored the password; opens the AC3 gate
 * PUT  /enabled             — activation toggle (refused while the readiness gate is shut)
 * POST /run                 — start a backup round (Story 49.2)
 * POST /run/cancel          — ask the running round to stop
 * PUT  /targets             — file-history opt-in + one classification decision
 * PUT  /schedule            — backup cadence; 'manual' means the schedule is off (Story 49.3)
 * GET  /snapshots           — list snapshots + foreign judgment (Story 49.4; read-only)
 * GET  /snapshots/diff      — aggregate diff between two snapshots (Story 49.4)
 * POST /restore             — start a restore round (Story 49.4; server-enforced gates)
 * POST /restore/cancel      — ask the running restore to stop (shared cancel path)
 * POST /reconnect           — adopt an existing repository after home loss (Story 49.4 AC9)
 * POST /reconnect/discover  — machine-id candidates under a local destination (read-only)
 * POST /loss-alert/ack      — confirm a mass-loss alert as a known deletion (Story 49.5)
 * POST /loss-detection-failure/dismiss — dismiss the "check did not run" notice (RU-13.4 v2 #12)
 * POST /capacity/refresh    — measure repository size now, persist the measurement (Story 49.6)
 * PUT  /capacity/threshold  — set/clear the capacity guidance threshold (Story 49.6)
 * GET  /maintenance-guidance— display-only manual cleanup/unlock procedure (Story 49.6)
 * GET  /setup-input/:sessionId         — the secret-input card pending for a chat session (BS-39)
 * POST /setup-input/:sessionId/resolve — take that card down (completed or skipped)
 *
 * There is intentionally NO route that deletes repository data — nothing in Epic 49 removes a
 * repository (or a snapshot), and hard constraint 1 keeps destructive restic subcommands off the
 * wrapper entirely. Story 49.4's browse/restore surface keeps that line: listing is read-only, and
 * Story 49.6's capacity surface measures and instructs — cleanup itself is copyable text
 * the OWNER runs, never a route. `DELETE /destination` is no exception: disconnecting erases
 * only this PC's settings and secrets, and the repository stays as it is (RU-13.4 v2 #29).
 *
 * Bodies are tiny, so the global express.json() parser suffices. Auth is automatic: this
 * mounts under /api and is not in PUBLIC_ROUTES.
 */

import { Router } from 'express';
import { backupController } from '../controllers/backupController.js';

const router = Router();

router.get('/status', backupController.getStatus);
router.post('/binary', backupController.setBinaryPath);
router.post('/binary/install', backupController.installBinary);
router.post('/binary/rescan', backupController.rescanBinary);
router.post('/connector/install', backupController.installConnector);
router.post('/nas/host-key', backupController.probeNasHostKey);
router.post('/gdrive/login', backupController.startGdriveLogin);
router.post('/gdrive/login/:loginId/poll', backupController.pollGdriveLogin);
router.delete('/gdrive/login/:loginId', backupController.cancelGdriveLogin);
router.post('/gdrive/folders', backupController.listGdriveFolders);
router.post('/gdrive/folder', backupController.createGdriveFolder);
router.put('/destination', backupController.setDestination);
router.delete('/destination', backupController.disconnectDestination);
router.post('/verify', backupController.verify);
router.get('/password', backupController.revealPassword);
router.post('/password/acknowledge', backupController.acknowledgePassword);
router.put('/enabled', backupController.setEnabled);
router.post('/run', backupController.startRun);
router.post('/run/cancel', backupController.cancelRun);
router.put('/targets', backupController.setTargets);
router.put('/schedule', backupController.setSchedule);
router.get('/snapshots', backupController.getSnapshots);
router.get('/snapshots/diff', backupController.getSnapshotDiff);
router.post('/restore', backupController.startRestore);
router.post('/restore/cancel', backupController.cancelRestore);
router.post('/reconnect', backupController.reconnect);
router.post('/reconnect/discover', backupController.discoverReconnect);
router.post('/loss-alert/ack', backupController.acknowledgeLossAlert);
router.post('/loss-detection-failure/dismiss', backupController.dismissLossDetectionFailure);
router.post('/capacity/refresh', backupController.refreshCapacity);
router.put('/capacity/threshold', backupController.setCapacityThreshold);
router.get('/maintenance-guidance', backupController.getMaintenanceGuidance);
router.get('/setup-input/:sessionId', backupController.getSetupInput);
router.post('/setup-input/:sessionId/resolve', backupController.resolveSetupInput);

export default router;
