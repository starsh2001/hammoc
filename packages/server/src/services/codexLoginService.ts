/**
 * Codex Login Service (Story 41.6)
 *
 * Orchestrates the Codex CLI's device-authorization login (`codex login --device-auth`)
 * from inside Hammoc so a user — including on a remote device (phone) — can connect a
 * ChatGPT account without a host terminal. Unlike the Claude flow (BS-7), codex `login`/
 * `logout` are plain console subcommands: a spawned child + line parse suffices — no PTY,
 * no screen model.
 *
 * ── Measured facts this file encodes (41.6 Task 1 probe, codex-cli 0.107.0 —
 *    tests/integration/codex-upstream-contract.md "login/logout/identity probe") ──
 *   - The instruction block arrives as ONE stdout chunk ~1.2s after spawn: a static
 *     verification URL (`https://auth.openai.com/codex/device`, no query params) + a
 *     one-time user code (`XXXX-XXXXX`, uppercase alphanumeric, 15-minute expiry),
 *     both wrapped in ANSI color codes (strip before matching — the escape bytes break
 *     word boundaries).
 *   - No browser auto-open (instructions only) — no suppressing env needed.
 *   - After printing, the child STAYS ALIVE polling for completion (no further output
 *     while waiting). An abandoned attempt writes nothing to `~/.codex/auth.json`.
 *   - Completion = the device-auth child's own exit 0, and nothing else (RU-06.1 v2 #16,
 *     owner decision 2026-10-28). The upstream source of the managed release (openai/codex
 *     rust-v0.164.0) orders it: `cli/src/login.rs` `run_login_with_device_code` awaits
 *     `run_device_code_login` and only then prints the success message and calls
 *     `std::process::exit(0)` (any error → `exit(1)`); `login/src/device_code_auth.rs`
 *     `complete_device_code_login` ends in `persist_tokens_async`, which awaits the blocking
 *     `save_auth` to completion. So exit 0 arrives after the credential is stored. The
 *     auth.json id_token CHANGING is not a completion signal: a resident Codex refreshing its
 *     token, or another tab's login, rewrote it too — and read as "this attempt finished",
 *     killing a child whose user had not authenticated.
 *   - `codex login status` / `codex logout` print to STDERR (stdout empty either way);
 *     machine truth = exit code. Logout is local-only (auth.json removed, no server-side
 *     revocation).
 */

import { spawn, execSync, exec, type ChildProcess } from 'child_process';
import { promisify } from 'util';
import * as os from 'os';
import * as path from 'path';
import { codexCliService } from './codexCliService.js';
import type { CodexLoginErrorReason } from '@hammoc/shared';
import { createLogger } from '../utils/logger.js';

const execAsync = promisify(exec);
const log = createLogger('codexLoginService');

/** Verification URL — the first URL in the ANSI-stripped instruction block (measured:
 *  exactly one URL is printed, static, no query params). */
export const CODEX_DEVICE_AUTH_URL_RE = /https:\/\/\S+/;

/** One-time user code — dash-joined uppercase alphanumeric groups (measured shape
 *  `XXXX-XXXXX`; bounds kept loose against minor upstream format drift). The URL is
 *  lowercase, so this cannot match inside it. */
export const CODEX_DEVICE_AUTH_CODE_RE = /\b[A-Z0-9]{4,8}-[A-Z0-9]{4,8}\b/;

const ESC = '\x1b';
/** Strip ANSI CSI/OSC sequences — codex wraps the URL and code in color codes and the
 *  raw escape bytes break `\b` word boundaries (probe-measured leak vector). */
function stripAnsi(s: string): string {
  return s
    .replace(new RegExp(ESC + '\\[[0-9;?]*[A-Za-z]', 'g'), '')
    .replace(new RegExp(ESC + '\\][^\\x07]*\\x07', 'g'), '')
    .replace(new RegExp(ESC + '[=>]', 'g'), '');
}

/**
 * Extract the verification URL + user code from accumulated `--device-auth` output.
 * Returns null until BOTH are present (they arrive in one chunk, but a future version
 * splitting them across chunks is absorbed by re-running on each data event).
 */
