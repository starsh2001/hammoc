/**
 * Story 49.1: backupStore — envelope absorption and the lifetime of the one-time password.
 *
 * The password assertions are the point of this file. AC3's gate only means something if the
 * revealed value lives in memory and disappears the moment it is acknowledged; a copy in
 * localStorage would quietly undo the discipline the gate exists to enforce.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BackupBinaryStatus, BackupSettingsSummary } from '@hammoc/shared';

const api = vi.hoisted(() => ({
  status: vi.fn(),
  setBinaryPath: vi.fn(),
  installBinary: vi.fn(),
  installConnector: vi.fn(),
  rescanBinary: vi.fn(),
  setDestination: vi.fn(),
  disconnectDestination: vi.fn(),
  verify: vi.fn(),
  revealPassword: vi.fn(),
  acknowledgePassword: vi.fn(),
  setEnabled: vi.fn(),
  startRun: vi.fn(),
  cancelRun: vi.fn(),
  setTargets: vi.fn(),
  setSchedule: vi.fn(),
  startRestore: vi.fn(),
  reconnect: vi.fn(),
  ackLossAlert: vi.fn(),
  dismissLossDetectionFailure: vi.fn(),
  maintenanceGuidance: vi.fn(),
}));

vi.mock('../../services/api/backupApi', () => ({ backupApi: api }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

/** A minimal socket that records its listeners, so "subscribed once" is observable. */
const socket = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  return {
    listeners,
    on(event: string, handler: (payload: unknown) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
    },
    off(event: string, handler: (payload: unknown) => void) {
      listeners.get(event)?.delete(handler);
    },
    emit(event: string, payload: unknown) {
      for (const handler of listeners.get(event) ?? []) handler(payload);
    },
    count(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
    reset() {
      listeners.clear();
    },
  };
});

vi.mock('../../services/socket', () => ({ getSocket: () => socket }));

import { toast } from 'sonner';
import { useBackupStore } from '../backupStore';

const binary: BackupBinaryStatus = {
  installed: true,
  versionSupported: true,
  minVersion: '0.14.0',
  setupCommands: { install: 'sudo apt install restic' },
};

const settings: BackupSettingsSummary = {
  machineId: 'machine-1',
  hasCredentials: true,
  passwordAcknowledged: false,
  enabled: false,
  includeFileHistory: false,
  classificationDecisions: { global: {}, project: {} },
  schedule: { interval: 'manual', consecutiveFailures: 0 },
};

