import { Request, Response } from 'express';
import { execFile, execSync, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { isLocalIP, extractRequestIP, reachableHosts } from '../utils/networkUtils.js';
import { config } from '../config/index.js';
import { readDebugDefaults, type DebugDefaults } from '../utils/debugDefaults.js';
import { getHammocHomeRoot } from '../utils/harnessPaths.js';
import i18next from '../i18n.js';
import { SafeRestartError, SafeRestartPlanner } from '../services/safeRestartService.js';
import type { SafeRestartJobKind, SafeRestartKind, SafeRestartMode, SafeRestartStartRequest } from '@hammoc/shared';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Monorepo root: packages/server/src/controllers → ../../../..  (also works from dist/controllers)
const MONOREPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

// Resolve npm absolute path once at startup.
// Prefer deterministic process.execPath-based resolution (node and npm are co-located)
// over shell-based 'where' which can fail in MINGW64 or return non-.cmd entries.
let npmPath = 'npm';
if (process.platform === 'win32') {
  const candidate = path.join(path.dirname(process.execPath), 'npm.cmd');
  if (fs.existsSync(candidate)) {
    npmPath = candidate;
  } else {
    try {
      npmPath = execSync('where npm.cmd', { encoding: 'utf-8', timeout: 5000 }).trim().split(/\r?\n/)[0];
    } catch { /* keep bare 'npm' fallback */ }
  }
} else {
  try {
    npmPath = execSync('which npm', { encoding: 'utf-8', timeout: 5000 }).trim().split(/\r?\n/)[0];
  } catch { /* keep bare 'npm' fallback */ }
}

/** Filter warning lines from stderr so only real errors are shown to the user. */
function _stripWarnings(stderr: string): string {
  return stderr
    .split(/\r?\n/)
    .filter(line => !/^\s*(warn(ing)?[\s:]|⚠|A PostCSS plugin)/i.test(line))
    .join('\n')
    .trim();
}

// Detect dev mode: .git AND packages/server/src must both exist
const isDevMode = fs.existsSync(path.join(MONOREPO_ROOT, '.git'))
  && fs.existsSync(path.join(MONOREPO_ROOT, 'packages', 'server', 'src'));

// Read version from root package.json
function getPackageInfo(): { name: string; version: string } {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(MONOREPO_ROOT, 'package.json'), 'utf-8'));
    return { name: pkg.name || 'hammoc', version: pkg.version || '0.0.0' };
  } catch {
    return { name: 'hammoc', version: '0.0.0' };
  }
}

// In-memory build/update state
let buildState: { status: 'idle' | 'building' | 'updating' | 'failed'; error?: string } = { status: 'idle' };

/** Resolve Windows Terminal (wt.exe) path, returns null if not installed */
function findWindowsTerminal(): string | null {
  try {
    const result = execSync('where wt.exe', { encoding: 'utf-8', timeout: 3000 }).trim().split(/\r?\n/)[0];
    return result || null;
  } catch {
    return null;
  }
}

// Detect npx install: path contains _npx (npm's npx cache directory)
const isNpxInstall = MONOREPO_ROOT.includes('_npx');

/**
 * Launcher-managed mode: a desktop launcher spawned this server and owns its
 * lifecycle. Instead of self-respawning in a new terminal, the server exits
 * with an agreed code and the launcher performs the respawn/update.
 * The same env var doubles as the auth token for /api/server/* (see middleware/auth).
 */
export const LAUNCHER_EXIT_RESTART = 86;
export const LAUNCHER_EXIT_UPDATE = 87;

function isLauncherManaged(): boolean {
  return !!process.env.HAMMOC_LAUNCHER_TOKEN;
}

/**
 * Working directory for the update script — never inside the package being replaced. On
 * Windows a process whose cwd is the old package folder keeps it busy: npm's rename of that
 * folder fails EBUSY, the install rolls back and `&&` never starts the new server (the old one
 * has already exited). Otherwise this server's own cwd, so the new one starts where it did.
 */
function updateWorkDir(): string {
  const cwd = process.cwd();
  const rel = path.relative(MONOREPO_ROOT, cwd);
  const insidePackage = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  return insidePackage ? os.homedir() : cwd;
}