export function extractDeviceAuthSurface(raw: string): { url: string; userCode: string } | null {
  const flat = stripAnsi(raw);
  const url = flat.match(CODEX_DEVICE_AUTH_URL_RE)?.[0];
  const userCode = flat.match(CODEX_DEVICE_AUTH_CODE_RE)?.[0];
  return url && userCode ? { url, userCode } : null;
}

/** Resolve a known-good shell on Windows (full path works from any parent). */
function getWin32Shell(): string {
  if (process.env.COMSPEC) return process.env.COMSPEC;
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
}

/** Kill the child's whole process tree — with shell:true the direct child is cmd.exe,
 *  so a plain kill would orphan codex.exe (codexAppServerClient discipline). */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (process.platform === 'win32' && pid) {
    try {
      execSync(`taskkill /pid ${pid} /T /F`, { timeout: 5000, stdio: 'ignore' });
      return;
    } catch {
      /* fall through to child.kill */
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* already dead */
  }
}

/** Callbacks the WebSocket handler wires to `codex-auth:*` client emits. */
export interface CodexLoginCallbacks {
  /** The verification URL + user code were captured — relay for the user to open/type. */
  onUrl: (surface: { url: string; userCode: string }) => void;
  /** Auth completed — the device-auth child exited 0 (after storing the credential). */
  onComplete: () => void;
  /**
   * Login failed or timed out — `reason` is the failure kind the client words in the user's
   * language; `message` is the English diagnostic (with the CLI's stderr line) kept as detail.
   */
  onError: (message: string, reason: CodexLoginErrorReason) => void;
}

/** DI seam for unit tests — production defaults drive the real CLI. */
export interface CodexLoginDeps {
  resolveBinaryPath: () => string | null;
  spawnChild: (binaryPath: string) => ChildProcess;
  killChildTree: (child: ChildProcess) => void;
}

