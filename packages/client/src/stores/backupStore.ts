/**
 * Backup Store (Story 49.1, Epic 49) — Zustand state for the session backup settings section.
 *
 * ## The one-time password lives in memory only
 *
 * `revealedPassword` is never written to localStorage or sessionStorage. The AC3 gate exists
 * because losing the repository password means the backup is unrecoverable — the owner must
 * put it somewhere they control, and a browser-persisted copy would quietly undermine the very
 * discipline the gate is enforcing. Acknowledging discards it; re-reveal goes back to the
 * server.
 *
 * ## The socket subscription lives here, not in the component (Story 49.2)
 *
 * `SettingsPage` mounts every section **twice** — once in the desktop panel, once in the mobile
 * accordion. A subscription registered from the component would therefore run its handler twice
 * per event. Registering from the store, refcounted, makes "subscribe once" a property of the
 * code rather than something the layout happens not to violate today.
 *
 * Reconnect re-syncs over REST: a socket that was
 * down for ten seconds missed every transition in those ten seconds, and progress events alone
 * would never tell the screen that the round already finished.
 */

import { create } from 'zustand';
import type {
  BackupBinaryInstallFailureReason,
  BackupBinaryStatus,
  BackupCapacityRefreshFailure,
  BackupClassificationDecision,
  BackupDestination,
  BackupMaintenanceGuidance,
  BackupPlanScope,
  BackupReconnectRequest,
  BackupReconnectResponse,
  BackupRestoreRejection,
  BackupRestoreRequest,
  BackupRunState,
  BackupScheduleInterval,
  BackupScheduleState,
  BackupSettingsSummary,
  BackupSnapshotDiff,
  BackupSnapshotSummary,
  BackupVerifyFailureReason,
  BackupVerifyResult,
  BackupNasHostKeyRequest,
  BackupNasHostKeyResponse,
} from '@hammoc/shared';
import {
  backupApi,
  type BackupDestinationSecrets,
  type BackupStatusPayload,
} from '../services/api/backupApi';
import { getSocket } from '../services/socket';
import { toast } from 'sonner';
import i18n from '../i18n';

/** Before the first status read there is no run to describe; `idle` with an empty report is it. */
const IDLE_RUN: BackupRunState = { status: 'idle', report: { unclassified: [], ignored: [] } };

/** Statuses in which the screen offers a cancel button and hides the start button. */
const ACTIVE_STATUSES: ReadonlyArray<BackupRunState['status']> = ['running', 'cancelling'];

/** Round endings — the moments the schedule ledger (last success, streak) just changed. */
const TERMINAL_STATUSES: ReadonlyArray<BackupRunState['status']> = [
  'succeeded',
  'partial',
  'failed',
  'cancelled',
];

interface BackupState {
  binary: BackupBinaryStatus | null;
  settings: BackupSettingsSummary | null;
  ready: boolean;
  verify: BackupVerifyResult | null;
  /** In-memory only — see the module note. Null whenever there is nothing to show. */
  revealedPassword: string | null;
  isLoading: boolean;
  isBusy: boolean;
  /**
   * Managed install progress — its own flag rather than `isBusy` because the download runs
   * tens of seconds and must not grey out every other control on the screen for that long.
   */
  isInstallingBinary: boolean;
  /**
   * RU-13.5 v2 #23: a start request is out. Before answering, the server checks the
   * destination for this machine's snapshots (up to a minute when it does not answer), and
   * `isBusy` alone only greys the buttons — this says what is being waited for.
   */
  isStartingRun: boolean;
  /** Why the last managed install failed (`null` after a successful one, or before any). */
  binaryInstallError: {
    reason: BackupBinaryInstallFailureReason;
    errorMessage?: string;
  } | null;
  /** Story BS-23: the connector download, same shape and same reasoning as the restic one. */
  isInstallingConnector: boolean;
  connectorInstallError: {
    reason: BackupBinaryInstallFailureReason;
    errorMessage?: string;
  } | null;
  /**
   * Why the status read failed, when it did. Chiefly a corrupt `backup.json`: the server refuses
   * to paper over it (a regenerated machine id would orphan the repository) and answers 500 on
   * purpose. Held as state so the screen shows that refusal instead of guessing "not installed".
   */
  loadError: string | null;