describe('backupStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useBackupStore.setState({
      binary: null,
      settings: null,
      ready: false,
      verify: null,
      revealedPassword: null,
      isLoading: false,
      isBusy: false,
      isInstallingBinary: false,
      binaryInstallError: null,
      isInstallingConnector: false,
      connectorInstallError: null,
      loadError: null,
    });
  });

  describe('connector install (Story BS-23)', () => {
    it('absorbs the envelope under its own flag, leaving the restic install state alone', async () => {
      useBackupStore.setState({ binaryInstallError: { reason: 'download-failed' } });
      api.installConnector.mockResolvedValue({
        ok: true,
        binary: { ...binary, connectorInstalled: true },
        settings,
        ready: true,
      });

      await useBackupStore.getState().installConnector();

      const state = useBackupStore.getState();
      expect(state.binary?.connectorInstalled).toBe(true);
      expect(state.ready).toBe(true);
      expect(state.connectorInstallError).toBeNull();
      expect(state.isInstallingConnector).toBe(false);
      // Two downloads, two states — a restic failure is not erased by a connector success.
      expect(state.binaryInstallError).toEqual({ reason: 'download-failed' });
    });

    it('keeps the reason when the server refuses, and maps a dead request to download-failed', async () => {
      api.installConnector.mockResolvedValue({ ok: false, reason: 'checksum-mismatch', binary, settings, ready: false });
      await useBackupStore.getState().installConnector();
      expect(useBackupStore.getState().connectorInstallError).toEqual({ reason: 'checksum-mismatch' });

      api.installConnector.mockRejectedValue(new Error('network down'));
      await useBackupStore.getState().installConnector();
      expect(useBackupStore.getState().connectorInstallError).toEqual({
        reason: 'download-failed',
        errorMessage: 'network down',
      });
    });
  });

  describe('managed install', () => {
    it('absorbs the envelope and clears the error on success', async () => {
      useBackupStore.setState({
        binaryInstallError: { reason: 'download-failed' },
      });
      api.installBinary.mockResolvedValue({ ok: true, binary, settings, ready: false });

      await useBackupStore.getState().installBinary();

      const state = useBackupStore.getState();
      expect(state.binary).toEqual(binary);
      expect(state.binaryInstallError).toBeNull();
      expect(state.isInstallingBinary).toBe(false);
      // The download's own flag, not the shared busy flag — the rest of the screen stays live.
      expect(state.isBusy).toBe(false);
    });

    it('keeps the reason (and the envelope) when the server refuses', async () => {
      api.installBinary.mockResolvedValue({
        ok: false,
        reason: 'checksum-mismatch',
        binary: { ...binary, installed: false },
        settings,
        ready: false,
      });

      await useBackupStore.getState().installBinary();

      const state = useBackupStore.getState();
      expect(state.binaryInstallError).toEqual({ reason: 'checksum-mismatch' });
      expect(state.binary?.installed).toBe(false);
    });

    it('a dead request maps to download-failed rather than throwing at the screen', async () => {
      api.installBinary.mockRejectedValue(new Error('network down'));

      await useBackupStore.getState().installBinary();

      const state = useBackupStore.getState();
      expect(state.binaryInstallError).toEqual({
        reason: 'download-failed',
        errorMessage: 'network down',
      });
      expect(state.isInstallingBinary).toBe(false);
    });
  });

  it('absorbs a status envelope', async () => {
    api.status.mockResolvedValue({ binary, settings, ready: false });
    await useBackupStore.getState().load();

    const state = useBackupStore.getState();
    expect(state.binary).toEqual(binary);
    expect(state.settings).toEqual(settings);
    expect(state.isLoading).toBe(false);
  });

  it('does not erase a verification result on a plain status refresh', async () => {
    api.verify.mockResolvedValue({ binary, settings, ready: false, verify: { ok: false, reason: 'network' } });
    await useBackupStore.getState().verifyConnection();
    expect(useBackupStore.getState().verify).toEqual({ ok: false, reason: 'network' });

    // A refresh carrying no verify field must leave the outcome standing — otherwise the result
    // the owner just produced flashes and vanishes.
    api.status.mockResolvedValue({ binary, settings, ready: false });
    await useBackupStore.getState().load();
    expect(useBackupStore.getState().verify).toEqual({ ok: false, reason: 'network' });
  });

  // RU-13.5 v2 verify14 #20: the result box is the CURRENT attempt's. An attempt that seeks a verdict
  // drops the previous one as it begins — while it runs, and when it ends without a verdict.
  describe('a new attempt drops the previous verification result', () => {
    const OLD = { ok: false as const, reason: 'credentials-rejected' as const, errorMessage: 'permission denied' };
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    beforeEach(() => {
      useBackupStore.setState({ verify: OLD });
    });

    it('a destination save: empty while in flight, then the verdict of the answer', async () => {
      const answer = deferred<unknown>();
      api.setDestination.mockReturnValue(answer.promise);
      const saving = useBackupStore.getState().setDestination({ kind: 'local', path: '/d' });
      expect(useBackupStore.getState().verify).toBeNull();
      answer.resolve({ binary, settings, ready: false, verify: { ok: false, reason: 'network' } });
      await saving;
      expect(useBackupStore.getState().verify).toEqual({ ok: false, reason: 'network' });
    });

    it('a re-verify: empty while in flight, then the verdict of the answer', async () => {
      const answer = deferred<unknown>();
      api.verify.mockReturnValue(answer.promise);
      const verifying = useBackupStore.getState().verifyConnection();
      expect(useBackupStore.getState().verify).toBeNull();
      answer.resolve({ binary, settings, ready: true, verify: { ok: true } });
      await verifying;
      expect(useBackupStore.getState().verify).toEqual({ ok: true });
    });

    it('a save held back for the "repositories already live here" question stays empty', async () => {
      api.setDestination.mockResolvedValue({ binary, settings, ready: false, existingMachineIds: ['m-9'] });
      await useBackupStore.getState().setDestination({ kind: 'local', path: '/d' });
      expect(useBackupStore.getState().verify).toBeNull();
    });

    it('a refused save stays empty', async () => {
      api.setDestination.mockRejectedValue(new Error('Local destination does not exist'));
      await expect(useBackupStore.getState().setDestination({ kind: 'local', path: '/nope' })).rejects.toThrow();
      expect(useBackupStore.getState().verify).toBeNull();
    });

    it('a reconnect, successful or refused, leaves no verdict of the previous destination', async () => {
      api.reconnect.mockResolvedValue({ ok: false, rejected: 'wrong-password' });
      await useBackupStore.getState().reconnect({ destination: { kind: 'local', path: '/d' }, password: 'p' });
      expect(useBackupStore.getState().verify).toBeNull();

      useBackupStore.setState({ verify: OLD });
      api.reconnect.mockResolvedValue({ ok: true, settings, snapshotCount: 1 });
      api.status.mockResolvedValue({ binary, settings, ready: true });
      await useBackupStore.getState().reconnect({ destination: { kind: 'local', path: '/d' }, password: 'p' });
      expect(useBackupStore.getState().verify).toBeNull();
    });

    it('a plain status read still keeps the result (the existing rule)', async () => {
      api.status.mockResolvedValue({ binary, settings, ready: false });
      await useBackupStore.getState().load();
      expect(useBackupStore.getState().verify).toEqual(OLD);
    });
  });

  it('holds the minted password in memory only', async () => {
    api.setDestination.mockResolvedValue({
      binary,
      settings,
      ready: false,
      password: 'one-time-secret-value',
    });
    await useBackupStore.getState().setDestination({ kind: 'local', path: '/d' });

    expect(useBackupStore.getState().revealedPassword).toBe('one-time-secret-value');
    // Nothing is persisted by the browser — the owner's own storage is the only copy.
    expect(localStorage.getItem('revealedPassword')).toBeNull();
    expect(JSON.stringify(localStorage)).not.toContain('one-time-secret-value');
    expect(JSON.stringify(sessionStorage)).not.toContain('one-time-secret-value');
  });

  it('discards the password in the same step that opens the gate', async () => {
    useBackupStore.setState({ revealedPassword: 'one-time-secret-value' });
    api.acknowledgePassword.mockResolvedValue({
      binary,
      settings: { ...settings, passwordAcknowledged: true },
      ready: false,
    });

    await useBackupStore.getState().acknowledgePassword();

    expect(useBackupStore.getState().revealedPassword).toBeNull();
    expect(useBackupStore.getState().settings?.passwordAcknowledged).toBe(true);
  });

  it('re-reveals through the server, and reports nothing to show', async () => {
    api.revealPassword.mockResolvedValue({ password: 'stored-secret' });
    await useBackupStore.getState().revealPassword();
    expect(useBackupStore.getState().revealedPassword).toBe('stored-secret');

    api.revealPassword.mockResolvedValue({ reason: 'not-configured' });
    await useBackupStore.getState().revealPassword();
    expect(useBackupStore.getState().revealedPassword).toBeNull();
  });

  it('clears the busy flag even when a call rejects', async () => {
    api.verify.mockRejectedValue(new Error('network down'));
    await useBackupStore.getState().verifyConnection();
    expect(useBackupStore.getState().isBusy).toBe(false);
  });

  // RU-13.5 v2 #11: the screens fire these and forget them — the store is where a failure is
  // told, and the promise resolves so nothing is left unhandled.
  it('reports a failed fire-and-forget request instead of dropping it', async () => {
    const actions: Array<[() => void, () => Promise<void>]> = [
      [() => api.verify.mockRejectedValue(new Error('down')), () => useBackupStore.getState().verifyConnection()],
      [() => api.setEnabled.mockRejectedValue(new Error('down')), () => useBackupStore.getState().setEnabled(true)],
      [() => api.revealPassword.mockRejectedValue(new Error('down')), () => useBackupStore.getState().revealPassword()],
      [() => api.startRun.mockRejectedValue(new Error('down')), () => useBackupStore.getState().startRun()],
      [() => api.cancelRun.mockRejectedValue(new Error('down')), () => useBackupStore.getState().cancelRun()],
      [
        () => api.startRestore.mockRejectedValue(new Error('down')),
        () => useBackupStore.getState().startRestore({ snapshotId: 's1', mode: 'in-place' } as never),
      ],
      [
        () => api.reconnect.mockRejectedValue(new Error('down')),
        () => useBackupStore.getState().reconnect({ destination: { kind: 'local', path: '/d' }, password: 'p' }),
      ],
      [() => api.ackLossAlert.mockRejectedValue(new Error('down')), () => useBackupStore.getState().acknowledgeLossAlert('a', 'b')],
      [
        () => api.dismissLossDetectionFailure.mockRejectedValue(new Error('down')),
        () => useBackupStore.getState().dismissLossDetectionFailure(1),
      ],
    ];
    for (const [arrange, act] of actions) {
      vi.mocked(toast.error).mockClear();
      arrange();
      await expect(act()).resolves.toBeUndefined();
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(useBackupStore.getState().isBusy).toBe(false);
    }
  });

  it('keeps rejecting the save its caller reports itself', async () => {
    api.setDestination.mockRejectedValue(new Error('down'));
    await expect(useBackupStore.getState().setDestination({ kind: 'local', path: '/d' })).rejects.toThrow('down');
    expect(toast.error).not.toHaveBeenCalled();
  });

  // RU-13.5 v2 #4: adopting another repository leaves nothing of the previous one on screen.
  it('drops the previous repository\'s password and re-reads readiness after a reconnect', async () => {
    useBackupStore.setState({ revealedPassword: 'old-repository-password', ready: false });
    const adopted = { ...settings, machineId: 'machine-2', passwordAcknowledged: true };
    api.reconnect.mockResolvedValue({ ok: true, settings: adopted, snapshotCount: 3 });
    api.status.mockResolvedValue({ binary, settings: adopted, ready: true });

    await useBackupStore.getState().reconnect({ destination: { kind: 'local', path: '/d' }, password: 'p' });

    const state = useBackupStore.getState();
    expect(state.revealedPassword).toBeNull();
    expect(state.ready).toBe(true);
    expect(state.settings?.machineId).toBe('machine-2');
  });

  // RU-13.4 v2 #29: a disconnect absorbs the destination-less envelope and drops what was the
  // disconnected repository's — its verdict, revealed password, snapshots and procedure.
  it('a disconnect absorbs the envelope and drops what belonged to the disconnected repository', async () => {
    useBackupStore.setState({
      settings: { ...settings, destination: { kind: 'local', path: '/d' }, repositoryPath: '/d/hammoc/machine-1' },
      ready: true,
      verify: { ok: true },
      revealedPassword: 'old-repository-password',
      snapshots: [{ id: 'aaaaaaaa', foreign: false, paths: ['/p'], time: 1 }],
      maintenanceGuidance: { repositoryPath: '/d/hammoc/machine-1', destinationKind: 'local', steps: [] },
    });
    const disconnected = { ...settings, machineId: 'machine-2', hasCredentials: false };
    api.disconnectDestination.mockResolvedValue({ binary, settings: disconnected, ready: false, schedule: {} });

    await useBackupStore.getState().disconnectDestination();

    const state = useBackupStore.getState();
    expect(api.disconnectDestination).toHaveBeenCalledTimes(1);
    expect(state.settings?.destination).toBeUndefined();
    expect(state.settings?.machineId).toBe('machine-2');
    expect(state.ready).toBe(false);
    expect(state.schedule).toEqual({});
    expect(state.verify).toBeNull();
    expect(state.revealedPassword).toBeNull();
    expect(state.snapshots).toBeNull();
    expect(state.maintenanceGuidance).toBeNull();
  });

  it('a failed disconnect rejects for the screen to report', async () => {
    api.disconnectDestination.mockRejectedValue(new Error('down'));
    await expect(useBackupStore.getState().disconnectDestination()).rejects.toThrow('down');
    expect(useBackupStore.getState().isBusy).toBe(false);
  });

  it('leaves the password and readiness alone when a reconnect is refused', async () => {
    useBackupStore.setState({ revealedPassword: 'kept', ready: true });
    api.reconnect.mockResolvedValue({ ok: false, rejected: 'wrong-password' });
    await useBackupStore.getState().reconnect({ destination: { kind: 'local', path: '/d' }, password: 'p' });
    expect(useBackupStore.getState().revealedPassword).toBe('kept');
    expect(api.status).not.toHaveBeenCalled();
  });

  // RU-13.5 v2 #5: commands from an earlier read are never shown while a fresh read runs.
  it('drops the earlier procedure as soon as a new read starts', async () => {
    useBackupStore.setState({ maintenanceGuidance: { repositoryPath: 'A', destinationKind: 'local', steps: [] } });
    let answer: (value: unknown) => void = () => {};
    api.maintenanceGuidance.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const pending = useBackupStore.getState().loadMaintenanceGuidance();
    expect(useBackupStore.getState().maintenanceGuidance).toBeNull();
    answer({ ok: true, guidance: { repositoryPath: 'B', destinationKind: 'local', steps: [] } });
    await pending;
    expect(useBackupStore.getState().maintenanceGuidance?.repositoryPath).toBe('B');
  });

  it('holds a failed status read as state instead of leaving the rejection unhandled', async () => {
    // The corrupt-backup.json path: the server answers 500 on purpose rather than minting a new
    // machine id. The screen needs that reason, not an empty binary status.
    api.status.mockRejectedValue(new Error('Backup settings file is present but unreadable'));
    await expect(useBackupStore.getState().load()).resolves.toBeUndefined();

    const state = useBackupStore.getState();
    expect(state.loadError).toBe('Backup settings file is present but unreadable');
    expect(state.binary).toBeNull();
    expect(state.isLoading).toBe(false);

    // A later successful read clears it.
    api.status.mockResolvedValue({ binary, settings, ready: false });
    await useBackupStore.getState().load();
    expect(useBackupStore.getState().loadError).toBeNull();
  });
});

