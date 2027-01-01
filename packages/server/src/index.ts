import './env.js'; // must be first: sets NODE_ENV default before any module reads it
import { createServer } from 'http';
import { createServer as createHttpsServer } from 'https';
import { createConnection } from 'net';
import fs from 'fs';
import os from 'os';
import { createApp } from './app.js';
import { initializeWebSocket, shutdownEngineResidency, getIO } from './handlers/websocket.js';
import { wireRepresentativeNewsSignals } from './services/representativeNewsService.js';
import { AuthConfigService } from './services/authConfigService.js';
import { ensureSetupCode } from './services/setupCodeService.js';
import { notificationService } from './services/notificationService.js';
import { applyStoredServerLogLevel } from './services/preferencesApplyService.js';
import { webPushService } from './services/webPushService.js';
import { accountInfoService } from './services/accountInfoService.js';
import { accountStorageService } from './services/accountStorageService.js';
import { syncBundledDocs } from './services/manualSyncService.js';
import { bundledSkillsSyncService } from './services/bundledSkillsSyncService.js';
import { contextBuilderService } from './services/contextBuilderService.js';
import { codexInstallService } from './services/codexInstallService.js';
import { resetPassword } from './cli/passwordSetup.js';
import { createLogger, getEffectiveLogLevel } from './utils/logger.js';
import { ptyService } from './services/ptyService.js';
import { cliSessionPool } from './services/cliSessionPool.js';
import { LogLevel, SETUP_CODE_QUERY_PARAM } from '@hammoc/shared';
import {
  firstLanIPv4,
  hostForUrl,
  isExternalBinding,
  isLoopbackHost,
  reachableHosts,
} from './utils/networkUtils.js';
import { systemHealthMonitor } from './utils/systemHealthMonitor.js';
import { backupScheduleService } from './services/backupScheduleService.js';
import { backupRunService } from './services/backupRunService.js';
import { backupLossMonitorService } from './services/backupLossMonitorService.js';
import { backupCapacityService } from './services/backupCapacityService.js';
import { promptScheduleService } from './services/promptScheduleService.js';
import { diskSpaceMonitor } from './services/diskSpaceMonitor.js';
import { claudeSessionDeadlineWatcher } from './services/claudeSessionDeadlineWatcher.js';
import { g2Service } from './services/g2/g2Service.js';
import { getProjectRelocationService, saveOwnWritesForRestart } from './services/projectRelocationService.js';
import { relocationGate } from './services/projectRelocationGate.js';
import { claudeTranscriptCache } from './services/claudeTranscriptCache.js';
import {
  installProductRunnerOptions,
  preregisterRunnerLocks,
  restoreRunnerInstances,
} from './services/scriptRunnerProductWiring.js';
import { scriptRunnerHub, setRunnerAutoResumeReader } from './services/scriptRunnerHubService.js';
import { getScriptIsolationStatus } from './services/scriptRunner/isolationAvailability.js';
import { cleanupOrphanEngines, forgetServerRun } from './services/orphanEngineCleanup.js';
import { acquireDataFolderLock, describeDataFolderLockRefusal } from './services/dataFolderLock.js';
import { applyEnvPathNormalization } from './utils/envPath.js';
import { prepareBundledEngineResolution } from './utils/bundledBinaryModelSupport.js';
import { config } from './config/index.js';
import { resumeAfterSafeRestart } from './controllers/serverController.js';
import path from 'path';

// Must run before any child process is spawned (SDK CLI → plugin MCP, hooks,
// PTY, git) so children inherit a Windows-form PATH even when the server was
// launched from Git Bash/MSYS (Story BS-12 / ISSUE-109).
applyEnvPathNormalization();

// Before anything listens or connects (RU-02 v2 #7): diagnostic reports stop reverse-resolving
// network handles on the main thread, and the engine binary's libc check is settled while no
// connection is open — every SDK query() then names the bundled engine instead of letting the
// SDK look it up (and build a report) per call.
prepareBundledEngineResolution();

const log = createLogger('server');

