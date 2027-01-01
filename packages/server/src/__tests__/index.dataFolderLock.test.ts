/**
 * RU-13.1 v2 #45 — the server entry point claims the data folder BEFORE any boot work: a
 * second server on the same data folder is refused without having touched the shared state
 * (log level, setup code, doc/skill syncs, the context-builder runner, the Codex copy).
 * Every module the entry point wires is mocked; only the boot order is under test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  acquire: vi.fn(),
  applyStoredServerLogLevel: vi.fn(async () => {}),
  ensureSetupCode: vi.fn(() => ({ code: 'c', pinned: false })),
  createApp: vi.fn(async () => () => {}),
  syncBundledDocs: vi.fn(async () => {}),
  syncOnBoot: vi.fn(async () => {}),
  ensureRunner: vi.fn(async () => {}),
  prepareOnBoot: vi.fn(async () => {}),
  resetPassword: vi.fn(async () => {}),
  logError: vi.fn(),
}));

vi.mock('../env.js', () => ({}));
vi.mock('../config/index.js', () => ({ config: { server: { port: 3999, host: '127.0.0.1' }, terminal: { enabled: false } } }));
vi.mock('../utils/envPath.js', () => ({ applyEnvPathNormalization: vi.fn() }));
vi.mock('../utils/bundledBinaryModelSupport.js', () => ({ prepareBundledEngineResolution: vi.fn() }));
vi.mock('../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: m.logError, debug: vi.fn() }),
  getEffectiveLogLevel: vi.fn(() => 1),
}));
vi.mock('../services/dataFolderLock.js', () => ({
  acquireDataFolderLock: m.acquire,
  describeDataFolderLockRefusal: () => ['✗ Another Hammoc server is already using this data folder: /h/.hammoc'],
}));
vi.mock('../cli/passwordSetup.js', () => ({ resetPassword: m.resetPassword }));
vi.mock('../services/preferencesApplyService.js', () => ({ applyStoredServerLogLevel: m.applyStoredServerLogLevel }));
vi.mock('../services/setupCodeService.js', () => ({ ensureSetupCode: m.ensureSetupCode }));
vi.mock('../services/authConfigService.js', () => ({
  AuthConfigService: class {
    isPasswordConfigured() {
      return false;
    }
    getConfig() {
      return null;
    }
  },
}));
vi.mock('../app.js', () => ({ createApp: m.createApp }));
vi.mock('../services/manualSyncService.js', () => ({ syncBundledDocs: m.syncBundledDocs }));
vi.mock('../services/bundledSkillsSyncService.js', () => ({ bundledSkillsSyncService: { syncOnBoot: m.syncOnBoot } }));
vi.mock('../services/contextBuilderService.js', () => ({ contextBuilderService: { ensureRunner: m.ensureRunner } }));
vi.mock('../services/codexInstallService.js', () => ({ codexInstallService: { prepareOnBoot: m.prepareOnBoot } }));
vi.mock('../handlers/websocket.js', () => ({ initializeWebSocket: vi.fn(async () => {}), shutdownEngineResidency: vi.fn(async () => {}) }));
vi.mock('../services/representativeNewsService.js', () => ({ wireRepresentativeNewsSignals: vi.fn() }));
vi.mock('../services/notificationService.js', () => ({ notificationService: { reload: vi.fn(async () => {}) } }));
vi.mock('../services/webPushService.js', () => ({ webPushService: { init: vi.fn(async () => {}) } }));
vi.mock('../services/accountInfoService.js', () => ({ accountInfoService: { initOnStartup: vi.fn(async () => {}) } }));
vi.mock('../services/accountStorageService.js', () => ({ accountStorageService: { verifyStoreIntegrity: vi.fn(async () => {}) } }));
vi.mock('../services/ptyService.js', () => ({ ptyService: { destroyAll: vi.fn() } }));
vi.mock('../services/cliSessionPool.js', () => ({ cliSessionPool: { destroyAll: vi.fn() } }));
vi.mock('../utils/systemHealthMonitor.js', () => ({ systemHealthMonitor: { start: vi.fn() } }));
vi.mock('../services/backupScheduleService.js', () => ({ backupScheduleService: { start: vi.fn(), stop: vi.fn() } }));
vi.mock('../services/backupLossMonitorService.js', () => ({ backupLossMonitorService: { start: vi.fn(), stop: vi.fn() } }));
vi.mock('../services/backupCapacityService.js', () => ({ backupCapacityService: { start: vi.fn(), stop: vi.fn() } }));
vi.mock('../services/promptScheduleService.js', () => ({ promptScheduleService: { start: vi.fn(), stop: vi.fn(), activeRunnerResumes: vi.fn() } }));
vi.mock('../services/diskSpaceMonitor.js', () => ({ diskSpaceMonitor: { start: vi.fn(), stop: vi.fn() } }));
vi.mock('../services/claudeSessionDeadlineWatcher.js', () => ({ claudeSessionDeadlineWatcher: { start: vi.fn(), stop: vi.fn() } }));
vi.mock('../services/projectRelocationService.js', () => ({ getProjectRelocationService: vi.fn(async () => ({})), saveOwnWritesForRestart: vi.fn() }));
vi.mock('../services/scriptRunnerProductWiring.js', () => ({
  installProductRunnerOptions: vi.fn(),
  preregisterRunnerLocks: vi.fn(),
  restoreRunnerInstances: vi.fn(async () => {}),
}));
vi.mock('../services/scriptRunnerHubService.js', () => ({
  scriptRunnerHub: { install: vi.fn(), onProjectRestored: vi.fn(), flushTraces: vi.fn() },
  setRunnerAutoResumeReader: vi.fn(),
}));
vi.mock('../services/scriptRunner/isolationAvailability.js', () => ({ getScriptIsolationStatus: vi.fn(async () => ({})) }));
vi.mock('../services/orphanEngineCleanup.js', () => ({ cleanupOrphanEngines: vi.fn(async () => {}), forgetServerRun: vi.fn() }));

class ExitCalled extends Error {}
const EVENTS = ['uncaughtException', 'unhandledRejection', 'exit', 'SIGTERM', 'SIGINT'] as const;
let listenersBefore: Map<string, Array<(...args: never[]) => unknown>>;
let exitSpy: ReturnType<typeof vi.spyOn>;
const argvBefore = process.argv;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  listenersBefore = new Map(EVENTS.map((e) => [e, [...process.listeners(e as never)]]));
  let first = true;
  // The first exit stops main(); later ones (main's own catch) only record.
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    if (first) {
      first = false;
      throw new ExitCalled(String(code));
    }
    return undefined as never;
  }) as never);
});

afterEach(() => {
  exitSpy.mockRestore();
  process.argv = argvBefore;
  for (const e of EVENTS) {
    const before = listenersBefore.get(e) ?? [];
    for (const l of process.listeners(e as never)) {
      if (!before.includes(l)) process.removeListener(e, l as never);
    }
  }
});

describe('RU-13.1 v2 #45 — boot claims the data folder first', () => {
  it('a refused second server exits 1 with the data-folder message and starts no boot work', async () => {
    m.acquire.mockResolvedValue({ ok: false, lockPath: '/h/.hammoc/server.lock', owner: null, via: 'process' });
    await import('../index.js');
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled());

    expect(exitSpy.mock.calls[0]).toEqual([1]);
    expect(m.acquire).toHaveBeenCalledWith({ port: 3999, bindHost: '127.0.0.1' });
    expect(m.logError.mock.calls.flat().join('\n')).toContain('already using this data folder');
    for (const work of [
      m.applyStoredServerLogLevel,
      m.ensureSetupCode,
      m.createApp,
      m.syncBundledDocs,
      m.syncOnBoot,
      m.ensureRunner,
      m.prepareOnBoot,
    ]) {
      expect(work).not.toHaveBeenCalled();
    }
  });

  it('--reset-password works without the data-folder lock (a server may be running)', async () => {
    process.argv = [...argvBefore, '--reset-password'];
    await import('../index.js');
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled());

    expect(m.resetPassword).toHaveBeenCalled();
    expect(exitSpy.mock.calls[0]).toEqual([0]);
    expect(m.acquire).not.toHaveBeenCalled();
  });
});