  /** Server-owned runner state, kept in step by socket pushes and REST re-syncs. */
  run: BackupRunState;
  /**
   * Story 49.3 scheduler view. No socket event of its own — scheduled rounds flow through the
   * same `backup:progress`, and this object is refreshed over REST when a round ends.
   */
  schedule: BackupScheduleState;
  /** True once the server has told us the repository is empty and the owner must be warned. */
  firstBackupPrompt: boolean;
  /** A classification decision the server refused, for the screen to explain. */
  targetsRejection: 'protected-entry' | 'invalid-name' | null;

  // ── Story 49.4: browse + restore ──
  /** Snapshot list, newest first. Null until the restore section asks for it. */
  snapshots: BackupSnapshotSummary[] | null;
  snapshotsError: { reason?: BackupVerifyFailureReason; errorMessage?: string } | null;
  isSnapshotsLoading: boolean;
  /** The last requested diff. One at a time — the screen shows one comparison panel. */
  diff: BackupSnapshotDiff | null;
  diffError: { reason?: BackupVerifyFailureReason; errorMessage?: string } | null;
  isDiffLoading: boolean;
  /** Why the last restore request was refused (`null` after a successful start). */
  restoreRejection: BackupRestoreRejection | null;
  /** Present on an `active-sessions` refusal: what is in the way. */
  restoreActiveSessions: { count: number; byProject?: Record<string, number> } | null;
  /**
   * The restore round in `run` is not the outcome of the person's latest restore attempt from
   * this screen (RU-13.5 v2 verify8 신규-A). A refused attempt answers the server's unchanged
   * state — rightly, the previous round must not be erased everywhere — but that previous round's
   * result is not this attempt's, and drawn under the refusal it reads as "this just succeeded".
   * Set when an attempt goes out, kept when it is refused, and dropped when it starts a round or
   * when a newer restore round reaches this tab by any path — a pushed frame, or a status read
   * when the screen opens or the socket reconnects (RU-13.5 v2 verify9 신규-C) — since a round
   * someone else started is newer news than the refusal. The screen draws the round's result and
   * guidance only while this is false.
   */
  restoreRoundSuperseded: boolean;
  /** Reconnect outcome (AC9) — success carries the refreshed settings summary. */
  reconnectResult: BackupReconnectResponse | null;
  /** Machine-id candidates discovered under a local destination path. */
  reconnectCandidates: string[] | null;
  /**
   * ISSUE-135: repositories already at the destination the owner just tried to save, none of
   * them this machine's. Non-null means the save was **held back** pending the owner's answer:
   * adopt one of these, or confirm that a new repository is what they meant.
   */
  existingMachineIds: string[] | null;

  // ── Story 49.6: capacity + manual maintenance ──
  /** Why the last manual measurement failed (`null` after a successful one). */
  capacityError: { reason: BackupCapacityRefreshFailure; errorMessage?: string } | null;
  isCapacityRefreshing: boolean;
  /** The display-only procedure. Null until the owner opens it — static, fetched on demand. */
  maintenanceGuidance: BackupMaintenanceGuidance | null;
  maintenanceError: 'not-ready' | 'unavailable' | null;
  isMaintenanceLoading: boolean;

  load: () => Promise<void>;
  setBinaryPath: (manualResticPath: string | null) => Promise<void>;
  /** Managed install — ask the server to download the pinned restic into `~/.hammoc/bin`. */
  installBinary: () => Promise<void>;
  rescanBinary: () => Promise<void>;
  /** Managed install of the network-storage connector (Story BS-23). */
  installConnector: () => Promise<void>;
  /** BS-23 host-key pin: read an SFTP server's identity — no state, the form owns the prompt. */
  probeNasHostKey: (request: BackupNasHostKeyRequest) => Promise<BackupNasHostKeyResponse>;
  setDestination: (
    destination: BackupDestination,
    credentials?: BackupDestinationSecrets,
    /** ISSUE-135: answer to the "a repository already lives here" prompt. */
    confirmNewIdentity?: boolean,
  ) => Promise<void>;
  /**
   * RU-13.4 v2 #29: disconnect the destination. Rejects on failure so the screen can say so
   * (and say nothing on success it did not get).
   */
  disconnectDestination: () => Promise<void>;
  verifyConnection: () => Promise<void>;
  /**
   * Drop the last verification result as a new attempt that seeks one begins (RU-13.5 v2
   * verify14 #20) — for the screen's step that runs before the store's save or reconnect (the
   * SFTP host-key read), so an attempt that ends there leaves no previous verdict behind.
   */
  clearVerifyResult: () => void;
  revealPassword: () => Promise<void>;
  acknowledgePassword: () => Promise<void>;
  setEnabled: (enabled: boolean) => Promise<void>;

