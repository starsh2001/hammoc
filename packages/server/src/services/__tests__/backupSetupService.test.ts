/**
 * Story BS-39: the next-step judgment (every branch) and the input-request ledger (one request
 * per session, replaced by a newer one, cleared only by the id it was opened for).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupBinaryStatus, BackupSettingsSummary } from '@hammoc/shared';

const emit = vi.fn();
const to = vi.fn(() => ({ emit }));
vi.mock('../../handlers/websocket.js', () => ({ getIO: () => ({ to }) }));
const notice = vi.hoisted(() => ({ viewing: 0, sent: [] as Array<{ sessionId: string; projectSlug?: string }> }));
vi.mock('../notificationService.js', () => ({
  notificationService: {
    shouldNotify: (count: number) => count === 0,
    notifyBackupSetupInput: async (input: { sessionId: string; projectSlug?: string }) => { notice.sent.push(input); },
  },
}));
vi.mock('../viewerPresenceService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../viewerPresenceService.js')>();
  const viewerPresence = new actual.ViewerPresenceService();
  viewerPresence.countViewing = () => notice.viewing;
  return { viewerPresence };
});

const { backupSetupInputLedger, nextBackupSetupStep } = await import('../backupSetupService.js');
const { viewerPresence } = await import('../viewerPresenceService.js');

const binary: BackupBinaryStatus = {
  installed: true,
  versionSupported: true,
  minVersion: '0.17.0',
  setupCommands: { install: '' },
  connectorInstalled: false,
};

function summary(over: Partial<BackupSettingsSummary> = {}): BackupSettingsSummary {
  return {
    machineId: 'm',
    destination: { kind: 'local', path: 'E:\\b' },
    hasCredentials: true,
    lastVerifiedAt: 1,
    passwordAcknowledged: true,
    enabled: true,
    includeFileHistory: false,
    classificationDecisions: { global: {}, project: {} },
    schedule: { interval: 'daily', consecutiveFailures: 0, lastSuccessAt: 1 },
    lossThresholds: {} as BackupSettingsSummary['lossThresholds'],
    capacityThresholds: {},
    ...over,
  };
}

const idle = { status: 'idle' as const };

describe('nextBackupSetupStep', () => {
  it.each([
    ['install-restic', summary(), { ...binary, installed: false }],
    ['install-restic', summary(), { ...binary, versionSupported: false }],
    ['choose-destination', summary({ destination: undefined }), binary],
    ['install-connector', summary({ destination: { kind: 'nas', protocol: 'sftp', address: 'n', user: 'u' } }), binary],
    ['enter-credentials', summary({ destination: { kind: 'nas', protocol: 'ftp', address: 'n', user: 'u' }, hasCredentials: false }), { ...binary, connectorInstalled: true }],
    ['verify', summary({ lastVerifiedAt: undefined }), binary],
    ['store-repository-password', summary({ passwordAcknowledged: false }), binary],
    ['enable', summary({ enabled: false }), binary],
    ['first-backup', summary({ schedule: { interval: 'daily', consecutiveFailures: 0 } }), binary],
    ['done', summary(), binary],
  ] as const)('→ %s', (step, s, b) => {
    expect(nextBackupSetupStep(s, b, idle)).toBe(step);
  });

  it('a backup round that just wrote a snapshot ends the setup, a restore does not', () => {
    const fresh = summary({ schedule: { interval: 'daily', consecutiveFailures: 0 } });
    expect(nextBackupSetupStep(fresh, binary, { status: 'partial' })).toBe('done');
    expect(nextBackupSetupStep(fresh, binary, { status: 'succeeded', operation: 'restore' })).toBe('first-backup');
  });
});

describe('backupSetupInputLedger', () => {
  beforeEach(() => {
    backupSetupInputLedger.resetForTests();
    emit.mockClear();
    to.mockClear();
  });

  it('holds one request per session and pushes it to that session\'s room', () => {
    const first = backupSetupInputLedger.request('s1', 'storage-credentials');
    const second = backupSetupInputLedger.request('s1', 'repository-password');
    expect(backupSetupInputLedger.get('s1')).toEqual(second);
    expect(backupSetupInputLedger.get('s2')).toBeNull();
    expect(to).toHaveBeenCalledWith('session:s1');
    expect(emit).toHaveBeenLastCalledWith('backup:setup-input', { sessionId: 's1', request: second });
    // The card opened for the replaced request cannot take the newer one down.
    expect(backupSetupInputLedger.resolve('s1', first.id)).toBe(false);
    expect(backupSetupInputLedger.get('s1')).toEqual(second);
  });

  it('RU-13.3 v2 #26: a card put up for a person who is not looking is told — never the secret, linked to the conversation', () => {
    notice.sent.length = 0;
    notice.viewing = 0;
    backupSetupInputLedger.request('s1', 'repository-password', 'proj');
    expect(notice.sent).toEqual([{ sessionId: 's1', projectSlug: 'proj' }]);
    // Someone has the conversation open: the card itself tells them.
    notice.viewing = 1;
    backupSetupInputLedger.request('s1', 'storage-credentials', 'proj');
    expect(notice.sent).toHaveLength(1);
  });

  describe('RU-01.2.1 v2 #39: a card opened while viewed is told once nobody views it', () => {
    const payOwed = () => {
      for (const { notice: owed } of viewerPresence.takeOwed(() => true)) owed();
    };
    beforeEach(() => {
      notice.sent.length = 0;
      notice.viewing = 1;
    });

    it('the re-judge sends the held notice once', async () => {
      backupSetupInputLedger.request('s1', 'repository-password', 'proj');
      expect(notice.sent).toHaveLength(0);
      notice.viewing = 0;
      payOwed();
      payOwed();
      await Promise.resolve();
      expect(notice.sent).toEqual([{ sessionId: 's1', projectSlug: 'proj' }]);
    });

    it('a card the person filled in first is owed nothing', async () => {
      const request = backupSetupInputLedger.request('s1', 'repository-password', 'proj');
      backupSetupInputLedger.resolve('s1', request.id);
      notice.viewing = 0;
      payOwed();
      await Promise.resolve();
      expect(notice.sent).toHaveLength(0);
    });

    it('a replaced card is owed nothing — only the newer one is', async () => {
      backupSetupInputLedger.request('s1', 'storage-credentials', 'proj');
      backupSetupInputLedger.request('s1', 'repository-password', 'proj');
      notice.viewing = 0;
      payOwed();
      await Promise.resolve();
      expect(notice.sent).toHaveLength(1);
    });

    it('a stale resolve (an older card id) keeps the newer card owed', async () => {
      const first = backupSetupInputLedger.request('s1', 'storage-credentials', 'proj');
      backupSetupInputLedger.request('s1', 'repository-password', 'proj');
      expect(backupSetupInputLedger.resolve('s1', first.id)).toBe(false);
      notice.viewing = 0;
      payOwed();
      await Promise.resolve();
      expect(notice.sent).toHaveLength(1);
    });
  });

  describe('RU-13.4 v2 #30: a card whose premise the settings no longer hold comes down', () => {
    const payOwed = () => {
      for (const { notice: owed } of viewerPresence.takeOwed(() => true)) owed();
    };
    beforeEach(() => {
      notice.sent.length = 0;
      notice.viewing = 1; // opened while viewed — the notice is owed, not sent
    });

    it('no destination (a disconnect): every card comes down, each room is told, no owed notice is sent', async () => {
      backupSetupInputLedger.request('s1', 'repository-password', 'proj');
      backupSetupInputLedger.request('s2', 'storage-credentials', 'proj');
      backupSetupInputLedger.withdrawStale({});
      expect(backupSetupInputLedger.get('s1')).toBeNull();
      expect(backupSetupInputLedger.get('s2')).toBeNull();
      expect(emit).toHaveBeenCalledWith('backup:setup-input', { sessionId: 's1', request: null });
      expect(emit).toHaveBeenCalledWith('backup:setup-input', { sessionId: 's2', request: null });
      notice.viewing = 0;
      payOwed();
      await Promise.resolve();
      expect(notice.sent).toHaveLength(0);
    });

    it('a local folder: only the storage-credentials card comes down', () => {
      backupSetupInputLedger.request('s1', 'storage-credentials');
      const password = backupSetupInputLedger.request('s2', 'repository-password');
      emit.mockClear();
      backupSetupInputLedger.withdrawStale({ destination: { kind: 'local', path: 'E:\\b' } });
      expect(backupSetupInputLedger.get('s1')).toBeNull();
      expect(backupSetupInputLedger.get('s2')).toEqual(password);
      expect(emit).toHaveBeenCalledTimes(1);
    });

    it('network storage: both kinds keep their card', () => {
      const credentials = backupSetupInputLedger.request('s1', 'storage-credentials');
      const password = backupSetupInputLedger.request('s2', 'repository-password');
      emit.mockClear();
      backupSetupInputLedger.withdrawStale({ destination: { kind: 's3', endpoint: 'https://s3.example', bucket: 'b' } });
      expect(backupSetupInputLedger.get('s1')).toEqual(credentials);
      expect(backupSetupInputLedger.get('s2')).toEqual(password);
      expect(emit).not.toHaveBeenCalled();
    });
  });

  // RU-13.5 v2 #21: a save's verdict belongs to the card, so every viewer sees it.
  it('a save outcome is pinned on the current card and pushed; a replaced card is not marked', () => {
    const first = backupSetupInputLedger.request('s1', 'storage-credentials');
    expect(backupSetupInputLedger.recordSaveOutcome('s1', first.id, { ok: false, reason: 'network' })).toBe(true);
    expect(backupSetupInputLedger.get('s1')).toEqual({ ...first, lastFailure: 'network' });
    expect(emit).toHaveBeenLastCalledWith('backup:setup-input', { sessionId: 's1', request: { ...first, lastFailure: 'network' } });

    // A passing save clears it.
    expect(backupSetupInputLedger.recordSaveOutcome('s1', first.id, { ok: true })).toBe(true);
    expect(backupSetupInputLedger.get('s1')).toEqual(first);

    // A save that lands after the AI raised a newer card does not mark the newer one.
    const second = backupSetupInputLedger.request('s1', 'storage-credentials');
    emit.mockClear();
    expect(backupSetupInputLedger.recordSaveOutcome('s1', first.id, { ok: false, reason: 'network' })).toBe(false);
    expect(backupSetupInputLedger.get('s1')).toEqual(second);
    expect(emit).not.toHaveBeenCalled();
    // A new card starts without the old failure.
    expect(second.lastFailure).toBeUndefined();
  });

  it('resolving with the current id clears it and pushes the empty state', () => {
    const request = backupSetupInputLedger.request('s1', 'storage-credentials');
    expect(backupSetupInputLedger.resolve('s1', request.id)).toBe(true);
    expect(backupSetupInputLedger.get('s1')).toBeNull();
    expect(emit).toHaveBeenLastCalledWith('backup:setup-input', { sessionId: 's1', request: null });
  });
});