describe('backupStore — the run half (Story 49.2)', () => {
  const idle = { status: 'idle' as const, report: { unclassified: [], ignored: [] } };

  beforeEach(() => {
    vi.clearAllMocks();
    socket.reset();
    useBackupStore.setState({ run: idle, firstBackupPrompt: false, targetsRejection: null });
  });

  it('subscribes once no matter how many mounts ask, and detaches when the last one leaves', () => {
    // SettingsPage mounts the section twice (desktop pane + mobile accordion). Without the
    // refcount, every progress event would be handled twice.
    const releaseA = useBackupStore.getState().subscribe();
    const releaseB = useBackupStore.getState().subscribe();

    expect(socket.count('backup:progress')).toBe(1);

    releaseA();
    expect(socket.count('backup:progress')).toBe(1); // one mount still watching
    releaseB();
    expect(socket.count('backup:progress')).toBe(0);
  });

  it('applies a pushed progress frame', () => {
    const release = useBackupStore.getState().subscribe();
    socket.emit('backup:progress', {
      status: 'running',
      progress: { percentDone: 0.5, errorCount: 0 },
      report: { unclassified: [], ignored: [] },
    });
    expect(useBackupStore.getState().run.status).toBe('running');
    expect(useBackupStore.getState().run.progress?.percentDone).toBe(0.5);
    release();
  });

  it('re-syncs over REST on reconnect', async () => {
    // A socket that was down for ten seconds missed every transition in those ten seconds;
    // progress frames alone could never say that the round already finished.
    api.status.mockResolvedValue({
      binary,
      settings,
      ready: true,
      run: { status: 'succeeded', report: { unclassified: [], ignored: [] } },
    });
    const release = useBackupStore.getState().subscribe();

    socket.emit('connect', undefined);
    await vi.waitFor(() => expect(useBackupStore.getState().run.status).toBe('succeeded'));
    release();
  });

  // RU-13.5 v2 #2: a REST reading taken before a pushed frame must not overwrite that frame.
  it('a status read that started before the round ended does not undo the ending', async () => {
    const release = useBackupStore.getState().subscribe();
    let answer: (value: unknown) => void = () => {};
    api.status.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const pending = useBackupStore.getState().load();

    socket.emit('backup:progress', { status: 'succeeded', report: { unclassified: [], ignored: [] } });
    answer({ binary, settings, ready: true, run: { status: 'running', report: { unclassified: [], ignored: [] } } });
    await pending;

    expect(useBackupStore.getState().run.status).toBe('succeeded');
    // The rest of the envelope is still taken.
    expect(useBackupStore.getState().ready).toBe(true);
    release();
  });

  // RU-13.5 v2 #23: the pre-start check is its own visible wait, not only a greyed screen.
  it('marks the start request as out until it answers — accepted, refused or failed', async () => {
    for (const settleWith of [
      (answer: (v: unknown) => void) => answer({ started: true, run: { status: 'running', report: { unclassified: [], ignored: [] } } }),
      (answer: (v: unknown) => void) => answer({ started: false, requiresFirstBackupAck: true, run: idle }),
      (_answer: (v: unknown) => void, fail: (e: unknown) => void) => fail(new Error('down')),
    ]) {
      let answer: (value: unknown) => void = () => {};
      let fail: (err: unknown) => void = () => {};
      api.startRun.mockReturnValue(new Promise((resolve, reject) => ((answer = resolve), (fail = reject))));
      const pending = useBackupStore.getState().startRun();
      expect(useBackupStore.getState().isStartingRun).toBe(true);
      settleWith(answer, fail);
      await pending;
      expect(useBackupStore.getState().isStartingRun).toBe(false);
    }
  });

  it('a start answer arriving after the round already ended keeps the ending', async () => {
    const release = useBackupStore.getState().subscribe();
    let answer: (value: unknown) => void = () => {};
    api.startRun.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const pending = useBackupStore.getState().startRun();

    socket.emit('backup:progress', { status: 'running', report: { unclassified: [], ignored: [] } });
    socket.emit('backup:progress', { status: 'failed', report: { unclassified: [], ignored: [] } });
    answer({ started: true, run: { status: 'running', report: { unclassified: [], ignored: [] } } });
    await pending;

    expect(useBackupStore.getState().run.status).toBe('failed');
    release();
  });

  it('with no frame in between, the REST reading wins — a restarted server reads idle', async () => {
    useBackupStore.setState({ run: { status: 'running', report: { unclassified: [], ignored: [] } } });
    api.status.mockResolvedValue({ binary, settings, ready: true, run: idle });
    await useBackupStore.getState().load();
    expect(useBackupStore.getState().run.status).toBe('idle');
  });

  // RU-13.5 v2 #3: the reconnect re-sync takes the whole status, not just run + schedule.
  it('re-syncs the summary and readiness on reconnect too', async () => {
    const alert = { fromId: 'a', toId: 'b', removed: 9914, detectedAt: 1, acknowledged: false };
    useBackupStore.setState({ settings, ready: false, existingMachineIds: ['other'] });
    api.status.mockResolvedValue({
      binary,
      settings: { ...settings, lossAlert: alert },
      ready: true,
      run: { status: 'succeeded', report: { unclassified: [], ignored: [] } },
    });
    const release = useBackupStore.getState().subscribe();

    socket.emit('connect', undefined);
    await vi.waitFor(() => expect(useBackupStore.getState().settings?.lossAlert).toEqual(alert));
    expect(useBackupStore.getState().ready).toBe(true);
    // A held-back save's prompt is not status — a reconnect does not answer it.
    expect(useBackupStore.getState().existingMachineIds).toEqual(['other']);
    release();
  });

  // SR-D v2 #21: an acknowledgement that landed while a status read was in flight is newer.
  it('a status read that started before an alert acknowledgement does not raise the alert again', async () => {
    const alert = { fromId: 'a', toId: 'b', removed: 9914, detectedAt: 1, acknowledged: false };
    useBackupStore.setState({ settings: { ...settings, lossAlert: alert } });
    let answerRead: (payload: unknown) => void = () => undefined;
    api.status.mockReturnValue(new Promise((r) => { answerRead = r; }));
    api.ackLossAlert.mockResolvedValue({ settings: { ...settings, lossAlert: { ...alert, acknowledged: true } } });
    const release = useBackupStore.getState().subscribe();

    // A round ended: the store re-reads status — the reading still has the unacknowledged alert.
    socket.emit('backup:progress', { status: 'succeeded', report: { unclassified: [], ignored: [] } });
    // The person acknowledges before that read answers.
    await useBackupStore.getState().acknowledgeLossAlert('a', 'b');
    answerRead({ binary, settings: { ...settings, lossAlert: alert }, ready: true });
    await new Promise((r) => setTimeout(r, 0));

    expect(useBackupStore.getState().settings?.lossAlert?.acknowledged).toBe(true);
    release();
  });

  it('keeps run state when a mutation envelope carries none', async () => {
    // Only GET /status carries `run`. Blanking it on every other response would erase the
    // progress of a round that is still going.
    useBackupStore.setState({
      run: { status: 'running', report: { unclassified: [], ignored: [] } },
    });
    api.setEnabled.mockResolvedValue({ binary, settings, ready: true });

    await useBackupStore.getState().setEnabled(true);
    expect(useBackupStore.getState().run.status).toBe('running');
  });

  it('raises the first-backup prompt only when the server asks for it', async () => {
    api.startRun.mockResolvedValue({ started: false, requiresFirstBackupAck: true, run: idle });
    await useBackupStore.getState().startRun();
    expect(useBackupStore.getState().firstBackupPrompt).toBe(true);

    api.startRun.mockResolvedValue({ started: true, run: { ...idle, status: 'running' } });
    await useBackupStore.getState().startRun(true);
    expect(useBackupStore.getState().firstBackupPrompt).toBe(false);
    expect(api.startRun).toHaveBeenLastCalledWith(true);
  });

  it('surfaces a refused classification instead of swallowing it', async () => {
    api.setTargets.mockResolvedValue({ settings, rejected: 'protected-entry' });
    await useBackupStore.getState().classifyEntry('global', 'config.json', 'include');
    expect(useBackupStore.getState().targetsRejection).toBe('protected-entry');

    api.setTargets.mockResolvedValue({ settings });
    await useBackupStore.getState().classifyEntry('global', 'mystery.json', 'include');
    expect(useBackupStore.getState().targetsRejection).toBeNull();
  });
});