// MSYS2-specific vars that have no meaning outside of a Git Bash environment.
const MSYS2_ENV_KEYS = new Set(['MSYSTEM', 'MSYS', 'CYGWIN', 'MINGW_PREFIX', 'MINGW_CHOST', 'MINGW_PACKAGE_PREFIX', 'MSYS2_PATH_TYPE', 'SHLVL', 'OLDPWD']);

/**
 * The environment as cmd.exe batch `set K=V` lines that carry each value verbatim (PATH is
 * rebuilt by the caller). The unquoted form with every cmd special escaped by `^` keeps quotes
 * (`NODE_OPTIONS=--require "C:/Program Files/…"`), `&`, `|`, `<`, `>`, `^`, `(`, `)`; `%`
 * doubles. The old `set "K=V"` form had to delete quotes, since a quote ends it. A batch line
 * cannot hold a line break — a CR/LF in a value ended the line and ran the rest as a command —
 * so a variable with a line break or another control character is not carried (`skipped`).
 * Pair with `setlocal DisableDelayedExpansion` so `!` stays literal.
 */
export function windowsEnvSetLines(env: NodeJS.ProcessEnv): { lines: string[]; skipped: string[] } {
  const lines: string[] = [];
  const skipped: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || k === 'PATH' || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k) || MSYS2_ENV_KEYS.has(k)) continue;
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x08\x0a-\x1f]/.test(v)) {
      skipped.push(k);
      continue;
    }
    lines.push(`set ${k}=${v.replace(/[\^&|<>()"]/g, '^$&').replace(/%/g, '%%')}`);
  }
  return { lines, skipped };
}

/**
 * The in-app restart / update exit. It closes every resident engine first, as the signal
 * shutdown does (index.ts): an engine left open gets the SDK's exit teardown after this
 * process is gone, writes its exit housekeeping then, and nothing is left to keep the
 * conversation's times (RU-02 v2 verify10 #10). The 500 ms lets a spawned successor detach;
 * the 2 s cap is the signal shutdown's, and the successor's script waits 2 s before it starts.
 */
function exitAfterEnginesClose(code: number): void {
  const enginesClosed = import('../handlers/websocket.js')
    .then(({ shutdownEngineResidency }) => shutdownEngineResidency())
    .catch(() => {});
  const detached = new Promise<void>((resolve) => setTimeout(resolve, 500));
  const cap = new Promise<void>((resolve) => setTimeout(resolve, 2000));
  void Promise.race([Promise.all([enginesClosed, detached]), cap]).then(() => process.exit(code));
}

/**
 * Spawn a new process and exit the current server.
 * - 'prod'   → npm run prod (dev: build + start)
 * - 'start'  → npm run start (dev: the safe restart built already — Story BS-53)
 * - 'update' → global: npm install -g + hammoc / npx: npx hammoc@<version|latest>.
 *   A failed global install still starts the server: npm rolls the install back, so the
 *   version that was running comes up again instead of leaving no server at all (BS-53).
 *
 * Windows uses a cmd.exe batch script so the restarted server inherits a proper
 * Windows-format PATH. Git Bash converts PATH entries to POSIX format, which
 * cmd.exe cannot interpret — causing MCP servers (e.g. `npx @playwright/mcp`)
 * to fail with "'npx' is not recognized".
 */