// Capture uncaught crashes to log file before process dies.
// EPIPE from a closed PTY pipe is non-fatal — the PTY teardown path already
// handles the exit; letting the read-side EPIPE bubble up and kill the server
// is a regression from node-pty 1.0.0 (prebuilt-multiarch absorbed it internally).
//
// Rate-limited on purpose. The real fix for a write-to-dead-PTY storm is the
// pool's guarded write (cliSessionPool.guardPtyWrites), but this handler is the
// last line that swallows EPIPE — so it must be self-limiting. On 2026-09-01 an
// unguarded writer re-threw EPIPE every event-loop tick and this handler logged
// each one, writing ~200M identical lines (22GB) and nearly filling the disk. A
// future unguarded source must never do that again: log at most once per 5s.
let epipeWindowStart = 0;
let epipeSuppressed = 0;
process.on('uncaughtException', (error) => {
  if ((error as NodeJS.ErrnoException).code === 'EPIPE') {
    const now = Date.now();
    if (now - epipeWindowStart > 5000) {
      const tail = epipeSuppressed > 0 ? ` (+${epipeSuppressed} more suppressed in the last 5s)` : '';
      log.warn(`Ignored non-fatal EPIPE (closed pipe): ${error.message}${tail}`);
      epipeWindowStart = now;
      epipeSuppressed = 0;
    } else {
      epipeSuppressed++;
    }
    return;
  }
  log.error('UNCAUGHT EXCEPTION — process will exit:', error.message);
  log.error('Stack:', error.stack ?? '(no stack)');
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  const stack = reason instanceof Error ? reason.stack : undefined;
  log.error('UNHANDLED REJECTION:', msg);
  if (stack) log.error('Stack:', stack);
});

const PORT = config.server.port;
const HOST = config.server.host;

function loadTlsCerts(): { key: Buffer; cert: Buffer } | null {
  const homeDir = os.homedir();
  const keyPath = path.join(homeDir, '.hammoc', 'key.pem');
  const certPath = path.join(homeDir, '.hammoc', 'cert.pem');
  try {
    if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
      return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
    }
  } catch {
    // fall through to HTTP
  }
  return null;
}

/**
 * Probe whether any process is already listening on `host:port`. Windows
 * lets a process bind to `127.0.0.1:PORT` while another binds to
 * `0.0.0.0:PORT` — EADDRINUSE never fires, but connections get split
 * across the two listeners depending on which address the client used.
 * This helper TCP-probes the ports that would alias ours so we can warn
 * and refuse to start when a stale instance is still alive.
 */
