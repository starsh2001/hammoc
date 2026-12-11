/**
 * CLI Session Pool (Epic 32 — Story 32.4)
 *
 * Owns the PTY processes for the CLI conversation engine (`CliChatEngine`), one
 * per in-flight turn. This pool is **deliberately a separate module singleton
 * from `ptyService`** (the web terminal pool): the dashboard's "active terminals"
 * count is derived from `ptyService`'s session map, so routing CLI-engine PTYs
 * through `ptyService` would pollute that count (Sprint Change Proposal §9.2 #3,
 * spike §9-3). Keeping a distinct instance guarantees the CLI engine's PTYs never
 * leak into the terminal count — isolation by construction.
 *
 * The Windows PATH normalization and binary-discovery patterns are *borrowed*
 * from `ptyService` (which stays unmodified). They are duplicated here on purpose
 * for file independence and isolation — the same convention `chatService.ts` and
 * `streamHandler.ts` already use for `extractContextWindow`.
 */

import * as pty from '@homebridge/node-pty-prebuilt-multiarch';
import { randomUUID } from 'crypto';
import { execSync } from 'child_process';
import os from 'os';
import path from 'path';
import { existsSync, statSync, accessSync, constants as fsConstants } from 'fs';
import { createLogger } from '../utils/logger.js';
import { noteEngineLaunched } from './orphanEngineCleanup.js';
import { resolveBundledBinaryPath } from '../utils/bundledBinaryModelSupport.js';

const log = createLogger('cliSessionPool');

/**
 * "I am running inside claude" environment signals. Stripped before spawning a
 * fresh interactive claude so it starts a clean session rather than trying to
 * attach to the host Hammoc process (spike §2).
 *
 * CHILD_SESSION / SESSION_ID matter when Hammoc itself is launched FROM INSIDE a claude session:
 * the spawned CLI claude would inherit "I am a child session" and then NOT write its own session
 * JSONL transcript — which the engine drains for chat content, so every turn would look empty
 * (verified 2026-06-15: a probe that spawned claude under these inherited vars produced no
 * transcript until they were stripped). Production Hammoc is not nested so it never hits this, but
 * stripping them is the correct defensive posture for in-session launches.
 */
const CLAUDE_ENV_SIGNALS = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
] as const;

/** Handle returned to the engine for a spawned CLI PTY. */
export interface CliPtyHandle {
  /** Opaque key used to address this PTY in the pool (not the claude session id). */
  handle: string;
  pty: pty.IPty;
}

interface CliPtyEntry {
  pty: pty.IPty;
  handle: string;
  createdAt: number;
  /** Teardown for the JSONL watcher the engine attaches (1 PTY : 1 watcher, §9-3). */
  dispose?: () => void;
}

interface SpawnClaudeOptions {
  /** Working directory for the claude session (the project root). */
  cwd?: string;
  /** Arguments passed to claude (interactive — no `--print`/`--output-format`). */
  args: string[];
  cols?: number;
  rows?: number;
  /**
   * Epic 33 (Story 33.3): user-configured `claude` binary path. When set and valid it
   * takes precedence over auto-detection; an invalid value falls back gracefully (see
   * `resolveClaudeBinary`). Empty / undefined = auto-detect.
   */
  binaryPathOverride?: string;
  /**
   * Story BS-7: per-call environment overrides merged in LAST (after the inherited
   * process.env minus the "inside claude" signal vars and after Windows PATH
   * normalization). The CLI login flow uses this to pass `BROWSER=none` so the
   * interactive `claude` never opens a system browser during `/login` — a mobile
   * client has no host browser to hand off to, so the OAuth URL must be relayed in-UI.
   * Keeping it a merge on the single `buildEnv()` path avoids a parallel ad-hoc
   * `pty.spawn` that would bypass the pool's PATH/signal handling.
   */
  extraEnv?: Record<string, string>;
  /**
   * RU-06.1 v2 verify15 new-A: inherited variables this spawn must NOT carry, removed the same
   * way as the "inside claude" signal vars (before `extraEnv` is merged). The disposable login
   * PTY drops `ANTHROPIC_API_KEY`: an inherited key the engine has not seen before makes it
   * paint a "use this API key?" choice right after the trust prompt, which the login flow would
   * answer blindly (stalling the login and recording an answer the user never gave). Chat
   * spawns pass nothing, so their environment is unchanged.
   */
  removeEnv?: readonly string[];
}