  /** Start a round. Pass `true` once the owner has acknowledged the first-backup notice. */
  startRun: (acknowledgeFirstBackup?: boolean) => Promise<void>;
  cancelRun: () => Promise<void>;
  dismissFirstBackupPrompt: () => void;
  setIncludeFileHistory: (include: boolean) => Promise<void>;
  /** Persist the backup cadence (Story 49.3). `'manual'` = schedule off. */
  setScheduleInterval: (interval: BackupScheduleInterval) => Promise<void>;
  classifyEntry: (
    scope: BackupPlanScope,
    name: string,
    decision: BackupClassificationDecision | null,
  ) => Promise<void>;
  /** Load (or refresh) the snapshot list — a remote round-trip, so on demand only. */
  loadSnapshots: () => Promise<void>;
  /** Aggregate the diff between two snapshots. */
  loadDiff: (from: string, to: string) => Promise<void>;
  clearDiff: () => void;
  /** Start a restore. Refusals land in `restoreRejection` / `restoreActiveSessions`. */
  startRestore: (request: BackupRestoreRequest) => Promise<void>;
  cancelRestore: () => Promise<void>;
  clearRestoreRejection: () => void;
  /** Reconnect to an existing repository (AC9). */
  reconnect: (request: BackupReconnectRequest) => Promise<void>;
  discoverReconnect: (path: string) => Promise<void>;
  clearReconnect: () => void;
  /**
   * Story 49.5 (AC5): confirm the mass-loss alert as a known deletion. Interval-named so
   * acknowledging a stale banner cannot erase a newer alert; the refreshed summary comes
   * back either way and hides (or keeps) the banner accordingly.
   */
  acknowledgeLossAlert: (fromId: string, toId: string) => Promise<void>;
  /**
   * RU-13.4 v2 #12: dismiss the "check did not run" notice. A later check that judges never
   * clears it (it did not judge that stretch), so the owner does.
   */
  dismissLossDetectionFailure: (since: number) => Promise<void>;
  /** Story 49.6 (AC1): measure the repository size now and absorb the refreshed summary. */
  refreshCapacity: () => Promise<void>;
  /** Story 49.6 (AC2): set (`bytes`) or clear (`null`) the capacity guidance threshold. */
  setCapacityThreshold: (warnBytes: number | null) => Promise<void>;
  /** Story 49.6 (AC3/4): fetch the display-only manual procedure on demand. */
  loadMaintenanceGuidance: () => Promise<void>;
  /**
   * Begin (or join) the `backup:progress` subscription. Returns the matching unsubscribe.
   *
   * Refcounted because SettingsPage mounts this section twice — see the module note.
   */
  subscribe: () => () => void;
}

/** Module-scoped so both mounts of the section share one listener. */
let subscriberCount = 0;
let detach: (() => void) | null = null;
/**
 * Pushed `backup:progress` frames received so far. A REST `run` is a reading taken somewhere
 * inside the request; the server broadcasts every transition, in order, so a frame that landed
 * while the request was in flight is at least as new as that reading and must not be overwritten
 * by it (RU-13.5 v2 #2). With no frame in between, the REST reading is the newest there is —
 * which also covers a restarted server whose state went back to `idle`.
 */
let progressFrames = 0;

/** `{ run }` when no pushed frame arrived since `seen` — see {@link progressFrames}. */
function runIfNoNewerFrame(run: BackupRunState | undefined, seen: number): { run?: BackupRunState } {
  return run && progressFrames === seen ? { run } : {};
}

/** What a refused restore attempt leaves on screen is gone: the refusal and its fold-away. */
const RESTORE_REFUSAL_CLEARED = {
  restoreRejection: null,
  restoreActiveSessions: null,
  restoreRoundSuperseded: false,
} as const;