function probePortInUse(host: string, port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (inUse: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(inUse);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/** Resolve all hostnames whose bindings could silently coexist with ours. */
function conflictingHosts(bindHost: string, localIP: string | null): string[] {
  const hosts = new Set<string>();
  // Always probe loopback — another process on 127.0.0.1 would shadow us for localhost traffic.
  hosts.add('127.0.0.1');
  // If we're binding to the wildcard, also probe a real LAN IP. A specific-IP
  // bind by another process would still let our wildcard listen() succeed on
  // Windows, but clients hitting that IP would reach the other process.
  if ((bindHost === '0.0.0.0' || bindHost === '::') && localIP) {
    hosts.add(localIP);
  }
  // If we're binding to a specific non-loopback host, make sure no wildcard
  // listener on 127.0.0.1 shadows localhost traffic.
  if (bindHost !== '0.0.0.0' && bindHost !== '::' && bindHost !== '127.0.0.1') {
    hosts.add(bindHost);
  }
  return [...hosts];
}

/** CLI 옵션 파싱 */
function parseCliOptions(): { resetPassword: boolean } {
  return {
    resetPassword: process.argv.includes('--reset-password'),
  };
}

async function main() {
  const options = parseCliOptions();

  // --reset-password 옵션 처리 — a one-shot CLI action, not a server: it never takes the
  // data-folder lock, so it works while a server is running.
  if (options.resetPassword) {
    await resetPassword();
    process.exit(0);
  }

  // RU-13.1 v2 #45: one live server per data folder, claimed BEFORE any boot work — a
  // server that is refused must not have touched the shared state first (log level, setup
  // code, doc/skill syncs, the context-builder runner, the Codex copy). The port check
  // below has another job (a server of ANOTHER home shadowing this port).
  const dataFolder = await acquireDataFolderLock({ port: Number(PORT), bindHost: HOST });
  if (!dataFolder.ok) {
    for (const line of describeDataFolderLockRefusal(dataFolder)) log.error(line);
    process.exit(1);
  }
  const dataFolderLock = dataFolder.lock;
  // Every exit path passes 'exit' (signals, the in-app restart/update, a boot failure).
  process.on('exit', () => dataFolderLock.release());
  dataFolderLock.startHeartbeat((current) => {
    log.error(
      '✗ Another Hammoc server took over this data folder' +
        (current ? ` (pid ${current.pid} on host ${current.host}, port ${current.port})` : '') +
        ' while this one was not responding. Exiting so the two do not both run it.',
    );
    process.exit(1);
  });

  const authConfig = new AuthConfigService();

  // Story BS-6: the debug panel's stored server log level outlives a restart (LOG_LEVEL is
  // the level without one). First, so the rest of the boot already logs at that level.
  await applyStoredServerLogLevel();

  // Password not configured: the web onboarding sets it, gated by a one-time
  // setup code (services/setupCodeService.ts). Made now so it exists before the
  // first request; printed with the setup URL once the server is listening.
  if (!authConfig.isPasswordConfigured()) {
    ensureSetupCode({ quiet: true });
  }

  // Load persisted API key from config.json if not already in env
  if (!process.env.ANTHROPIC_API_KEY) {
    const cfg = authConfig.getConfig() as Record<string, unknown> | null;
    if (cfg && typeof cfg === 'object' && typeof (cfg as Record<string, unknown>).anthropicApiKey === 'string') {
      process.env.ANTHROPIC_API_KEY = (cfg as Record<string, unknown>).anthropicApiKey as string;
      log.info('Loaded ANTHROPIC_API_KEY from config.json');
    }
  }

  // Create Express app (async for session secret loading)
  const app = await createApp();

  // Create HTTP or HTTPS server based on TLS cert availability
  const tlsCerts = loadTlsCerts();
  const isHttps = !!tlsCerts;
  const httpServer = tlsCerts ? createHttpsServer(tlsCerts, app) : createServer(app);

  // Initialize WebSocket (async for session middleware - Story 2.5)
  await initializeWebSocket(httpServer);
  // Story 63.2: unread writes re-read that project's Hami news and announce it.
  wireRepresentativeNewsSignals();

  // Load notification settings from preferences and initialize web push
  notificationService.reload().catch(() => {
    // Silent — env var config still works as fallback
  });
  webPushService.init().catch(() => {
    // Silent — web push will initialize on first use
  });

  // Fetch Claude Code account info once at startup (fire-and-forget). While it holds no account,
  // the service watches for the engine writing a login identity later and says so to every tab.
  accountInfoService.onInfoUpdated(() => getIO().emit('account:info-updated'));
  void accountInfoService.initOnStartup();

  // Verify the credential ledger once per process (Story BS-17 AC11). This is the only place
  // allowed to spend a profile lookup on establishing who really owns the live credential —
  // and the only detection that reaches "the owner's token was already rotated before the
  // contamination happened", which no local computation can see. Fire-and-forget: it waits for
  // the ledger lock, but nothing waits for it, so boot is never delayed or blocked by it — and
  // the method swallows its own failures (like initOnStartup above), so `void` here does not
  // lean on the process-wide unhandledRejection net to keep that promise.
  void accountStorageService.verifyStoreIntegrity({ allowNetwork: true, wait: true });

  // Sync bundled Hammoc agent-facing docs (manual shards + internals) into
  // ~/.hammoc/docs/ so the agent can reference them via absolute path from
  // any project, regardless of cwd (fire-and-forget).
  void syncBundledDocs();

  // Story 40.6 (Epic 40): sync bundled skills into the hammoc plugin bundle, register the
  // bundle in the plugin catalog, and (re)write the plugin manifest — the single boot-time
  // writer of ~/.claude/plugins/hammoc/* state. Best-effort, fire-and-forget — a failure
  // never blocks startup, and the runtime MCP injection is independent.
  void bundledSkillsSyncService.syncOnBoot();

  // Story 62.2: write the shared context-builder runner (~/.hammoc/bin) from this build, so
  // every project's SessionStart entry runs this version. Each launch re-checks it too.
  void contextBuilderService.ensureRunner().catch((err: unknown) => {
    log.warn(`could not write the shared context-builder runner at startup: ${String(err)}`);
  });

  // Story BS-41: prepare the pinned Codex copy — remove stale versions when it is present,
  // download it in the background for a user who was already using Codex. Fire-and-forget:
  // boot never waits for the large download (MANAGED_CODEX_DOWNLOAD_MB), and a failure is only logged and shown in the
  // Codex status (the user retries with [Install]) — the method never throws.
  void codexInstallService.prepareOnBoot();

  // Pre-flight port check. Windows allows `127.0.0.1:PORT` and `0.0.0.0:PORT`
  // to coexist in separate processes (no EADDRINUSE), which silently splits
  // traffic across two sockets — same-origin clients sync fine, but clients
  // landing on different addresses end up on different socket.io instances.
  // Probe competing hosts and refuse to start when anything answers.
  const probeHosts = conflictingHosts(HOST, firstLanIPv4());
  const probeResults = await Promise.all(
    probeHosts.map(async (host) => ({ host, inUse: await probePortInUse(host, Number(PORT)) })),
  );
  const conflicts = probeResults.filter((r) => r.inUse);
  if (conflicts.length > 0) {
    log.error(
      `✗ Port ${PORT} is already in use by another process on ${conflicts.map((c) => c.host).join(', ')}.`,
    );
    log.error(
      '  Another Hammoc server (or an integration-test launcher) is probably still running. ' +
      'Windows lets the new bind succeed silently, but connections split across instances and ' +
      'cross-origin sync breaks. Stop the other process, then retry.',
    );
    log.error('  Find the owner with: netstat -ano | findstr ":' + PORT + '"');
    process.exit(1);
  }

  // Listen with retry logic for EADDRINUSE (Windows port release delay on tsx watch restart)
  const MAX_RETRIES = 5;
  const RETRY_DELAY_MS = 1000;

  function startListening(attempt: number) {
    httpServer.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && attempt < MAX_RETRIES) {
        log.info(`Port ${PORT} in use, retrying in ${RETRY_DELAY_MS}ms... (attempt ${attempt + 1}/${MAX_RETRIES})`);
        setTimeout(() => startListening(attempt + 1), RETRY_DELAY_MS);
      } else {
        log.error('Failed to start server:', err);
        process.exit(1);
      }
    });

    httpServer.listen(Number(PORT), HOST, () => {
      const isProduction = process.env.NODE_ENV === 'production';
      const protocol = isHttps ? 'https' : 'http';
      const hosts = reachableHosts(HOST);
      const urlOf = (host: string) => `${protocol}://${hostForUrl(host)}:${PORT}`;
      log.info(`Hammoc Server running on:`);
      for (const host of hosts) log.info(`  ${isLoopbackHost(host) ? 'Local:  ' : 'Network:'} ${urlOf(host)}`);
      if (isHttps) log.info(`  TLS:     enabled (certs from ~/.hammoc/)`);
      log.info(`  Mode:    ${isProduction ? 'production (serving static client files)' : 'development'}`);
      log.info(`  Log:     ${LogLevel[getEffectiveLogLevel()]} → ${path.resolve(process.cwd(), 'logs')}`);

      if (!authConfig.isPasswordConfigured()) {
        // The code proves the person choosing the first password can see this
        // console (or the log file) — the link carries it so they need not type it.
        const { code, pinned } = ensureSetupCode({ quiet: true });
        const query = pinned ? '' : `?${SETUP_CODE_QUERY_PARAM}=${encodeURIComponent(code)}`;
        log.info('  First-time setup — choose the admin password in the browser:');
        hosts.forEach((host, i) => log.info(`    ${i === 0 ? 'Open:' : 'or:  '}        ${urlOf(host)}/onboarding${query}`));
        log.info(`    Setup code:  ${pinned ? '(the value of HAMMOC_SETUP_CODE)' : code}`);
      }

      // Story 17.5: Security warning for terminal access on external interfaces
      if (isExternalBinding(HOST) && config.terminal.enabled) {
        log.warn(
          '⚠️  SECURITY WARNING: Server is bound to an external interface (%s) with terminal enabled. ' +
          'Remote clients may attempt to access the terminal. ' +
          'Consider setting TERMINAL_ENABLED=false or binding to localhost.',
          HOST
        );
      }
    });
  }

  // Story 54.1: script-runner session locks are re-registered BEFORE the
  // server accepts any connection — a restart must leave no window in which a
  // stopped instance's sessions take user input. Synchronous; reads only the
  // lock tables and the metas they name (nothing when no runner root exists).
  installProductRunnerOptions();
  // Story 54.3: the hub's per-instance trace sinks, before any runner exists.
  scriptRunnerHub.install();
  preregisterRunnerLocks();

  startListening(0);

  // Story 54.1: the instance lists load after listen without blocking the boot
  // (the lock half is already in place), and the engines a crashed previous
  // server left behind are cleaned up. Both swallow their own failures.
  // Story 54.3: each restored project is announced to the hub (list
  // broadcast + retention pass).
  // Story 50.1/55.4 ordering: the prompt scheduler's boot catch-up is started
  // from this promise's settlement (below), because a runner-resume
  // reservation judged BEFORE the instance list is restored reads "instance
  // no longer exists" and fails permanently (the episode guard then blocks
  // re-booking too).
  // RU-14.3 v2 #4: the orphan cleanup starts first — a restored runner's
  // recovery judgment waits for it (orphanCleanupSettled).
  void cleanupOrphanEngines();
  const runnerRestoreDone = restoreRunnerInstances(undefined, (projectSlug) => scriptRunnerHub.onProjectRestored(projectSlug));
  // Story BS-53: a safe restart left a record of what it held — the queues go back now (each
  // conversation it asked to stop gets a continue turn first), the paused runs once their
  // lists are restored. Read once and deleted; nothing to do on an ordinary boot.
  void resumeAfterSafeRestart(runnerRestoreDone)
    .catch((err) => log.warn(`safe-restart resume failed: ${err instanceof Error ? err.message : String(err)}`));
  // RU-14.2 v2 #4 (owner decision 2026-10-27): the script-isolation probe runs
  // once in the background now, so the first launch finds its verdict ready
  // (an async child — it never blocks the event loop; launches asked while it
  // runs share it). Never rejects.
  void getScriptIsolationStatus();

  // Passive health sampling (event-loop lag + CPU/memory). Feeds the
  // diagnostic log lines on abnormal socket disconnects and suppressed
  // history delivery — see utils/systemHealthMonitor.ts for the rationale.
  systemHealthMonitor.start();

  // Story 49.3: backup scheduler — a machine-level concern, so it lives on the server
  // lifecycle next to the health sampler, not in socket setup. Its first check is the
  // boot catch-up for cycles missed while Hammoc was off.
  // ISSUE-197: a backup round the last shutdown cut starts again first — it takes the backup
  // lock before the catch-up can, so the catch-up never overwrites its mark.
  void backupRunService.resumeInterrupted().catch((err: unknown) => {
    log.warn(`the cut backup round could not start again: ${err instanceof Error ? err.message : String(err)}`);
  });
  backupScheduleService.start();

  // Story 49.5: mass-loss monitor — same lifecycle as the scheduler. A round-finished
  // subscriber only: no poller, no scan, no timer of its own.
  backupLossMonitorService.start();

  // Story 49.6: capacity meter — same lifecycle. A round-finished subscriber plus a manual
  // refresh route; no poller, no timer of its own.
  backupCapacityService.start();

  // Disk-space monitor (2026-10-11): a full disk silently drops conversation
  // records. Machine-level, on the same lifecycle; its first check runs now.
  diskSpaceMonitor.start();

  // RU-13.3 v2 #8: the Claude login's absolute deadline reaches the phone a day ahead —
  // past it every unattended turn fails. Unref'd hourly read; its first check runs now.
  claudeSessionDeadlineWatcher.start();

  // ISSUE-193: the G2 glasses accessory — machine-level, on the same lifecycle. Does nothing
  // while off; on, it joins the relay and reaches this server over loopback (listening by now).
  void g2Service.start();

  // Story 50.1: prompt-schedule scheduler — a machine-level concern on the same
  // lifecycle as the backup scheduler. Its first check is the boot catch-up for
  // reservations that came due (within grace) while Hammoc was off. Started
  // only after the runner instance restore settles (see above) so that
  // catch-up never misreads a not-yet-restored runner instance as gone;
  // restoreRunnerInstances swallows its own failures, so this always runs.
  setRunnerAutoResumeReader((projectSlug) => promptScheduleService.activeRunnerResumes(projectSlug));
  // Story BS-35 (AC20): moves the relocation tool left unfinished (a crash mid-apply, an
  // incomplete rollback/undo) are found BEFORE the scheduler's boot catch-up, so their
  // projects' reservations are deferred instead of firing into half-moved records. A
  // failed detection only logs — like the runner restore, it never holds the scheduler.
  const unfinishedRelocationsChecked = getProjectRelocationService()
    .then((service) => service.detectUnfinishedOnBoot())
    .catch((err) => log.warn(`unfinished-relocation check skipped: ${err instanceof Error ? err.message : String(err)}`));
  // Story 66.2 (AC 4): once per start, the on-disk Claude transcript copies nothing reads any
  // more — Claude Code deletes sessions past its cleanup period on its own, and their copies
  // would stay forever. After the relocation check, so a half-moved project's folders are skipped.
  void unfinishedRelocationsChecked
    .then(() => claudeTranscriptCache.sweepOrphanCopies((slug) => relocationGate.isUnfinishedSlug(slug)))
    .catch((err) => log.warn(`transcript copy sweep skipped: ${err instanceof Error ? err.message : String(err)}`));
  // RU-09.1.1 v2 #38 · #41: a project's records Hammoc wrote under a name from before it named
  // folders like the engine take the engine's name — after the runner restore (a move reloads its runners) and
  // before the schedules, whose ledger names the project by that slug. It never throws.
  void Promise.allSettled([runnerRestoreDone, unfinishedRelocationsChecked])
    .then(() => getProjectRelocationService().then((service) => service.adoptEngineSlugs()))
    .catch((err) => log.warn(`record names not checked: ${err instanceof Error ? err.message : String(err)}`))
    .then(() => promptScheduleService.start());

  // Graceful shutdown: release port before process exits (critical for --watch restart on Windows)
  const shutdown = () => {
    // Before anything closes: RU-09.1.1 v2 #42 — what the engines write as they go is Hammoc's.
    saveOwnWritesForRestart();
    ptyService.destroyAll();
    cliSessionPool.destroyAll();
    // Story 49.3: unref'd, so this is about --watch double-start hygiene, not hang risk.
    backupScheduleService.stop();
    // Story 49.5: unsubscribe the mass-loss monitor for the same --watch hygiene.
    backupLossMonitorService.stop();
    // Story 49.6: unsubscribe the capacity meter — same hygiene.
    backupCapacityService.stop();
    // Unref'd too — the same --watch double-start hygiene.
    diskSpaceMonitor.stop();
    claudeSessionDeadlineWatcher.stop();
    // ISSUE-193: close the relay connection and the loopback client.
    g2Service.stop();
    // Story 50.1: unref'd, so this is --watch double-start hygiene, like 49.3.
    promptScheduleService.stop();
    // Story 38.7: stop the idle sweep + close every resident SDK engine (clean
    // control-channel teardown). Not awaited here — the 2s force-exit backstops it —
    // but the exit below waits for it: an engine still closing when the process exits
    // gets the SDK's exit SIGTERM, which on POSIX stops the background work the
    // process-survival setting hands over (RU-01.1.1 v2 #14).
    const enginesClosed = shutdownEngineResidency().catch(() => {});
    // Story 54.1: a clean exit leaves no dead run for the next boot to scan.
    forgetServerRun();
    httpServer.close(() => { void enginesClosed.then(() => process.exit(0)); });
    // Force exit if close hangs longer than 2s
    setTimeout(() => process.exit(0), 2000).unref();
  };
  // Execution trees are snapshotted on a short debounce — write the pending
  // ones on EVERY exit path (the signals below, the in-app restart/update exit).
  process.on('exit', () => {
    scriptRunnerHub.flushTraces();
    // The in-app restart and update exit without the signals (RU-09.1.1 v2 #42).
    saveOwnWritesForRestart();
  });
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((error) => {
  log.error('Failed to start server:', error);
  process.exit(1);
});
