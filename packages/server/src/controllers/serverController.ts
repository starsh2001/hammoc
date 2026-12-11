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
 * - 'update' → global: npm install -g + hammoc / npx: npx hammoc@latest
 *
 * Windows uses a cmd.exe batch script so the restarted server inherits a proper
 * Windows-format PATH. Git Bash converts PATH entries to POSIX format, which
 * cmd.exe cannot interpret — causing MCP servers (e.g. `npx @playwright/mcp`)
 * to fail with "'npx' is not recognized".
 */
function spawnAndExit(mode: 'prod' | 'update'): void {
  if (isLauncherManaged()) {
    const code = mode === 'update' ? LAUNCHER_EXIT_UPDATE : LAUNCHER_EXIT_RESTART;
    console.log(`[server] Launcher-managed: exiting with code ${code} (${mode}); launcher performs the respawn.`);
    exitAfterEnginesClose(code);
    return;
  }

  const nodeDir = path.dirname(process.execPath);
  const toUnix = (p: string) => p.replace(/\\/g, '/');
  const { name } = getPackageInfo();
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
        winCommand = `"${path.join(nodeDir, 'npx.cmd')}" ${name}@latest`;
      } else {
        winCommand = `"${npmPath}" install -g ${name}@latest && "${npmPath}" exec hammoc`;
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
      command = `npx ${name}@latest`;
    } else {
      command = `"${toUnix(npmPath)}" install -g ${name}@latest && "${toUnix(npmPath)}" exec hammoc`;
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
    if (buildState.status === 'building' || buildState.status === 'updating') {
      res.status(409).json({ error: { code: 'BUILD_IN_PROGRESS', message: req.t!('server.error.buildInProgress') } });
      return;
    }

    buildState = { status: 'building' };
    res.json({ message: req.t!('server.info.buildStarted') });

    const debugMode = req.body?.debugMode;
    if (typeof debugMode === 'boolean') {
      if (debugMode) process.env.HAMMOC_DEBUG = '1';
      else delete process.env.HAMMOC_DEBUG;
    }

    console.log('[restart] Spawning new server via npm run prod (build + start)...');
    try {
      spawnAndExit('prod');
    } catch (err) {
      // Script-write failure (EACCES/ENOSPC) must not strand buildState at
      // 'building' forever — every later restart/update would 409.
      const message = err instanceof Error ? err.message : String(err);
      console.error('[restart] Failed to prepare restart script:', message);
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
    if (buildState.status === 'building' || buildState.status === 'updating') {
      res.status(409).json({ error: { code: 'UPDATE_IN_PROGRESS', message: req.t!('server.error.operationInProgress') } });
      return;
    }

    const { name } = getPackageInfo();
    buildState = { status: 'updating' };
    res.json({ message: req.t!('server.info.updateStarted') });

    console.log(`[update] Updating ${name} (${isNpxInstall ? 'npx' : 'global'})...`);
    try {
      spawnAndExit('update');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[update] Failed to prepare update script:', message);
      buildState = { status: 'failed', error: `Update preparation failed: ${message}` };
    }
  },

  /** GET /api/server/build-status - poll build/update progress */
  async buildStatus(_req: Request, res: Response): Promise<void> {
    res.json(readBuildStatus());
  },
};