/**
 * True when `next` is a restore round other than `shown` — another round, or the same round at
 * another stage (it ended, or was cancelled). Such a reading is newer news than a refused restore
 * attempt, whichever way it reached this tab: a pushed frame, the status read when the settings
 * screen opens, or the re-read after a reconnect (RU-13.5 v2 verify9 신규-C). Re-reading the
 * very round the refusal stood in front of is not news, and leaves the refusal standing.
 */
function isNewerRestoreRound(shown: BackupRunState, next: BackupRunState): boolean {
  return (
    next.operation === 'restore' &&
    (shown.operation !== 'restore' || next.startedAt !== shown.startedAt || next.status !== shown.status)
  );
}

/**
 * Writes of `settings` that did not come from a status read — the answers of the actions that
 * change them (an acknowledged mass-loss alert, the schedule, the targets ...). A status read is a
 * reading taken inside the request, so one of these that landed while the read was in flight is
 * at least as new and must not be overwritten by it — a late read would raise the alert the
 * person just acknowledged again (SR-D v2 #21). Same rule as {@link progressFrames} for `run`.
 */
let settingsWrites = 0;

/** `{ settings }` when no action wrote them since `seen` — see {@link settingsWrites}. */
function settingsIfNoNewerWrite(
  settings: BackupSettingsSummary,
  seen: number,
): { settings?: BackupSettingsSummary } {
  return settingsWrites === seen ? { settings } : {};
}

/**
 * The screens fire these actions and forget them (`void action()`), so a failed request has no
 * one to tell it but the store (RU-13.5 v2 #11). Actions whose caller reports the failure itself
 * (`setDestination`, `acknowledgePassword`, `probeNasHostKey`) keep rejecting instead.
 */
function reportFailure(err: unknown): void {
  toast.error(
    i18n.t('backup.requestFailed', {
      ns: 'settings',
      message: err instanceof Error ? err.message : String(err),
    }),
  );
}

export function isBackupRunActive(status: BackupRunState['status']): boolean {
  return ACTIVE_STATUSES.includes(status);
}