// RU-13.5 v2 verify8 신규-A: a refused restore attempt answers the unchanged server state, whose
// last round may be an earlier successful restore — that round's outcome is not this attempt's.
describe('backupStore — a refused restore attempt vs the previous restore round', () => {
  const report = { unclassified: [], ignored: [] };
  const previous = {
    status: 'succeeded' as const,
    operation: 'restore' as const,
    restoreDetail: { snapshotId: 'bbbbbbbb', mode: 'in-place' as const },
    result: { snapshotId: 'bbbbbbbb' },
    report,
  };
  const request = { snapshotId: 'b'.repeat(64), mode: 'in-place' as const, confirmOverwrite: true };

  beforeEach(() => {
    vi.clearAllMocks();
    socket.reset();
    useBackupStore.setState({
      run: previous as never,
      restoreRejection: null,
      restoreActiveSessions: null,
      restoreRoundSuperseded: false,
    });
  });

  it.each([
    ['active-sessions', { count: 1 }],
    ['snapshot-missing', undefined],
  ] as const)('a %s refusal marks the previous round as not this attempt\'s', async (rejected, activeSessions) => {
    api.startRestore.mockResolvedValue({
      started: false,
      rejected,
      ...(activeSessions ? { activeSessions } : {}),
      run: previous,
    });
    await useBackupStore.getState().startRestore(request);
    const state = useBackupStore.getState();
    expect(state.restoreRejection).toBe(rejected);
    // The server state itself is kept — only its standing as this attempt's outcome goes.
    expect(state.run.status).toBe('succeeded');
    expect(state.restoreRoundSuperseded).toBe(true);
  });

  it('folds the previous round away while the attempt is in flight, and lets a started round through', async () => {
    let answer!: (value: unknown) => void;
    api.startRestore.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const pending = useBackupStore.getState().startRestore(request);
    expect(useBackupStore.getState().restoreRoundSuperseded).toBe(true);

    answer({ started: true, run: { ...previous, status: 'running', result: undefined } });
    await pending;
    expect(useBackupStore.getState().restoreRoundSuperseded).toBe(false);
    expect(useBackupStore.getState().run.status).toBe('running');
  });

  it('a new restore round pushed after the refusal clears it and shows that round', async () => {
    const release = useBackupStore.getState().subscribe();
    try {
      api.startRestore.mockResolvedValue({ started: false, rejected: 'active-sessions', activeSessions: { count: 1 }, run: previous });
      await useBackupStore.getState().startRestore(request);

      socket.emit('backup:progress', { status: 'running', operation: 'restore', report });
      let state = useBackupStore.getState();
      expect(state.restoreRejection).toBeNull();
      expect(state.restoreActiveSessions).toBeNull();
      expect(state.restoreRoundSuperseded).toBe(false);

      api.status.mockResolvedValue({ binary, settings, ready: true });
      socket.emit('backup:progress', { ...previous, restoreDetail: { snapshotId: 'cccccccc', mode: 'in-place' } });
      state = useBackupStore.getState();
      expect(state.run.restoreDetail?.snapshotId).toBe('cccccccc');
      expect(state.restoreRoundSuperseded).toBe(false);
    } finally {
      release();
    }
  });

  // RU-13.5 v2 verify9 신규-C: a newer restore round that reaches this tab by a status read —
  // the screen opening again, or the socket reconnecting — is as new as a pushed frame.
  describe('a newer restore round delivered by a status read', () => {
    const newer = {
      ...previous,
      startedAt: 2,
      restoreDetail: { snapshotId: 'cccccccc', mode: 'in-place' as const },
      result: { snapshotId: 'cccccccc' },
    };
    const refuse = async () => {
      api.startRestore.mockResolvedValue({ started: false, rejected: 'active-sessions', activeSessions: { count: 1 }, run: previous });
      await useBackupStore.getState().startRestore(request);
      expect(useBackupStore.getState().restoreRoundSuperseded).toBe(true);
    };

    it('the read when the screen opens clears the refusal and shows that round', async () => {
      await refuse();
      api.status.mockResolvedValue({ binary, settings, ready: true, run: newer });
      await useBackupStore.getState().load();
      const state = useBackupStore.getState();
      expect(state.run.restoreDetail?.snapshotId).toBe('cccccccc');
      expect(state.restoreRoundSuperseded).toBe(false);
      expect(state.restoreRejection).toBeNull();
      expect(state.restoreActiveSessions).toBeNull();
    });

    it('the re-read after a reconnect clears it too', async () => {
      const release = useBackupStore.getState().subscribe();
      try {
        await refuse();
        api.status.mockResolvedValue({ binary, settings, ready: true, run: newer });
        socket.emit('connect', undefined);
        await vi.waitFor(() => expect(useBackupStore.getState().run.restoreDetail?.snapshotId).toBe('cccccccc'));
        const state = useBackupStore.getState();
        expect(state.restoreRoundSuperseded).toBe(false);
        expect(state.restoreRejection).toBeNull();
      } finally {
        release();
      }
    });

    it('re-reading the very round the refusal stood in front of leaves the refusal standing', async () => {
      await refuse();
      api.status.mockResolvedValue({ binary, settings, ready: true, run: previous });
      await useBackupStore.getState().load();
      const state = useBackupStore.getState();
      expect(state.restoreRoundSuperseded).toBe(true);
      expect(state.restoreRejection).toBe('active-sessions');
      expect(state.restoreActiveSessions).toEqual({ count: 1 });
    });
  });

  it('a backup round frame leaves the restore refusal standing', async () => {
    const release = useBackupStore.getState().subscribe();
    try {
      api.startRestore.mockResolvedValue({ started: false, rejected: 'not-ready', run: previous });
      await useBackupStore.getState().startRestore(request);

      socket.emit('backup:progress', { status: 'running', operation: 'backup', report });
      expect(useBackupStore.getState().restoreRejection).toBe('not-ready');
    } finally {
      release();
    }
  });
});