class CliSessionPool {
  private sessions = new Map<string, CliPtyEntry>();

  // On Windows the server may be started from bash/MINGW with an incomplete PATH.
  // Read the real Windows system PATH once via PowerShell+registry so spawned
  // claude sessions inherit a complete environment regardless of launch shell.
  // (Pattern borrowed from ptyService — kept private here for isolation.)
  private readonly windowsSystemPath: string | null = (() => {
    if (process.platform !== 'win32') return null;
    try {
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const ps = `${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
      const cmd = `[System.Environment]::GetEnvironmentVariable('Path','Machine')+';'+[System.Environment]::GetEnvironmentVariable('Path','User')`;
      return execSync(`"${ps}" -NoProfile -Command "${cmd}"`, { encoding: 'utf8' }).trim();
    } catch {
      return null;
    }
  })();

  /**
   * Convert MINGW64 Unix-style PATH entries to Windows format and merge in the
   * real Windows system PATH. (Borrowed verbatim in spirit from ptyService.)
   */
  private normalizePathForWindows(env: Record<string, string>): Record<string, string> {
    if (process.platform !== 'win32') return env;

    const pathKeys = Object.keys(env).filter((k) => k.toUpperCase() === 'PATH');
    const parts = pathKeys.map((k) => env[k]).filter(Boolean);
    if (this.windowsSystemPath) parts.push(this.windowsSystemPath);
    if (parts.length === 0) return env;

    const merged = parts.join(';');
    if (!merged) return env;

    const normalized = { ...env };
    for (const k of pathKeys) {
      delete normalized[k];
    }

    const entries: string[] = [];
    for (const rawSegment of merged.split(';')) {
      const segment = rawSegment.trim().replace(/^"|"$/g, '');
      if (!segment) continue;
      const segParts = segment.split(':');
      let i = 0;
      while (i < segParts.length) {
        const part = segParts[i];
        if (part.length === 1 && /^[a-zA-Z]$/.test(part) && i + 1 < segParts.length && /^[/\\]/.test(segParts[i + 1])) {
          entries.push(`${part}:${segParts[i + 1]}`);
          i += 2;
        } else if (part) {
          entries.push(part);
          i++;
        } else {
          i++;
        }
      }
    }

    const windowsEntries = entries.map((p) => {
      const match = p.match(/^\/([a-zA-Z])\/(.*)/);
      if (match) {
        return `${match[1].toUpperCase()}:\\${match[2].replace(/\//g, '\\')}`;
      }
      return p;
    });

    normalized['Path'] = windowsEntries.join(';');
    return normalized;
  }

  /**
   * Build the spawn environment: process.env minus undefined values and minus
   * the "inside claude" signal vars, with Windows PATH normalized. Story BS-7:
   * `extraEnv` is merged LAST (after PATH normalization, so a caller could even
   * override PATH if ever needed) — the login flow passes `{ BROWSER: 'none' }`. `removeEnv`
   * names inherited variables to drop (RU-06.1 v2 verify15 new-A — the login PTY drops the API key).
   */
  private buildEnv(extraEnv?: Record<string, string>, removeEnv?: readonly string[]): Record<string, string> {
    const base = Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => e[1] != null),
    );
    for (const signal of CLAUDE_ENV_SIGNALS) {
      delete base[signal];
    }
    if (removeEnv?.length) {
      // Windows variable names are case-insensitive, so a key stored as e.g. `Anthropic_Api_Key`
      // is the same variable to the engine and must go too.
      const fold = (name: string) => (process.platform === 'win32' ? name.toUpperCase() : name);
      const drop = new Set(removeEnv.map(fold));
      for (const key of Object.keys(base)) {
        if (drop.has(fold(key))) delete base[key];
      }
    }
    const normalized = this.normalizePathForWindows(base);
    // Disable the CLI's self-updater by default. Hammoc pins the bundled SDK binary version
    // (package.json is the SSoT — required so newly-released models are recognized), so an
    // in-place self-update would drift the engine out from under us. It also stalls the
    // interactive REPL on boot: "Auto-updating…" runs before the login menu / first prompt
    // can appear, adding tens of seconds (measured: login menu went from >30s to ~1.7s).
    // A value already present in process.env still wins (explicit opt-in to updates).
    const withDefaults: Record<string, string> = { DISABLE_AUTOUPDATER: '1', HAMMOC_SERVER_PID: String(process.pid), ...normalized };
    return extraEnv ? { ...withDefaults, ...extraEnv } : withDefaults;
  }

  /**
   * Best-effort sanity check for a user-supplied binary override (Story 33.3): exists,
   * is a regular file, and (POSIX only) is executable by this process. Windows has no
   * comparable execute bit, so `.exe`/file existence is sufficient there. Intentionally
   * shallow — no signature / "is this really claude" inspection (out of scope).
   */
  private isValidBinaryOverride(candidate: string): boolean {
    try {
      if (!statSync(candidate).isFile()) return false;
      if (process.platform !== 'win32') {
        accessSync(candidate, fsConstants.X_OK);
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Resolve an executable path for `claude`. PATH lookup can fail in the server's
   * child process (spike §9-5: `where claude` failed; the fallback resolved it),
   * so known install locations are tried first, then a PATH probe with the
   * corrected env, then a bare name as a last resort (pty resolves via env PATH).
   *
   * Story 33.3: when a non-empty `override` is supplied it is checked first and used
   * if valid. An *invalid* override never hard-fails the turn — it logs a warning and
   * falls through to the normal chain (auto-detect is the better UX than blocking CLI
   * mode over a bad path). Empty / undefined skips the override entirely.
   */
  private resolveClaudeBinary(env: Record<string, string>, override?: string): string {
    const trimmedOverride = override?.trim();
    if (trimmedOverride) {
      if (this.isValidBinaryOverride(trimmedOverride)) return trimmedOverride;
      log.warn(`Configured claude binary path is invalid (missing / not a file / not executable): "${trimmedOverride}" — falling back to auto-detect.`);
    }
    // Prefer the bundled engine binary shipped inside @anthropic-ai/claude-agent-sdk: it is the
    // SAME Claude Code CLI as a system install (interactive by default) but version-pinned by
    // Hammoc's package.json, so CLI mode and SDK mode run the identical engine — both recognize
    // newly-released models (e.g. Fable 5). Auth/session are unaffected: the spawn inherits the
    // same env, hence the same ~/.claude. A valid user override above still takes precedence.
    const bundled = resolveBundledBinaryPath();
    if (bundled && existsSync(bundled)) return bundled;
    const home = os.homedir();
    const isWin = process.platform === 'win32';
    const candidates = isWin
      ? [path.join(home, '.local', 'bin', 'claude.exe'), path.join(home, '.local', 'bin', 'claude')]
      : [path.join(home, '.local', 'bin', 'claude')];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    try {
      const probe = isWin ? 'where claude' : 'command -v claude';
      const resolved = execSync(probe, { env, encoding: 'utf8' })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s && existsSync(s));
      if (resolved) return resolved;
    } catch {
      // Not resolvable via PATH — fall through to bare name.
    }
    return isWin ? 'claude.exe' : 'claude';
  }

  /**
   * Spawn an interactive claude TUI in a PTY and register it in the pool.
   * The caller drives stdin (prompt injection), wires `pty.onData`, and attaches
   * a watcher disposer via `registerDisposer`.
   */
  spawnClaude(opts: SpawnClaudeOptions): CliPtyHandle {
    const env = this.buildEnv(opts.extraEnv, opts.removeEnv);
    const bin = this.resolveClaudeBinary(env, opts.binaryPathOverride);
    const handle = randomUUID();

    const ptyProcess = pty.spawn(bin, opts.args, {
      name: 'xterm-256color',
      cols: opts.cols ?? 120,
      rows: opts.rows ?? 40,
      cwd: opts.cwd,
      env,
    });

    this.guardPtyWrites(ptyProcess, handle);
    this.sessions.set(handle, { pty: ptyProcess, handle, createdAt: Date.now() });
    noteEngineLaunched(); // recorded as this server's engine (orphan cleanup's identity)
    // Redact bearer credentials (e.g. the Hammoc MCP session token riding the inline
    // --mcp-config JSON) — the args line is info-level and server logs get shared for
    // diagnostics, so a live token must never land in them verbatim.
    const loggedArgs = opts.args.join(' ').replace(/Bearer\s+[A-Za-z0-9_\-.~+/=]+/g, 'Bearer ***');
    log.info(`CLI PTY spawned: handle=${handle} bin=${bin} args=[${loggedArgs}] cwd=${opts.cwd ?? '(inherit)'}`);
    return { handle, pty: ptyProcess };
  }

  /**
   * Wrap a freshly-spawned PTY's `write` so a write to an already-dead claude TUI
   * can never bubble to `process.on('uncaughtException')`.
   *
   * Root cause of the 2026-09-01 runaway log (~200M identical lines / 22GB): the
   * engine keeps injecting keystrokes (chunked prompt, permission/question
   * auto-answers) from `setTimeout`/`onData` callbacks. Once the TUI has exited,
   * every `pty.write` throws EPIPE synchronously; nothing at the call site catches
   * it, so it reached the global uncaughtException handler — which logged a warning
   * and returned, but the timer kept firing, re-throwing every event-loop tick in an
   * infinite log loop.
   *
   * The guard makes writes to a dead PTY a no-op and absorbs the EPIPE/EIO/EBADF a
   * write can still hit when the pipe closes between the liveness check and the
   * syscall. Centralizing it here protects every caller (engine injection +
   * `interrupt`) by construction, instead of patching ~15 raw `pty.write` sites.
   */
  private guardPtyWrites(ptyProcess: pty.IPty, handle: string): void {
    let alive = true;
    ptyProcess.onExit(() => {
      alive = false;
    });
    const rawWrite = ptyProcess.write.bind(ptyProcess);
    (ptyProcess as { write: (data: string) => void }).write = (data: string): void => {
      if (!alive) return;
      try {
        rawWrite(data);
      } catch (err) {
        alive = false; // stop every subsequent write to this dead pipe at the source
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EPIPE' || code === 'EIO' || code === 'EBADF') {
          log.debug(`CLI PTY write after close ignored (${code}): handle=${handle}`);
          return;
        }
        throw err;
      }
    };
  }

  /** Attach the watcher teardown so dispose() tears down PTY + watcher together. */
  registerDisposer(handle: string, dispose: () => void): void {
    const entry = this.sessions.get(handle);
    if (entry) entry.dispose = dispose;
  }

  /** Send Ctrl+C (interrupt) to the PTY without killing it. */
  interrupt(handle: string): void {
    const entry = this.sessions.get(handle);
    if (!entry) return;
    try {
      entry.pty.write('\x03');
    } catch {
      // PTY may already be gone.
    }
  }

  /**
   * Tear down a CLI PTY: run the watcher disposer, kill the process, remove from
   * the pool. Removal happens first so any onExit listener's dispose is a no-op.
   * The kill is wrapped in try/catch to absorb Windows ConPTY shutdown noise
   * (`AttachConsole failed`, spike §9-6 — `ptyService.killSession` pattern).
   */
  dispose(handle: string): void {
    const entry = this.sessions.get(handle);
    if (!entry) return;
    this.sessions.delete(handle);
    try {
      entry.dispose?.();
    } catch {
      // Watcher teardown best-effort.
    }
    try {
      entry.pty.kill();
    } catch {
      // PTY may already be dead / ConPTY shutdown noise — ignore.
    }
    log.debug(`CLI PTY disposed: handle=${handle}`);
  }

  /** Destroy every CLI PTY (server shutdown). Symmetric with ptyService.destroyAll. */
  destroyAll(): void {
    if (this.sessions.size > 0) {
      log.info(`Destroying all CLI PTYs (${this.sessions.size} active)`);
    }
    for (const handle of [...this.sessions.keys()]) {
      this.dispose(handle);
    }
  }

  /** Number of live CLI PTYs (for tests / introspection). */
  get size(): number {
    return this.sessions.size;
  }

  /** Whether a handle is still live in the pool. */
  has(handle: string): boolean {
    return this.sessions.has(handle);
  }
}

/** Module singleton — isolated from the web terminal pool (`ptyService`). */
export const cliSessionPool = new CliSessionPool();