export const useBackupStore = create<BackupState>((setState, getState) => {
  /** Every write but a status read's: one carrying `settings` is counted in {@link settingsWrites}. */
  const set = (partial: Partial<BackupState>): void => {
    if ('settings' in partial) settingsWrites += 1;
    setState(partial);
  };
  /**
   * A REST reading of `run` (see {@link runIfNoNewerFrame}) that, when it brings a newer restore
   * round, also drops a refused attempt standing in front of the old one — the same rule a pushed
   * restore frame applies, so no path that delivers a round can leave it hidden behind a stale
   * refusal (RU-13.5 v2 verify9 신규-C).
   */
  const readRun = (run: BackupRunState | undefined, seen: number): Partial<BackupState> => {
    const taken = runIfNoNewerFrame(run, seen);
    return taken.run && isNewerRestoreRound(getState().run, taken.run)
      ? { ...taken, ...RESTORE_REFUSAL_CLEARED }
      : taken;
  };
  /**
   * Absorb a status envelope.
   *
   * `verify` is only overwritten when the response carries one: a plain status read must not
   * erase the outcome of the verification the owner just ran, or the result would flash and
   * vanish on the next refresh. A NEW attempt is a different matter: the actions that seek a
   * verdict (save, verify, reconnect) drop the previous one as they begin (RU-13.5 v2 verify14
   * #20), so an attempt in flight, or one that ends without a verdict (a held-back save, a
   * refused request), never shows another attempt's result as its own.
   */
  const absorb = (payload: BackupStatusPayload, read?: { frames: number; settings: number }): void => {
    // A status read goes through `setState`: it is not an action's write of the settings.
    (read ? setState : set)({
      binary: payload.binary,
      ...(read ? settingsIfNoNewerWrite(payload.settings, read.settings) : { settings: payload.settings }),
      ready: payload.ready,
      ...(payload.verify ? { verify: payload.verify } : {}),
      ...(payload.password ? { revealedPassword: payload.password } : {}),
      // Only `GET /status` carries `run`; a mutation envelope without it must not blank out
      // the progress of a round that is still going.
      ...readRun(payload.run, read?.frames ?? progressFrames),
      // Same rule for the scheduler view (Story 49.3).
      ...(payload.schedule ? { schedule: payload.schedule } : {}),
      // ISSUE-135: set on a held-back save, cleared on any envelope that went through — the
      // prompt must not outlive the round it belongs to.
      existingMachineIds: payload.existingMachineIds ?? null,
    });
  };

  /** Run a mutation with the busy flag held, absorbing whatever envelope comes back. */
  const mutate = async (fn: () => Promise<BackupStatusPayload>): Promise<void> => {
    set({ isBusy: true });
    try {
      absorb(await fn());
    } finally {
      set({ isBusy: false });
    }
  };

  /** `mutate` for a fire-and-forget caller — the failure is reported here, not rethrown. */
  const mutateReported = (fn: () => Promise<BackupStatusPayload>): Promise<void> =>
    mutate(fn).catch(reportFailure);

  return {
    binary: null,
    settings: null,
    ready: false,
    verify: null,
    revealedPassword: null,
    isLoading: false,
    isBusy: false,
    isInstallingBinary: false,
    isStartingRun: false,
    binaryInstallError: null,
    isInstallingConnector: false,
    connectorInstallError: null,
    loadError: null,
    run: IDLE_RUN,
    schedule: {},
    firstBackupPrompt: false,
    targetsRejection: null,
    snapshots: null,
    snapshotsError: null,
    isSnapshotsLoading: false,
    diff: null,
    diffError: null,
    isDiffLoading: false,
    restoreRejection: null,
    restoreActiveSessions: null,
    restoreRoundSuperseded: false,
    reconnectResult: null,
    reconnectCandidates: null,
    existingMachineIds: null,
    capacityError: null,
    isCapacityRefreshing: false,
    maintenanceGuidance: null,
    maintenanceError: null,
    isMaintenanceLoading: false,

    load: async () => {
      set({ isLoading: true });
      try {
        const seen = { frames: progressFrames, settings: settingsWrites };
        absorb(await backupApi.status(), seen);
        set({ loadError: null });
      } catch (err) {
        set({ loadError: err instanceof Error ? err.message : String(err) });
      } finally {
        set({ isLoading: false });
      }
    },

    setBinaryPath: (manualResticPath) =>
      mutateReported(() => backupApi.setBinaryPath(manualResticPath)),

    installBinary: async () => {
      set({ isInstallingBinary: true, binaryInstallError: null });
      try {
        const response = await backupApi.installBinary();
        set({
          // The envelope always carries the fresh binary state — on success `installed`
          // flips in the same frame that clears the error.
          binary: response.binary,
          settings: response.settings,
          ready: response.ready,
          binaryInstallError: response.ok
            ? null
            : {
                reason: response.reason ?? 'download-failed',
                ...(response.errorMessage ? { errorMessage: response.errorMessage } : {}),
              },
        });
      } catch (err) {
        // A thrown error here is the request itself dying (server restart, network drop) —
        // the same "try again" guidance as a failed download.
        set({
          binaryInstallError: {
            reason: 'download-failed',
            errorMessage: err instanceof Error ? err.message : String(err),
          },
        });
      } finally {
        set({ isInstallingBinary: false });
      }
    },

    installConnector: async () => {
      set({ isInstallingConnector: true, connectorInstallError: null });
      try {
        const response = await backupApi.installConnector();
        set({
          binary: response.binary,
          settings: response.settings,
          ready: response.ready,
          connectorInstallError: response.ok
            ? null
            : {
                reason: response.reason ?? 'download-failed',
                ...(response.errorMessage ? { errorMessage: response.errorMessage } : {}),
              },
        });
      } catch (err) {
        set({
          connectorInstallError: {
            reason: 'download-failed',
            errorMessage: err instanceof Error ? err.message : String(err),
          },
        });
      } finally {
        set({ isInstallingConnector: false });
      }
    },

    rescanBinary: () => mutateReported(() => backupApi.rescanBinary()),
    probeNasHostKey: (request) => backupApi.probeNasHostKey(request),
    setDestination: (destination, credentials, confirmNewIdentity) => {
      set({ verify: null });
      return mutate(() => backupApi.setDestination(destination, credentials, confirmNewIdentity));
    },
    disconnectDestination: () => {
      // What was derived from the disconnected repository goes with it, as on a save or a
      // reconnect (RU-13.5 v2 #4, verify14 #20): its verdict, a password revealed for it, and
      // its snapshot listing, comparison and maintenance procedure.
      set({
        verify: null,
        revealedPassword: null,
        snapshots: null,
        snapshotsError: null,
        diff: null,
        diffError: null,
        maintenanceGuidance: null,
        maintenanceError: null,
      });
      return mutate(() => backupApi.disconnectDestination());
    },
    verifyConnection: () => {
      set({ verify: null });
      return mutateReported(() => backupApi.verify());
    },
    clearVerifyResult: () => set({ verify: null }),
    setEnabled: (enabled) => mutateReported(() => backupApi.setEnabled(enabled)),

    revealPassword: async () => {
      set({ isBusy: true });
      try {
        const response = await backupApi.revealPassword();
        set({ revealedPassword: response.password ?? null });
      } catch (err) {
        reportFailure(err);
      } finally {
        set({ isBusy: false });
      }
    },

    startRun: async (acknowledgeFirstBackup) => {
      set({ isBusy: true, isStartingRun: true, targetsRejection: null });
      try {
        const seen = progressFrames;
        const response = await backupApi.startRun(acknowledgeFirstBackup);
        set({
          ...readRun(response.run, seen),
          // The notice is shown once per refusal, not remembered across rounds: the repository
          // is only empty until the first backup lands.
          firstBackupPrompt: response.requiresFirstBackupAck === true,
        });
        // Story BS-35: refused because a project relocation is rewriting session records.
        if (response.rejected === 'relocating') {
          toast.info(i18n.t('backup.run.rejectedRelocating', { ns: 'settings' }));
        }
      } catch (err) {
        reportFailure(err);
      } finally {
        set({ isBusy: false, isStartingRun: false });
      }
    },

    cancelRun: async () => {
      set({ isBusy: true });
      try {
        const seen = progressFrames;
        const { run } = await backupApi.cancelRun();
        set(readRun(run, seen));
      } catch (err) {
        reportFailure(err);
      } finally {
        set({ isBusy: false });
      }
    },

    dismissFirstBackupPrompt: () => set({ firstBackupPrompt: false }),

    setIncludeFileHistory: async (include) => {
      set({ isBusy: true });
      try {
        const { settings } = await backupApi.setTargets({ includeFileHistory: include });
        set({ settings });
      } catch (err) {
        reportFailure(err);
      } finally {
        set({ isBusy: false });
      }
    },

    setScheduleInterval: async (interval) => {
      set({ isBusy: true });
      try {
        const { settings } = await backupApi.setSchedule(interval);
        // The interval changes what "next due" means, and only the server computes that —
        // one status read keeps the screen's schedule view honest without a socket event.
        set({ settings });
        const payload = await backupApi.status();
        set({ schedule: payload.schedule ?? {} });
      } catch (err) {
        reportFailure(err);
      } finally {
        set({ isBusy: false });
      }
    },

    classifyEntry: async (scope, name, decision) => {
      set({ isBusy: true, targetsRejection: null });
      try {
        const response = await backupApi.setTargets({ classification: { scope, name, decision } });
        set({ settings: response.settings, targetsRejection: response.rejected ?? null });
      } catch (err) {
        reportFailure(err);
      } finally {
        set({ isBusy: false });
      }
    },

    // ── Story 49.4: browse + restore ──

    loadSnapshots: async () => {
      set({ isSnapshotsLoading: true, snapshotsError: null });
      try {
        const response = await backupApi.snapshots();
        if (response.ok) {
          set({ snapshots: response.snapshots ?? [] });
        } else {
          set({
            snapshotsError: {
              ...(response.reason ? { reason: response.reason } : {}),
              ...(response.errorMessage ? { errorMessage: response.errorMessage } : {}),
            },
          });
        }
      } catch (err) {
        set({ snapshotsError: { errorMessage: err instanceof Error ? err.message : String(err) } });
      } finally {
        set({ isSnapshotsLoading: false });
      }
    },

    loadDiff: async (from, to) => {
      set({ isDiffLoading: true, diff: null, diffError: null });
      try {
        const response = await backupApi.snapshotDiff(from, to);
        if (response.ok) {
          set({ diff: response.diff ?? null });
        } else {
          set({
            diffError: {
              ...(response.reason ? { reason: response.reason } : {}),
              ...(response.errorMessage ? { errorMessage: response.errorMessage } : {}),
            },
          });
        }
      } catch (err) {
        set({ diffError: { errorMessage: err instanceof Error ? err.message : String(err) } });
      } finally {
        set({ isDiffLoading: false });
      }
    },

    clearDiff: () => set({ diff: null, diffError: null }),

    startRestore: async (request) => {
      // The previous round's result is folded away while the attempt is in flight, so it never
      // stands in for an answer that has not come yet.
      set({
        isBusy: true,
        restoreRejection: null,
        restoreActiveSessions: null,
        restoreRoundSuperseded: true,
      });
      try {
        const seen = progressFrames;
        const response = await backupApi.startRestore(request);
        set({
          ...runIfNoNewerFrame(response.run, seen),
          restoreRejection: response.rejected ?? null,
          restoreActiveSessions: response.activeSessions ?? null,
          restoreRoundSuperseded: response.rejected !== undefined,
        });
      } catch (err) {
        // No answer at all: the attempt has no outcome to stand for, so the screen goes back to
        // what it showed before the click (the toast says the request failed).
        set({ restoreRoundSuperseded: false });
        reportFailure(err);
      } finally {
        set({ isBusy: false });
      }
    },

    cancelRestore: async () => {
      set({ isBusy: true });
      try {
        const seen = progressFrames;
        const { run } = await backupApi.cancelRestore();
        set(readRun(run, seen));
      } catch (err) {
        reportFailure(err);
      } finally {
        set({ isBusy: false });
      }
    },

    clearRestoreRejection: () =>
      set({ restoreRejection: null, restoreActiveSessions: null, restoreRoundSuperseded: false }),

    reconnect: async (request) => {
      // A reconnect is an attempt on another repository: the previous destination's verdict is
      // not this one's, whatever the attempt ends in (RU-13.5 v2 verify14 #20).
      set({ isBusy: true, reconnectResult: null, verify: null });
      try {
        const response = await backupApi.reconnect(request);
        set({ reconnectResult: response });
        if (response.ok) {
          // A successful adoption changed destination/credentials/machine id, so what was
          // derived from the previous repository goes (RU-13.5 v2 #4): a password revealed for
          // it is not this repository's, and readiness — which the reconnect response does not
          // carry — is re-read rather than left as the previous repository's.
          set({
            ...(response.settings ? { settings: response.settings } : {}),
            revealedPassword: null,
          });
          const seen = { frames: progressFrames, settings: settingsWrites };
          absorb(await backupApi.status(), seen);
        }
      } catch (err) {
        reportFailure(err);
      } finally {
        set({ isBusy: false });
      }
    },

    discoverReconnect: async (path) => {
      set({ isBusy: true });
      try {
        const { candidates } = await backupApi.discoverReconnect(path);
        set({ reconnectCandidates: candidates });
      } catch (err) {
        reportFailure(err);
      } finally {
        set({ isBusy: false });
      }
    },

    clearReconnect: () =>
      set({ reconnectResult: null, reconnectCandidates: null, existingMachineIds: null }),

    // ── Story 49.6: capacity + manual maintenance ──

    refreshCapacity: async () => {
      set({ isCapacityRefreshing: true, capacityError: null });
      try {
        const response = await backupApi.refreshCapacity();
        set({
          // The summary always rides back — on failure it still carries the previous
          // measurement, which the screen keeps showing alongside the reason.
          settings: response.settings,
          capacityError: response.ok
            ? null
            : {
                reason: response.reason ?? 'not-ready',
                ...(response.errorMessage ? { errorMessage: response.errorMessage } : {}),
              },
        });
      } catch (err) {
        set({
          capacityError: {
            reason: 'unknown',
            errorMessage: err instanceof Error ? err.message : String(err),
          },
        });
      } finally {
        set({ isCapacityRefreshing: false });
      }
    },

    setCapacityThreshold: async (warnBytes) => {
      set({ isBusy: true });
      try {
        const { settings } = await backupApi.setCapacityThreshold(warnBytes);
        set({ settings });
      } catch (err) {
        reportFailure(err);
      } finally {
        set({ isBusy: false });
      }
    },

    loadMaintenanceGuidance: async () => {
      // Never shown from an earlier read: the commands name the repository of the moment they
      // were computed, and the destination or machine id may have changed since (RU-13.5 v2 #5).
      set({ isMaintenanceLoading: true, maintenanceError: null, maintenanceGuidance: null });
      try {
        const response = await backupApi.maintenanceGuidance();
        if (response.ok && response.guidance) {
          set({ maintenanceGuidance: response.guidance });
        } else {
          set({ maintenanceGuidance: null, maintenanceError: response.reason ?? 'unavailable' });
        }
      } catch {
        set({ maintenanceGuidance: null, maintenanceError: 'unavailable' });
      } finally {
        set({ isMaintenanceLoading: false });
      }
    },

    acknowledgeLossAlert: async (fromId, toId) => {
      set({ isBusy: true });
      try {
        const { settings } = await backupApi.ackLossAlert(fromId, toId);
        set({ settings });
      } catch (err) {
        reportFailure(err);
      } finally {
        set({ isBusy: false });
      }
    },

    dismissLossDetectionFailure: async (since) => {
      set({ isBusy: true });
      try {
        const { settings } = await backupApi.dismissLossDetectionFailure(since);
        set({ settings });
      } catch (err) {
        reportFailure(err);
      } finally {
        set({ isBusy: false });
      }
    },

    subscribe: () => {
      subscriberCount += 1;
      if (subscriberCount === 1) {
        const socket = getSocket();
        const onProgress = (state: BackupRunState) => {
          progressFrames += 1;
          set({
            run: state,
            // A restore round's frame is newer news than a refused attempt: its progress and
            // result are what the restore section should show now (RU-13.5 v2 verify8 신규-A).
            ...(state.operation === 'restore' ? RESTORE_REFUSAL_CLEARED : {}),
          });
          // A round just ended (scheduled rounds included — they ride this same event, no
          // socket event of their own): the schedule ledger changed, so re-read status once
          // to refresh last-success / next-due / streak on screen.
          if (TERMINAL_STATUSES.includes(state.status)) {
            const seenSettings = settingsWrites;
            void backupApi
              .status()
              .then((payload) =>
                setState({
                  ...settingsIfNoNewerWrite(payload.settings, seenSettings),
                  ...(payload.schedule ? { schedule: payload.schedule } : {}),
                }),
              )
              .catch(() => {});
          }
        };
        // A reconnected socket missed every transition while it was down; progress frames alone
        // could never report that the round already ended. The rest of the envelope is just as
        // stale — a round that ended meanwhile may have raised a mass-loss alert or moved the
        // last-success / streak fields — so summary and readiness are taken too (RU-13.5 v2 #3).
        // `existingMachineIds` is left alone: it belongs to a held-back save, not to status.
        const onReconnect = () => {
          const seen = progressFrames;
          const seenSettings = settingsWrites;
          void backupApi
            .status()
            .then((payload) =>
              setState({
                binary: payload.binary,
                ...settingsIfNoNewerWrite(payload.settings, seenSettings),
                ready: payload.ready,
                ...readRun(payload.run ?? IDLE_RUN, seen),
                ...(payload.schedule ? { schedule: payload.schedule } : {}),
              }),
            )
            .catch(() => {});
        };
        socket.on('backup:progress', onProgress);
        socket.on('connect', onReconnect);
        detach = () => {
          socket.off('backup:progress', onProgress);
          socket.off('connect', onReconnect);
        };
      }
      return () => {
        subscriberCount -= 1;
        if (subscriberCount === 0) {
          detach?.();
          detach = null;
        }
      };
    },

    /**
     * Confirm the password is stored elsewhere. The in-memory copy is discarded in the same
     * step that opens the gate — holding it any longer serves no purpose and only widens the
     * window in which it could be read off the page.
     */
    acknowledgePassword: async () => {
      set({ isBusy: true });
      try {
        absorb(await backupApi.acknowledgePassword());
      } finally {
        set({ isBusy: false, revealedPassword: null });
      }
    },
  };
});