describe('backupStore — the schedule half (Story 49.3)', () => {
  const idle = { status: 'idle' as const, report: { unclassified: [], ignored: [] } };

  beforeEach(() => {
    vi.clearAllMocks();
    socket.reset();
    useBackupStore.setState({ run: idle, schedule: {}, settings: null });
  });

  it('saves the interval, then refreshes the server-computed schedule view', async () => {
    const saved = { ...settings, schedule: { interval: '6h' as const, consecutiveFailures: 0 } };
    api.setSchedule.mockResolvedValue({ settings: saved });
    api.status.mockResolvedValue({
      binary,
      settings: saved,
      ready: false,
      run: idle,
      schedule: { nextDueAt: 1234 },
    });

    await useBackupStore.getState().setScheduleInterval('6h');

    expect(api.setSchedule).toHaveBeenCalledWith('6h');
    expect(useBackupStore.getState().settings?.schedule.interval).toBe('6h');
    // Only the server computes nextDueAt — the store re-reads instead of guessing.
    expect(useBackupStore.getState().schedule).toEqual({ nextDueAt: 1234 });
  });

  it('absorbs the schedule view from a status read', async () => {
    api.status.mockResolvedValue({
      binary,
      settings,
      ready: false,
      run: idle,
      schedule: { lastSkip: { at: 5, reason: 'overlap' } },
    });
    await useBackupStore.getState().load();
    expect(useBackupStore.getState().schedule.lastSkip?.reason).toBe('overlap');
  });

  it('re-reads status when a pushed frame is terminal — scheduled rounds ride the same event', async () => {
    const after = { ...settings, schedule: { interval: '6h' as const, lastSuccessAt: 99, consecutiveFailures: 0 } };
    api.status.mockResolvedValue({ binary, settings: after, ready: true, run: idle, schedule: { nextDueAt: 77 } });
    const release = useBackupStore.getState().subscribe();

    socket.emit('backup:progress', {
      status: 'succeeded',
      report: { unclassified: [], ignored: [] },
    });

    await vi.waitFor(() => {
      expect(useBackupStore.getState().settings?.schedule.lastSuccessAt).toBe(99);
      expect(useBackupStore.getState().schedule).toEqual({ nextDueAt: 77 });
    });
    release();
  });

  it('does not re-read on a mere progress frame', async () => {
    const release = useBackupStore.getState().subscribe();
    socket.emit('backup:progress', {
      status: 'running',
      progress: { percentDone: 0.4, errorCount: 0 },
      report: { unclassified: [], ignored: [] },
    });
    expect(api.status).not.toHaveBeenCalled();
    release();
  });
});