function spawnAndExit(mode: 'prod' | 'start' | 'update', version?: string): void {
  if (isLauncherManaged()) {
    const code = mode === 'update' ? LAUNCHER_EXIT_UPDATE : LAUNCHER_EXIT_RESTART;
    console.log(`[server] Launcher-managed: exiting with code ${code} (${mode}); launcher performs the respawn.`);
    exitAfterEnginesClose(code);
    return;
  }

  const nodeDir = path.dirname(process.execPath);
  const toUnix = (p: string) => p.replace(/\\/g, '/');
  const { name } = getPackageInfo();
  const spec = `${name}@${version ?? 'latest'}`;
  // `prod` builds the checkout; `update` must stay out of the package it replaces.
  const workDir = mode === 'update' ? updateWorkDir() : MONOREPO_ROOT;

  // Shared helper: attach error/spawn handlers and unref
  function attachAndExit(child: ReturnType<typeof spawn>): void {
    child.on('error', (err) => {
      console.error('[server] Failed to spawn restart process:', err.message);
      buildState = { status: 'failed', error: `Spawn failed: ${err.message}` };
    });
    child.unref();
    // Wait until the child process is confirmed spawned before exiting.
    // Exiting too early (before detach completes) can kill the child on Windows.
    child.on('spawn', () => {
      console.log('[server] Child process spawned. Closing resident engines, then exiting.');
      exitAfterEnginesClose(0);
    });
  }

  if (process.platform === 'win32') {
    // Windows: write a .bat script and run it via cmd.exe instead of Git Bash.
    // This ensures the restarted server process has a Windows-format PATH so
    // cmd.exe subprocesses (including MCP plugin servers) can resolve `npx`.
    const scriptPath = path.join(os.tmpdir(), 'hammoc-restart.bat');

    let winCommand: string;
    if (mode === 'update') {
      if (isNpxInstall) {
        winCommand = `"${path.join(nodeDir, 'npx.cmd')}" ${spec}`;
      } else {
        // `&`, not `&&`: the server starts whether or not the install succeeded.
        winCommand = `"${npmPath}" install -g ${spec} & "${npmPath}" exec hammoc`;
      }
    } else {
      winCommand = `"${npmPath}" run ${mode}`;
    }

    // Propagate env vars via SET, verbatim (see windowsEnvSetLines).
    const env = windowsEnvSetLines(process.env);
    if (env.skipped.length > 0) {
      console.warn(`[server] Not carried into the restart (line break or control character in the value): ${env.skipped.join(', ')}`);
    }

    fs.writeFileSync(scriptPath, [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      ...env.lines,
      // Prepend Windows-format Node dir so npx/npm are found by cmd.exe
      `set "PATH=${nodeDir};%PATH%"`,
      // Always propagate the running port even if PORT was not in process.env
      `set "PORT=${config.server.port}"`,
      'timeout /t 2 /nobreak > nul',
      `cd /d "${workDir}"`,
      winCommand,
    ].join('\r\n'));

    // Prefer Windows Terminal (nicer UI) over a plain cmd window; fall back if not installed.
    const wtPath = findWindowsTerminal();
    const comspec = process.env.COMSPEC || 'cmd.exe';
    const child = wtPath
      ? spawn(wtPath, ['cmd', '/c', scriptPath], { cwd: workDir, detached: true, stdio: 'ignore' })
      : spawn(comspec, ['/c', 'start', '""', 'cmd.exe', '/c', scriptPath], { cwd: workDir, detached: true, stdio: 'ignore' });
    attachAndExit(child);
    return;
  }

  // Unix: bash script. Unpredictable name + owner-only mode: the script embeds
  // every env var (API keys included), so a fixed world-readable /tmp name let
  // other local users read the secrets and pre-create the path.
  const scriptPath = path.join(os.tmpdir(), `hammoc-restart-${crypto.randomBytes(8).toString('hex')}.sh`);

  let command: string;
  if (mode === 'update') {
    if (isNpxInstall) {
      command = `npx ${spec}`;
    } else {
      // `;`, not `&&`: the server starts whether or not the install succeeded.
      command = `"${toUnix(npmPath)}" install -g ${spec}; "${toUnix(npmPath)}" exec hammoc`;
    }
  } else {
    command = `"${toUnix(npmPath)}" run ${mode}`;
  }

  // Export all current environment variables so the restarted process inherits them.
  // - Filter names to valid bash identifiers (reject e.g. "PROGRAMFILES(X86)")
  // - Use single quotes to prevent bash expansion of $, `, etc.
  const bashSafe = (v: string) => "'" + v.replace(/'/g, "'\\''") + "'";
  const envExports = Object.entries(process.env)
    .filter(([k, v]) => v !== undefined && k !== 'PATH' && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k))
    // Strip \r and other control chars (except \t) that break bash parsing
    // eslint-disable-next-line no-control-regex
    .filter(([, v]) => !/[\x00-\x08\x0b-\x0c\x0e-\x1f]/.test(v!))
    .map(([k, v]) => `export ${k}=${bashSafe(v!.replace(/\r/g, ''))}`)
    .join('\n');

  fs.writeFileSync(scriptPath, [
    '#!/bin/bash',
    envExports,
    `export PATH="${toUnix(nodeDir)}:$PATH"`,
    `export PORT=${bashSafe(String(config.server.port))}`,
    'sleep 2',
    `cd "${toUnix(workDir)}"`,
    // Self-delete before the long-running command: bash holds the inode open,
    // and the secret-bearing file must not outlive its one use.
    'rm -f -- "$0"',
    command,
  ].join('\n'), { mode: 0o600 });

  attachAndExit(spawn('/bin/bash', [scriptPath], {
    cwd: workDir,
    detached: true,
    stdio: 'ignore',
  }));
}