const defaultDeps: CodexLoginDeps = {
  resolveBinaryPath: () => codexCliService.resolveCodexPath(),
  spawnChild: (binaryPath) => {
    const isWin = process.platform === 'win32';
    // Windows spawns go through cmd.exe — kept from the npm `.cmd` shim era; the
    // managed codex.exe (Story BS-41) runs the same either way. Quote the path
    // against spaces (with shell:true Node does NOT quote automatically).
    return isWin
      ? spawn(`"${binaryPath}"`, ['login', '--device-auth'], {
          cwd: os.homedir(),
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: true,
        })
      : spawn(binaryPath, ['login', '--device-auth'], {
          cwd: os.homedir(),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
  },
  killChildTree: killTree,
};

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000; // parity with the Claude login session budget

/**
 * One disposable device-auth login child. Created per `codex-auth:start`, disposed on
 * completion / timeout / socket disconnect / re-start.
 */
export class CodexLoginSession {
  private readonly cb: CodexLoginCallbacks;
  private readonly deps: CodexLoginDeps;
  private readonly timeoutMs: number;
  private child: ChildProcess | null = null;
  private rawAccum = '';
  private stderrTail = '';
  private urlEmitted = false;
  private settled = false;
  private started = false;
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(cb: CodexLoginCallbacks, timeoutMs: number = DEFAULT_TIMEOUT_MS, deps: CodexLoginDeps = defaultDeps) {
    this.cb = cb;
    this.timeoutMs = timeoutMs;
    this.deps = deps;
  }

  /** Spawn the device-auth child and begin URL/code capture; its exit decides the outcome. */
  start(): void {
    if (this.started) return;
    this.started = true;

    const binaryPath = this.deps.resolveBinaryPath();
    if (!binaryPath) {
      // CLI uninstalled between the status fetch and the click — fail fast, no spawn.
      this.fail('binary-missing', 'Codex CLI binary not found');
      return;
    }

    try {
      this.child = this.deps.spawnChild(binaryPath);
    } catch (err) {
      this.fail('start-failed', `Failed to start codex login: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    this.child.stdout?.on('data', (d: Buffer) => this.onData(d.toString()));
    this.child.stderr?.on('data', (d: Buffer) => {
      const text = d.toString();
      this.stderrTail = (this.stderrTail + text).slice(-500);
      this.onData(text);
    });
    this.child.on('error', (err) => {
      this.fail('start-failed', `codex login spawn error: ${err.message}`);
    });
    this.child.on('exit', (code) => {
      if (this.settled) return; // our own kill (dispose) — not a crash
      if (code === 0) {
        // This attempt's own success — the CLI exits 0 only after storing the credential.
        this.complete();
      } else {
        const detail = this.stderrTail.trim().split(/\r?\n/).pop();
        this.fail('exited', `codex login exited (code ${code})${detail ? `: ${detail}` : ''}`);
      }
    });

    this.timeoutTimer = setTimeout(() => this.fail('timeout', 'Login timed out'), this.timeoutMs);
  }

  /** Tear down the login child + timers/watchers. Idempotent. */
  dispose(): void {
    // Mark settled BEFORE killing: dispose() is always an INTENTIONAL teardown (re-start,
    // disconnect, or already completed/failed). Killing fires the exit handler, and without
    // this flag it would mistake the kill for a crash and emit a spurious error into the
    // (now unrelated) UI — the BS-7 dispose lesson.
    this.settled = true;
    this.teardown();
  }

  // ── internals ──

  private onData(text: string): void {
    if (this.settled || this.urlEmitted) return;
    this.rawAccum += text;
    if (this.rawAccum.length > 64 * 1024) this.rawAccum = this.rawAccum.slice(-32 * 1024);
    const surface = extractDeviceAuthSurface(this.rawAccum);
    if (surface) {
      this.urlEmitted = true;
      this.cb.onUrl(surface);
    }
  }

  private complete(): void {
    if (this.settled) return;
    this.settled = true;
    this.teardown();
    // The login just changed — the status read on completion must not be a kept answer.
    codexCliService.forgetLoginStatus();
    this.cb.onComplete();
  }

  private fail(reason: CodexLoginErrorReason, message: string): void {
    if (this.settled) return;
    this.settled = true;
    this.teardown();
    log.warn(`codex login failed: ${message}`);
    this.cb.onError(message, reason);
  }

  private teardown(): void {
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    if (this.child) {
      const child = this.child;
      this.child = null;
      if (child.exitCode === null && child.signalCode === null) {
        this.deps.killChildTree(child);
      }
    }
  }
}

/** DI seam for {@link codexLogout} tests. */
export interface CodexLogoutDeps {
  resolveBinaryPath: () => string | null;
  runLogout: (binaryPath: string) => Promise<void>;
  checkAuthentication: () => Promise<boolean>;
}

const defaultLogoutDeps: CodexLogoutDeps = {
  resolveBinaryPath: () => codexCliService.resolveCodexPath(),
  runLogout: async (binaryPath) => {
    const shell = process.platform === 'win32' ? getWin32Shell() : undefined;
    // Exit-0 with output on stderr on success; the verdict below is the status re-probe,
    // so a non-zero here (e.g. already logged out) is not itself a failure.
    await execAsync(`"${binaryPath}" logout`, { timeout: 15000, ...(shell && { shell }) }).catch(() => undefined);
  },
  checkAuthentication: () => {
    // The verdict is the re-probe — never a login answer kept from before the logout.
    codexCliService.forgetLoginStatus();
    return codexCliService.checkAuthentication();
  },
};

/**
 * Log out via `codex logout` — the CLI's sanctioned inverse (measured: local-only
 * auth.json removal), NOT raw file deletion: the CLI owns its credential lifecycle
 * (it silently refreshes tokens). Returns whether `codex login status` reports
 * logged-out afterward — the re-probe is the truth, not the logout exit code.
 */
export async function codexLogout(deps: CodexLogoutDeps = defaultLogoutDeps): Promise<boolean> {
  const binaryPath = deps.resolveBinaryPath();
  if (!binaryPath) {
    // No CLI ⇒ nothing can be logged in; report logged-out honestly.
    return true;
  }
  await deps.runLogout(binaryPath);
  return !(await deps.checkAuthentication());
}