// ── Story BS-53: safe restart ───────────────────────────────────────────────────────────

/** Where a safe restart writes what it carries over to the next server. */
function safeRestartRecordPath(): string {
  return path.join(getHammocHomeRoot(), 'safe-restart.json');
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const BUILD_TIMEOUT_MS = 15 * 60_000;

/**
 * Prepare an update while this server runs: install the version into a staging folder (it
 * must install here before anything stops — updateStaging.ts). Rejects with what failed.
 */
async function prepareUpdate(version: string): Promise<void> {
  const { stageUpdate, createNpmRunner } = await import('../services/updateStaging.js');
  await stageUpdate({
    name: getPackageInfo().name,
    version,
    stagingDir: path.join(getHammocHomeRoot(), 'update-staging'),
    runNpm: createNpmRunner(npmPath),
  });
}

/** Build the development checkout beside the running one (stagedBuild.ts). Rejects with what failed. */
async function prepareRebuild(): Promise<void> {
  const { buildStaged } = await import('../services/stagedBuild.js');
  await buildStaged(MONOREPO_ROOT, { timeoutMs: BUILD_TIMEOUT_MS });
}

/**
 * Exit into the next server. A development rebuild first swaps its staged build in; anything
 * that keeps the restart from starting puts the old build back and throws — this server stays.
 */
async function restartInto(next: { kind: 'rebuild' | 'update' | 'restart'; version?: string }): Promise<void> {
  let installed: { rollback(): void } | undefined;
  if (next.kind === 'rebuild') {
    const { installStagedBuild } = await import('../services/stagedBuild.js');
    installed = installStagedBuild(MONOREPO_ROOT);
  }
  try {
    spawnAndExit(next.kind === 'update' ? 'update' : 'start', next.version);
  } catch (err) {
    installed?.rollback();
    throw err;
  }
}

/** The latest published version, or null when the registry cannot say. */
async function latestPublishedVersion(): Promise<string | null> {
  const result = await checkForUpdate();
  return result.ok ? result.latestVersion : null;
}

/**
 * The modules the planner reads synchronously — the websocket handlers (they import half the
 * server; a static import here would close a cycle) and the runner registry. Loaded on first
 * use by {@link loadSafeRestartParts}, which every entry into a plan awaits first: a plan
 * exists only after they are in, so a read before that is a broken invariant, not a fallback.
 */
let wsParts: typeof import('../handlers/websocket.js') | undefined;
let runnerParts: typeof import('../services/scriptRunner/scriptRunnerRegistry.js') | undefined;
/** ISSUE-197: the services whose background work a plan waits for. */
let jobParts: {
  backup: typeof import('../services/backupRunService.js');
  relocation: typeof import('../services/projectRelocationGate.js');
  archive: typeof import('../services/projectArchiveService.js');
  imageCleanup: typeof import('../services/codexImageCleanupService.js');
} | undefined;

async function loadSafeRestartParts(): Promise<void> {
  wsParts ??= await import('../handlers/websocket.js');
  runnerParts ??= await import('../services/scriptRunner/scriptRunnerRegistry.js');
  jobParts ??= {
    backup: await import('../services/backupRunService.js'),
    relocation: await import('../services/projectRelocationGate.js'),
    archive: await import('../services/projectArchiveService.js'),
    imageCleanup: await import('../services/codexImageCleanupService.js'),
  };
}

/** Background work running now (ISSUE-197) — what a plan waits for and an immediate restart cuts. */
function listRestartJobs(): SafeRestartJobKind[] {
  if (!jobParts) throw new Error('safe-restart used before its modules were loaded');
  const jobs: SafeRestartJobKind[] = [];
  const backup = jobParts.backup.backupRunService;
  if (backup.isRunningOrPreparing()) jobs.push(backup.getState().operation === 'restore' ? 'restore' : 'backup');
  if (jobParts.relocation.relocationGate.isActive()) jobs.push('relocation');
  if (jobParts.archive.isProjectArchiveWorkRunning()) jobs.push('project-archive');
  if (jobParts.imageCleanup.codexImageCleanupService.getState().status === 'running') jobs.push('codex-image-cleanup');
  return jobs;
}

function ws(): typeof import('../handlers/websocket.js') {
  if (!wsParts) throw new Error('safe-restart used before its modules were loaded');
  return wsParts;
}

function runners(): typeof import('../services/scriptRunner/scriptRunnerRegistry.js') {
  if (!runnerParts) throw new Error('safe-restart used before its modules were loaded');
  return runnerParts;
}

export const safeRestartPlanner = new SafeRestartPlanner({
  listTurns: () => ws().listTurnsForRestart(),
  steer: (sessionId, content) => ws().steerSessionTurn(sessionId, content).then((r) => r.ok),
  stopTurn: (sessionId) => ws().stopTurnForRestart(sessionId),
  setHold: (on, lang) => ws().setRestartHold(on, lang),
  heldItemCount: () => ws().heldChainItemCount(),
  takeHeldItems: () => ws().takeHeldChainItems(),
  restoreItems: (sessionId, carried, lang) => ws().restoreChainItemsAfterRestart(sessionId, carried, lang),
  labelOf: (firstPrompt) => ws().foldConversationLabel(firstPrompt),
  listRunners: () => runners().sharedScriptRunnerRegistry.listAll(),
  listJobs: listRestartJobs,
  pauseRunner: async (projectSlug, instanceId) => {
    const { scriptRunnerHub } = await import('../services/scriptRunnerHubService.js');
    await scriptRunnerHub.pause(projectSlug, instanceId);
  },
  resumeRunner: async (projectSlug, instanceId) => {
    const { scriptRunnerHub } = await import('../services/scriptRunnerHubService.js');
    // Not a person's resume: a run an interjection holds stays for that person (59.x).
    await scriptRunnerHub.resume(projectSlug, instanceId, undefined, 'auto-resume');
  },
  resolveProjectPath: async (projectSlug) => {
    const { projectService } = await import('../services/projectService.js');
    return projectService.resolveOriginalPath(projectSlug);
  },
  broadcast: (status) => { ws().getIO().emit('server:safe-restart', status); },
  prepareUpdate,
  build: prepareRebuild,
  discardBuild: async () => {
    const { discardStagedBuild } = await import('../services/stagedBuild.js');
    discardStagedBuild(MONOREPO_ROOT);
  },
  // A launcher-managed server is respawned (and built, if at all) by its launcher.
  buildsHere: (kind) => kind === 'rebuild' && isDevMode && !isLauncherManaged(),
  restart: async ({ kind, version, debugMode }) => {
    const previousDebug = process.env.HAMMOC_DEBUG;
    if (typeof debugMode === 'boolean') {
      if (debugMode) process.env.HAMMOC_DEBUG = '1';
      else delete process.env.HAMMOC_DEBUG;
    }
    // A tab polling the restart must not read this (still running) server as the new one.
    buildState = { status: kind === 'update' ? 'updating' : 'building' };
    try {
      const builtHere = kind === 'rebuild' && isDevMode && !isLauncherManaged();
      await restartInto({ kind: kind === 'update' ? 'update' : builtHere ? 'rebuild' : 'restart', ...(version ? { version } : {}) });
    } catch (err) {
      if (previousDebug === undefined) delete process.env.HAMMOC_DEBUG;
      else process.env.HAMMOC_DEBUG = previousDebug;
      buildState = { status: 'idle' };
      throw err;
    }
  },
  recordPath: safeRestartRecordPath,
  text: (lang, key) => i18next.getFixedT(lang)(`server.safeRestart.${key}`),
  now: () => Date.now(),
});

/** Boot: carry on what a safe restart left (BS-53) once the runners are restored. */
export async function resumeAfterSafeRestart(runnersReady: Promise<unknown>): Promise<void> {
  await loadSafeRestartParts();
  await safeRestartPlanner.resumeFromRecord(runnersReady);
}

/** Refuse a plan the way the restart / update routes refuse theirs. */
function refuseSafeRestart(req: Request, res: Response, kind: SafeRestartKind): boolean {
  if (!isLocalIP(extractRequestIP(req))) {
    res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Local access only' } });
    return true;
  }
  if (kind === 'rebuild' && !isDevMode && !isLauncherManaged()) {
    res.status(403).json({ error: { code: 'DEV_ONLY', message: req.t!('server.error.rebuildDevOnly') } });
    return true;
  }
  if (kind === 'update' && isDevMode) {
    res.status(403).json({ error: { code: 'DEV_ONLY', message: req.t!('server.error.useRebuildInDev') } });
    return true;
  }
  if (buildState.status === 'building' || buildState.status === 'updating') {
    res.status(409).json({ error: { code: 'BUILD_IN_PROGRESS', message: req.t!('server.error.operationInProgress') } });
    return true;
  }
  return false;
}

function sendPlannerError(req: Request, res: Response, err: unknown): void {
  if (err instanceof SafeRestartError) {
    const status = err.code === 'UNKNOWN_TURN' ? 404 : 409;
    res.status(status).json({ error: { code: err.code, message: req.t!(`server.error.safeRestart.${err.code}`) } });
    return;
  }
  res.status(500).json({ error: { code: 'SAFE_RESTART_FAILED', message: err instanceof Error ? err.message : String(err) } });
}

export interface ServerInfo {
  isDevMode: boolean;
  isDebugMode: boolean;
  version: string;
  packageName: string;
  hostname: string;
  host: string;
  port: number;
  localIP: string | null;
  /** Debug mode only: each debug toggle's value when its preference is unset (env-derived), for the panel to show. */
  debugDefaults?: DebugDefaults;
}

/** Server environment info (GET /api/server/info) — shared with the MCP server-status tool (Story 61.9). */
export function readServerInfo(): ServerInfo {
  const { name, version } = getPackageInfo();
  const hostname = os.hostname();
  const port = config.server.port;
  const host = config.server.host;
  // The address other than localhost this bind answers on, if any
  const localIP = reachableHosts(host).find((h) => h !== 'localhost') ?? null;
  const info: ServerInfo = { isDevMode, isDebugMode: config.debug.enabled, version, packageName: name, hostname, host, port, localIP };
  if (config.debug.enabled) info.debugDefaults = readDebugDefaults();
  return info;
}

/** The in-memory build / update state (GET /api/server/build-status). */
export function readBuildStatus(): { status: 'idle' | 'building' | 'updating' | 'failed'; error?: string } {
  return { ...buildState };
}

export type UpdateCheckResult =
  | { ok: true; currentVersion: string; latestVersion: string; updateAvailable: boolean }
  /** A development checkout updates by rebuilding, not from the registry. */
  | { ok: false; reason: 'not-applicable' }
  | { ok: false; reason: 'registry-error' };

/**
 * Ask the npm registry for the latest published version and compare it with this one
 * (`npm view <pkg> version`, 30 s, no cache). The route keeps its local-IP gate.
 */
export function checkForUpdate(): Promise<UpdateCheckResult> {
  if (isDevMode) return Promise.resolve({ ok: false, reason: 'not-applicable' });
  const { name, version: currentVersion } = getPackageInfo();
  return new Promise((resolve) => {
    // shell:true joins command+args into one unquoted line, so a space in the
    // npm path ("C:\Program Files\nodejs\npm.cmd" — the default Windows
    // install) broke as `'C:\Program' is not recognized`. Quote the command.
    execFile(`"${npmPath}"`, ['view', name, 'version'], { timeout: 30_000, shell: true }, (err, stdout) => {
      if (err) {
        resolve({ ok: false, reason: 'registry-error' });
        return;
      }
      const latestVersion = stdout.trim();
      resolve({ ok: true, currentVersion, latestVersion, updateAvailable: latestVersion !== currentVersion });
    });
  });
}

export const serverController = {
  /** GET /api/server/info - server environment info */
  async info(_req: Request, res: Response): Promise<void> {
    res.json(readServerInfo());
  },

  /** POST /api/server/restart - rebuild & restart (dev only, local network only) */
  async restart(req: Request, res: Response): Promise<void> {
    const clientIP = extractRequestIP(req);
    if (!isLocalIP(clientIP)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Local access only' } });
      return;
    }
    // Launcher-managed servers may restart in any mode (the launcher respawns,
    // no rebuild happens). Otherwise restart implies a rebuild → dev only.
    if (!isDevMode && !isLauncherManaged()) {
      res.status(403).json({ error: { code: 'DEV_ONLY', message: req.t!('server.error.rebuildDevOnly') } });
      return;
    }
    if (buildState.status === 'building' || buildState.status === 'updating' || safeRestartActive()) {
      res.status(409).json({ error: { code: 'BUILD_IN_PROGRESS', message: req.t!('server.error.buildInProgress') } });
      return;
    }

    buildState = { status: 'building' };
    res.json({ message: req.t!('server.info.buildStarted') });

    const debugMode = req.body?.debugMode;
    const previousDebug = process.env.HAMMOC_DEBUG;
    const setDebug = (value: string | undefined) => {
      if (value === undefined) delete process.env.HAMMOC_DEBUG;
      else process.env.HAMMOC_DEBUG = value;
    };
    if (typeof debugMode === 'boolean') setDebug(debugMode ? '1' : undefined);

    // A launcher-managed server is respawned (and built, if at all) by its launcher. A
    // development checkout builds first, beside the running build (Story BS-53): the server
    // keeps serving meanwhile, and a failed build leaves it running on the build it has.
    const buildsHere = isDevMode && !isLauncherManaged();
    console.log(buildsHere ? '[restart] Building beside the running server, then restarting...' : '[restart] Restarting...');
    try {
      if (buildsHere) await prepareRebuild();
      await restartInto({ kind: buildsHere ? 'rebuild' : 'restart' });
    } catch (err) {
      // A failed build or restart script must not strand buildState at 'building' forever —
      // every later restart/update would 409. The tab polling reads 'failed' and says so.
      const message = err instanceof Error ? err.message : String(err);
      console.error('[restart] Not restarted:', message);
      setDebug(previousDebug);
      buildState = { status: 'failed', error: `Restart preparation failed: ${message}` };
    }
  },

  /** GET /api/server/check-update - check npm registry for newer version (local network only) */
  async checkUpdate(req: Request, res: Response): Promise<void> {
    const clientIP = extractRequestIP(req);
    if (!isLocalIP(clientIP)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Local access only' } });
      return;
    }
    const result = await checkForUpdate();
    if (!result.ok && result.reason === 'not-applicable') {
      res.status(501).json({ error: { code: 'NOT_APPLICABLE', message: req.t!('server.error.updateCheckDevOnly') } });
      return;
    }
    if (!result.ok) {
      res.status(502).json({ error: { code: 'REGISTRY_ERROR', message: req.t!('server.error.npmCheckFailed') } });
      return;
    }
    res.json({
      currentVersion: result.currentVersion,
      latestVersion: result.latestVersion,
      updateAvailable: result.updateAvailable,
    });
  },

  /** POST /api/server/update - npm update & restart (non-dev only, local network only) */
  async update(req: Request, res: Response): Promise<void> {
    const clientIP = extractRequestIP(req);
    if (!isLocalIP(clientIP)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Local access only' } });
      return;
    }
    if (isDevMode) {
      res.status(403).json({ error: { code: 'DEV_ONLY', message: req.t!('server.error.useRebuildInDev') } });
      return;
    }
    if (buildState.status === 'building' || buildState.status === 'updating' || safeRestartActive()) {
      res.status(409).json({ error: { code: 'UPDATE_IN_PROGRESS', message: req.t!('server.error.operationInProgress') } });
      return;
    }

    const requested = req.body?.version;
    if (requested !== undefined && (typeof requested !== 'string' || !SEMVER_RE.test(requested))) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'version must be the version to install (x.y.z)' } });
      return;
    }

    const { name } = getPackageInfo();
    buildState = { status: 'updating' };
    res.json({ message: req.t!('server.info.updateStarted') });

    console.log(`[update] Updating ${name} (${isNpxInstall ? 'npx' : 'global'})...`);
    try {
      // The version installs into a staging folder first, while this server still runs
      // (Story BS-53) — one that does not install stops here with the server up.
      const version = requested ?? await latestPublishedVersion();
      if (!version) throw new Error('the latest version could not be read from the registry');
      await prepareUpdate(version);
      await restartInto({ kind: 'update', version });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[update] Not updated:', message);
      buildState = { status: 'failed', error: `Update preparation failed: ${message}` };
    }
  },

  /** GET /api/server/build-status - poll build/update progress */
  async buildStatus(_req: Request, res: Response): Promise<void> {
    res.json(readBuildStatus());
  },

  /** GET /api/server/safe-restart/activity - what an immediate restart would cut now (BS-53) */
  async safeRestartActivity(_req: Request, res: Response): Promise<void> {
    try {
      await loadSafeRestartParts();
      res.json(safeRestartPlanner.activity());
    } catch (err) {
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) } });
    }
  },

  /** GET /api/server/safe-restart - the safe-restart plan (Story BS-53) */
  async safeRestartStatus(_req: Request, res: Response): Promise<void> {
    res.json(safeRestartPlanner.status());
  },

  /** POST /api/server/safe-restart - start a plan: hold new work, wait, restart, resume (BS-53) */
  async safeRestartStart(req: Request, res: Response): Promise<void> {
    const body = (req.body ?? {}) as Partial<SafeRestartStartRequest>;
    const kind = body.kind;
    const mode = body.mode;
    if ((kind !== 'rebuild' && kind !== 'update') || (mode !== 'when-idle' && mode !== 'now')) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'kind must be rebuild|update and mode when-idle|now' } });
      return;
    }
    if (kind === 'update' && (typeof body.version !== 'string' || !SEMVER_RE.test(body.version))) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'version must be the version to install (x.y.z)' } });
      return;
    }
    if (refuseSafeRestart(req, res, kind)) return;
    try {
      await loadSafeRestartParts();
    } catch (err) {
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) } });
      return;
    }
    if (safeRestartActive()) {
      sendPlannerError(req, res, new SafeRestartError('PLAN_ACTIVE', 'a restart is already being prepared'));
      return;
    }
    // Answered at once: an update's download can take minutes — the plan's progress reaches
    // every tab on `server:safe-restart`. No await between the check above and the start.
    void safeRestartPlanner.start({
      kind,
      mode: mode as SafeRestartMode,
      lang: req.language || 'en',
      ...(kind === 'update' ? { version: body.version } : {}),
      ...(typeof body.debugMode === 'boolean' ? { debugMode: body.debugMode } : {}),
    }).catch((err) => console.error('[safe-restart] plan failed to start:', err instanceof Error ? err.message : String(err)));
    res.json(safeRestartPlanner.status());
  },

  /** POST /api/server/safe-restart/cancel - call the plan off; everything held is given back */
  async safeRestartCancel(req: Request, res: Response): Promise<void> {
    if (!isLocalIP(extractRequestIP(req))) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Local access only' } });
      return;
    }
    try {
      res.json(safeRestartPlanner.cancel());
    } catch (err) {
      sendPlannerError(req, res, err);
    }
  },

  /** POST /api/server/safe-restart/now - restart without waiting (the running turns are cut) */
  async safeRestartNow(req: Request, res: Response): Promise<void> {
    if (!isLocalIP(extractRequestIP(req))) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Local access only' } });
      return;
    }
    try {
      res.json(await safeRestartPlanner.restartNow());
    } catch (err) {
      sendPlannerError(req, res, err);
    }
  },

  /** POST /api/server/safe-restart/stop-turn - stop one conversation the plan waits for */
  async safeRestartStopTurn(req: Request, res: Response): Promise<void> {
    if (!isLocalIP(extractRequestIP(req))) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Local access only' } });
      return;
    }
    const sessionId = (req.body as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'sessionId is required' } });
      return;
    }
    try {
      res.json(safeRestartPlanner.stopTurn(sessionId));
    } catch (err) {
      sendPlannerError(req, res, err);
    }
  },
};

/** A plan is under way — the immediate restart / update would cut what it holds. */
function safeRestartActive(): boolean {
  const { phase } = safeRestartPlanner.status();
  return phase !== 'idle' && phase !== 'failed';
}
