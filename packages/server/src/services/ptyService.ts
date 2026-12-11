/**
 * PTY Service
 * Manages PTY (pseudo-terminal) sessions for web-based terminal access.
 * [Source: Story 17.1 - Task 4]
 */

import * as pty from '@homebridge/node-pty-prebuilt-multiarch';
import { randomUUID } from 'crypto';
import { execFileSync } from 'child_process';
import { ERROR_CODES, TERMINAL_ERRORS } from '@hammoc/shared';
import { config } from '../config/index.js';
import { createLogger } from '../utils/logger.js';
import { relocationGate } from './projectRelocationGate.js';

// Both ship CommonJS — default-import and destructure (see cliScreenModel.ts).
import headless from '@xterm/headless';
import serializeMod from '@xterm/addon-serialize';
const { Terminal: HeadlessTerminal } = headless;
const { SerializeAddon } = serializeMod;

const log = createLogger('ptyService');

export interface PtySessionData {
  pty: pty.IPty;
  terminalId: string;
  projectSlug: string;
  shell: string;
  timeout?: ReturnType<typeof setTimeout>;
  createdAt: number;
  lastActivityAt: number;
  /**
   * Output/exit fan-out, keyed by subscriber (socket id). A session outlives any
   * one socket, and the same terminal can be open in several windows or devices
   * at once — binding used to be a single slot, so whoever bound last silently
   * stole the output from everyone else. Each subscriber now receives every
   * chunk; detaching one never affects the others.
   */
  dataSubscribers: Map<string, (data: string) => void>;
  exitSubscribers: Map<string, (exitCode: number) => void>;
  /**
   * Server-side terminal state. Every output chunk is parsed into this headless
   * emulator, so a redraw sends the screen as it is (alternate screen, modes,
   * cursor, bounded scrollback) instead of a raw byte tail — a tail starts at an
   * arbitrary chunk boundary, drops the alternate-screen entry of a running
   * vim/htop and can begin in the middle of an escape sequence.
   */
  screen: InstanceType<typeof HeadlessTerminal>;
  serializer: InstanceType<typeof SerializeAddon>;
  /**
   * Subscribers waiting for a screen snapshot, with their live output held back
   * meanwhile. The emulator parses asynchronously, so a snapshot reflects the
   * output up to the moment it was requested; later output must reach the
   * subscriber after the snapshot, never before it (the client resets its screen
   * when the snapshot lands, which would erase that output).
   */
  replayHolds: Map<string, string[]>;
  /**
   * Output flow control, keyed by subscriber: text sent but not yet reported as
   * drawn. The shell can produce far faster than a browser draws, and without a
   * bound the difference piles up in socket buffers and the client's write queue —
   * Ctrl+C lands at once but the screen keeps drawing seconds of backlog, and a
   * long flood stalls the tab. Only subscribers that have acked at least once
   * count (`acking`): a client that never acks (an old cached build) is not
   * flow-controlled and must not stall the PTY.
   */
  flow: Map<string, { unacked: number; acking: boolean }>;
  /** Whether the PTY is paused because an acking subscriber lags too far behind. */
  paused: boolean;
  /** Pending escalation to a forced kill while the session is closing. */
  forceKillTimer?: ReturnType<typeof setTimeout>;
  disposed: boolean;
}

/**
 * Lines the server-side emulator keeps above the viewport — the client terminal's
 * scrollback, so a redraw gives back what the client could have shown anyway, and
 * small enough to push over a phone link. Anything produced while a client is away
 * (mobile background, Wi-Fi switch) lands here and is redrawn when a socket rebinds.
 */
const SCREEN_SCROLLBACK = 1000;
const INITIAL_COLS = 80;
const INITIAL_ROWS = 24;

/** A terminal size the PTY accepts: positive integer columns and rows. */
function isValidSize(cols: unknown, rows: unknown): boolean {
  return Number.isInteger(cols) && Number.isInteger(rows) && (cols as number) > 0 && (rows as number) > 0;
}

/**
 * Flow-control bounds (string length of `terminal:data` text): pause the PTY once
 * an acking subscriber has this much undrawn, resume when every acking subscriber
 * is back under the low mark. The client acks at least whenever its write queue
 * drains, so a paused PTY always gets back under the low mark.
 */
const FLOW_HIGH_WATER = 128 * 1024;
const FLOW_LOW_WATER = 16 * 1024;

/**
 * How long a closed session's shell gets to exit after the hangup before it is
 * killed outright. A shell can defer or ignore the hangup (bash holding SIGHUP
 * while it waits for the key after an Escape, a program that blocks the signal).
 */
const CLOSE_FORCE_KILL_MS = 2_000;

/** How long past the forced kill a project's terminal close waits for the exit to arrive. */
const PROJECT_CLOSE_EXIT_GRACE_MS = 1_000;
/** The exit subscriber a project's terminal close waits on (RU-09.1.1 v2 #27). */
const PROJECT_CLOSE_SUBSCRIBER = 'project-close';

/** How long the one-off registry PATH read may take before terminals go without it. */
const WINDOWS_PATH_READ_TIMEOUT_MS = 5_000;

class PtyService {
  private sessions: Map<string, PtySessionData> = new Map();
  /**
   * Sessions the user closed whose shell has not exited yet. Out of `sessions`
   * (no longer listed, attachable or writable) but still owned here, so the exit
   * is confirmed — forced if need be — and shutdown still reaches them.
   */
  private closing: Map<string, PtySessionData> = new Map();
  // On Windows the server may be started from bash/MINGW with an incomplete PATH.
  // The real Windows system PATH is read once, when the first terminal opens (not at
  // import — a server with no terminal use never pays for it, and a stuck PowerShell
  // can no longer hold up startup), so PTY sessions inherit a complete environment
  // regardless of how the server was launched. undefined = not read yet.
  private windowsSystemPath: string | null | undefined;

  private getWindowsSystemPath(): string | null {
    if (this.windowsSystemPath !== undefined) return this.windowsSystemPath;
    this.windowsSystemPath = null;
    if (process.platform !== 'win32') return null;
    try {
      // Read Machine + User PATH from registry so we get the real Windows PATH
      // regardless of how the server was started (cmd, bash, MINGW, etc.).
      // cmd.exe /c echo %PATH% only echoes the inherited PATH, so we use PowerShell
      // with an absolute path to call GetEnvironmentVariable from the registry.
      // PowerShell is run directly (no shell in between) so the timeout kills the
      // process that is actually stuck.
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const ps = `${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
      const cmd = `[System.Environment]::GetEnvironmentVariable('Path','Machine')+';'+[System.Environment]::GetEnvironmentVariable('Path','User')`;
      this.windowsSystemPath = execFileSync(ps, ['-NoProfile', '-Command', cmd], {
        encoding: 'utf8',
        timeout: WINDOWS_PATH_READ_TIMEOUT_MS,
        windowsHide: true,
      }).trim();
    } catch (err) {
      log.warn('Could not read the Windows system PATH for terminals (%s) — using the inherited PATH', (err as Error).message);
    }
    return this.windowsSystemPath;
  }

  /**
   * Detect the default shell for the current OS
   */
  private getDefaultShell(): string {
    if (process.platform === 'win32') {
      // Use absolute paths so spawn succeeds regardless of the server's PATH (e.g. when started from bash/MINGW)
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const psPath = `${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
      return psPath;
    }
    return process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  }

  /**
   * Convert MINGW64 Unix-style PATH entries to Windows format.
   * Handles mixed PATH values (e.g. "/c/Program Files/nodejs:C:\Windows\System32").
   * Splits on colons that are NOT preceded by a drive letter (to preserve "C:\...").
   */
  private normalizePathForWindows(env: Record<string, string>): Record<string, string> {
    if (process.platform !== 'win32') return env;

    // Collect all PATH-like keys and merge into one canonical 'Path' key.
    // Also merge in the real Windows system PATH (read from cmd.exe at startup)
    // so PTY sessions have a complete environment even when the server was started
    // from bash/MINGW with an incomplete PATH.
    const pathKeys = Object.keys(env).filter((k) => k.toUpperCase() === 'PATH');
    const parts = pathKeys.map((k) => env[k]).filter(Boolean);
    const windowsSystemPath = this.getWindowsSystemPath();
    if (windowsSystemPath) parts.push(windowsSystemPath);
    if (parts.length === 0) return env;

    const merged = parts.join(';');
    if (!merged) return env;

    const normalized = { ...env };
    // Remove all PATH variants, then set canonical 'Path'
    for (const k of pathKeys) {
      delete normalized[k];
    }

    // Split on : that is NOT a drive-letter colon (e.g. not "C:")
    // Strategy: split on ; first (Windows separator), then split remaining on : (MINGW separator)
    // but preserve drive-letter colons
    const entries: string[] = [];
    for (const rawSegment of merged.split(';')) {
      const segment = rawSegment.trim().replace(/^"|"$/g, '');
      if (!segment) continue;
      // Split on : but rejoin drive-letter colons (X: followed by \ or /)
      const parts = segment.split(':');
      let i = 0;
      while (i < parts.length) {
        const part = parts[i];
        // Check if this is a single drive letter followed by a path
        if (part.length === 1 && /^[a-zA-Z]$/.test(part) && i + 1 < parts.length && /^[/\\]/.test(parts[i + 1])) {
          entries.push(`${part}:${parts[i + 1]}`);
          i += 2;
        } else if (part) {
          entries.push(part);
          i++;
        } else {
          i++;
        }
      }
    }

    // Convert MINGW paths (/c/...) to Windows format (C:\...)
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
   * Create a new PTY session for a project.
   *
   * `size` is the screen the client will show the shell in. The shell (and the
   * server-side screen record) must be born at that size: a shell that draws its
   * first prompt at another width and is resized afterwards redraws it from the
   * old width's line count, leaving a fragment of a long prompt behind
   * (RU-12.2 v2 verify20 #39). Missing or invalid sizes (same rule as resize)
   * fall back to the default, so a client that sends none still works.
   */
  createSession(
    projectPath: string,
    projectSlug: string,
    size?: { cols?: unknown; rows?: unknown },
  ): { terminalId: string; shell: string } {
    // Story BS-35 (AC10): a shell started now would hold the moving folder as its cwd.
    if (relocationGate.blocksProject(projectSlug, projectPath)) {
      const err = new Error('The project is being relocated — open the terminal after the move.');
      (err as Error & { code: string }).code = ERROR_CODES.PROJECT_RELOCATING;
      throw err;
    }
    // A closing session's shell is still running until its exit is confirmed.
    if (this.sessions.size + this.closing.size >= config.terminal.maxSessions) {
      const err = new Error(TERMINAL_ERRORS.MAX_SESSIONS_REACHED.message);
      (err as Error & { code: string }).code = TERMINAL_ERRORS.MAX_SESSIONS_REACHED.code;
      throw err;
    }

    const shell = this.getDefaultShell();
    const terminalId = randomUUID();
    const validSize = isValidSize(size?.cols, size?.rows);
    const cols = validSize ? (size!.cols as number) : INITIAL_COLS;
    const rows = validSize ? (size!.rows as number) : INITIAL_ROWS;

    let ptyProcess: pty.IPty;
    try {
      ptyProcess = pty.spawn(shell, [], {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: projectPath,
        env: this.normalizePathForWindows({
          ...Object.fromEntries(
            Object.entries(process.env).filter((e): e is [string, string] => e[1] != null),
          ),
          HAMMOC_SERVER_PID: String(process.pid),
        }),
      });
    } catch (spawnErr) {
      log.error('pty.spawn failed — shell=%s cwd=%s error=%s', shell, projectPath, (spawnErr as Error).message);
      const err = new Error(TERMINAL_ERRORS.PTY_SPAWN_ERROR.message);
      (err as Error & { code: string }).code = TERMINAL_ERRORS.PTY_SPAWN_ERROR.code;
      throw err;
    }

    const sessionData: PtySessionData = {
      pty: ptyProcess,
      terminalId,
      projectSlug,
      shell,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      dataSubscribers: new Map(),
      exitSubscribers: new Map(),
      screen: new HeadlessTerminal({
        cols,
        rows,
        scrollback: SCREEN_SCROLLBACK,
        disableStdin: true,
        allowProposedApi: true,
      }),
      serializer: new SerializeAddon(),
      replayHolds: new Map(),
      flow: new Map(),
      paused: false,
      disposed: false,
    };
    // headless and addon-serialize declare structurally identical addon types separately.
    sessionData.screen.loadAddon(
      sessionData.serializer as unknown as Parameters<typeof sessionData.screen.loadAddon>[0],
    );

    this.sessions.set(terminalId, sessionData);

    // Register PTY event listeners
    ptyProcess.onData((data: string) => {
      sessionData.lastActivityAt = Date.now();
      // A closed session's emulator is disposed; output still draining after the kill has no screen to land on.
      if (this.sessions.get(terminalId) === sessionData) sessionData.screen.write(data);
      for (const [subscriberId, callback] of sessionData.dataSubscribers) {
        const held = sessionData.replayHolds.get(subscriberId);
        if (held) held.push(data);
        else this.deliver(sessionData, subscriberId, callback, data);
      }
      this.applyFlowControl(sessionData);
    });

    ptyProcess.onExit(({ exitCode }) => {
      // A snapshot still being parsed never arrives once the session is gone —
      // hand over the output held for it so nothing produced before the exit is lost.
      for (const subscriberId of [...sessionData.replayHolds.keys()]) {
        this.releaseHold(sessionData, subscriberId);
      }
      for (const callback of sessionData.exitSubscribers.values()) {
        callback(exitCode);
      }
      // Clean up session on PTY exit — live or closing, the shell is gone now.
      this.removeSession(sessionData);
    });

    log.info(`PTY session created: ${terminalId} (shell: ${shell}, project: ${projectSlug})`);
    return { terminalId, shell };
  }

  /**
   * Write stdin data to a PTY session
   */
  writeInput(terminalId: string, data: string): void {
    const session = this.sessions.get(terminalId);
    if (!session) {
      const err = new Error(TERMINAL_ERRORS.TERMINAL_NOT_FOUND.message);
      (err as Error & { code: string }).code = TERMINAL_ERRORS.TERMINAL_NOT_FOUND.code;
      throw err;
    }
    session.lastActivityAt = Date.now();
    session.pty.write(data);
  }

  /**
   * Resize a PTY session
   */
  resize(terminalId: string, cols: number, rows: number): void {
    const session = this.sessions.get(terminalId);
    if (!session) {
      const err = new Error(TERMINAL_ERRORS.TERMINAL_NOT_FOUND.message);
      (err as Error & { code: string }).code = TERMINAL_ERRORS.TERMINAL_NOT_FOUND.code;
      throw err;
    }

    if (!isValidSize(cols, rows)) {
      const err = new Error(TERMINAL_ERRORS.INVALID_DIMENSIONS.message);
      (err as Error & { code: string }).code = TERMINAL_ERRORS.INVALID_DIMENSIONS.code;
      throw err;
    }

    session.pty.resize(cols, rows);
    // Output already queued for the emulator was produced at the old size — apply
    // the new size after it, in stream order.
    session.screen.write('', () => {
      if (this.sessions.get(terminalId) === session) session.screen.resize(cols, rows);
    });
  }

  /**
   * Close a PTY session. It leaves the session list at once (the user is done with
   * it), but stays tracked as closing until its shell's exit is confirmed — the
   * exit then reaches the other subscribers as usual, and a shell that does not
   * go on the hangup is killed outright.
   */
  closeSession(terminalId: string): void {
    const session = this.sessions.get(terminalId);
    if (!session) return;

    this.sessions.delete(terminalId);
    this.closing.set(terminalId, session);
    this.terminate(session);
    log.info(`PTY session closed: ${terminalId}`);
  }

  /**
   * RU-09.1.1 v2 #27 (owner answer ⓐ): close every terminal of a project and wait for their
   * shells to exit — a project delete goes ahead once nothing of it still runs in the folder
   * (a shell left there would outlive the project, unreachable, and on Windows hold the
   * folder against "delete the files too"). The hangup escalates to a kill at
   * CLOSE_FORCE_KILL_MS; the wait ends a little after that whatever the shell does.
   * Returns how many terminals were closed.
   */
  async closeProjectSessions(projectSlug: string): Promise<number> {
    const targets = this.getSessionsByProject(projectSlug);
    await Promise.all(targets.map((session) => new Promise<void>((resolve) => {
      const cap = setTimeout(resolve, CLOSE_FORCE_KILL_MS + PROJECT_CLOSE_EXIT_GRACE_MS);
      cap.unref?.();
      session.exitSubscribers.set(PROJECT_CLOSE_SUBSCRIBER, () => {
        clearTimeout(cap);
        resolve();
      });
      this.closeSession(session.terminalId);
    })));
    return targets.length;
  }

  /**
   * Schedule cleanup of a PTY session after a delay (for disconnect grace period)
   */
  scheduleCleanup(terminalId: string, delayMs?: number): void {
    const session = this.sessions.get(terminalId);
    if (!session) return;

    const delay = delayMs ?? config.terminal.shellTimeout;

    // Clear any existing cleanup timeout
    if (session.timeout) {
      clearTimeout(session.timeout);
    }

    session.timeout = setTimeout(() => {
      log.info(`PTY session cleanup timeout reached: ${terminalId}`);
      this.closeSession(terminalId);
    }, delay);
  }

  /**
   * Cancel a scheduled cleanup (for reconnection)
   */
  cancelCleanup(terminalId: string): void {
    const session = this.sessions.get(terminalId);
    if (!session) return;

    if (session.timeout) {
      clearTimeout(session.timeout);
      session.timeout = undefined;
      log.debug(`PTY session cleanup cancelled: ${terminalId}`);
    }
  }

  /**
   * Get a session by terminal ID
   */
  getSession(terminalId: string): PtySessionData | undefined {
    return this.sessions.get(terminalId);
  }

  /**
   * Get all sessions for a project
   */
  getSessionsByProject(projectSlug: string): PtySessionData[] {
    return [...this.sessions.values()].filter((s) => s.projectSlug === projectSlug);
  }

  /**
   * Send one subscriber the session's current screen, used to redraw when a socket
   * binds to it — a fresh client starts with the screen and scrollback instead of a
   * blank one, and a reconnecting one gets back whatever it missed while its socket
   * was dead. The subscriber's live output is held until the snapshot is out, then
   * released in order. A request while one is already on its way is covered by
   * that one (the client resets on any snapshot). Nothing is sent when the session
   * has produced nothing yet.
   */
  replayScreen(terminalId: string, subscriberId: string, send: (snapshot: string) => void): void {
    const session = this.sessions.get(terminalId);
    if (!session || session.replayHolds.has(subscriberId)) return;
    const held: string[] = [];
    session.replayHolds.set(subscriberId, held);
    // The write callback runs once everything written before it is parsed and
    // before any later chunk is — the snapshot is exactly the output up to here.
    session.screen.write('', () => {
      if (session.replayHolds.get(subscriberId) !== held) return; // released by exit/detach
      try {
        const snapshot = session.serializer.serialize({ scrollback: SCREEN_SCROLLBACK });
        if (snapshot) {
          // The client draws and acks the snapshot like any output.
          const flow = session.flow.get(subscriberId);
          if (flow) flow.unacked += snapshot.length;
          send(snapshot);
        }
      } catch (err) {
        log.error('Terminal screen snapshot failed for %s: %s', terminalId, (err as Error).message);
      }
      this.releaseHold(session, subscriberId);
    });
  }

  /** Stop holding a subscriber's live output and deliver what was held, in order. */
  private releaseHold(session: PtySessionData, subscriberId: string): void {
    const held = session.replayHolds.get(subscriberId);
    if (!held) return;
    session.replayHolds.delete(subscriberId);
    const callback = session.dataSubscribers.get(subscriberId);
    if (!callback) return;
    for (const chunk of held) this.deliver(session, subscriberId, callback, chunk);
    this.applyFlowControl(session);
  }

  /** Send one chunk to a subscriber, counting it as undrawn until acked. */
  private deliver(
    session: PtySessionData,
    subscriberId: string,
    callback: (data: string) => void,
    data: string,
  ): void {
    const flow = session.flow.get(subscriberId);
    if (flow) flow.unacked += data.length;
    callback(data);
  }

  /**
   * A subscriber reports `bytes` of output drawn. Its first ack puts it under
   * flow control; the PTY resumes once every acking subscriber is caught up.
   */
  acknowledge(terminalId: string, subscriberId: string, bytes: number): void {
    const session = this.sessions.get(terminalId);
    const flow = session?.flow.get(subscriberId);
    if (!session || !flow || !Number.isFinite(bytes) || bytes <= 0) return;
    flow.acking = true;
    flow.unacked = Math.max(0, flow.unacked - bytes);
    this.applyFlowControl(session);
  }

  /** Pause the PTY while any acking subscriber lags past the high mark; resume when all are under the low mark. */
  private applyFlowControl(session: PtySessionData): void {
    if (this.sessions.get(session.terminalId) !== session) return; // closing — the hangup decides
    let over = false;
    let caughtUp = true;
    for (const flow of session.flow.values()) {
      if (!flow.acking) continue;
      if (flow.unacked > FLOW_HIGH_WATER) over = true;
      if (flow.unacked > FLOW_LOW_WATER) caughtUp = false;
    }
    try {
      if (!session.paused && over) {
        session.pty.pause();
        session.paused = true;
      } else if (session.paused && caughtUp) {
        session.pty.resume();
        session.paused = false;
      }
    } catch (err) {
      log.warn('PTY flow control failed for %s: %s', session.terminalId, (err as Error).message);
    }
  }

  /**
   * Subscribe to a session's output. Idempotent per subscriber — re-registering
   * replaces that subscriber's callback and never touches anyone else's.
   */
  onData(terminalId: string, subscriberId: string, callback: (data: string) => void): void {
    const session = this.sessions.get(terminalId);
    if (session) {
      session.dataSubscribers.set(subscriberId, callback);
      // A re-bind of the same subscriber keeps its count — output already sent is still to be acked.
      if (!session.flow.has(subscriberId)) session.flow.set(subscriberId, { unacked: 0, acking: false });
    }
  }

  /**
   * Subscribe to a session's exit. Same per-subscriber semantics as onData.
   */
  onExit(terminalId: string, subscriberId: string, callback: (exitCode: number) => void): void {
    const session = this.sessions.get(terminalId);
    if (session) {
      session.exitSubscribers.set(subscriberId, callback);
    }
  }

  /**
   * Drop one subscriber's callbacks (its socket went away). The session and the
   * other subscribers are untouched.
   */
  detachSubscriber(terminalId: string, subscriberId: string): void {
    const session = this.sessions.get(terminalId);
    if (session) {
      session.dataSubscribers.delete(subscriberId);
      session.exitSubscribers.delete(subscriberId);
      session.replayHolds.delete(subscriberId);
      session.flow.delete(subscriberId);
      this.applyFlowControl(session);
    }
  }

  /**
   * Destroy all PTY sessions (for server shutdown)
   */
  destroyAll(): void {
    log.info(`Destroying all PTY sessions (${this.sessions.size} active, ${this.closing.size} closing)`);
    // Already closing: they had their hangup — kill them outright.
    for (const session of this.closing.values()) {
      this.forceKill(session);
      this.disposeScreen(session);
    }
    this.closing.clear();
    for (const [terminalId, session] of this.sessions) {
      this.terminate(session);
      this.disposeScreen(session);
      log.debug(`PTY session destroyed: ${terminalId}`);
    }
    this.sessions.clear();
  }

  /**
   * End a session's shell: hang up its terminal and, if the shell has not exited
   * within CLOSE_FORCE_KILL_MS, kill it. `kill()` alone only sends one SIGHUP and
   * leaves the terminal open, so a shell that defers the signal never ends. On
   * Unix `destroy()` closes the master side first — the shell's terminal is hung
   * up, its next read fails whatever it waits for — and then sends the SIGHUP.
   * On Windows `kill()` already ends the ConPTY process tree.
   */
  private terminate(session: PtySessionData): void {
    if (session.timeout) {
      clearTimeout(session.timeout);
      session.timeout = undefined;
    }
    const proc = session.pty as pty.IPty & { destroy?: () => void };
    try {
      if (process.platform !== 'win32' && typeof proc.destroy === 'function') proc.destroy();
      else proc.kill();
    } catch {
      // PTY may already be dead
    }
    if (!session.forceKillTimer) {
      session.forceKillTimer = setTimeout(() => {
        session.forceKillTimer = undefined;
        log.warn(`PTY session ${session.terminalId} did not exit after the hangup — killing it`);
        this.forceKill(session);
      }, CLOSE_FORCE_KILL_MS);
      session.forceKillTimer.unref?.();
    }
  }

  /**
   * Kill a session's shell outright — SIGKILL cannot be deferred or ignored (its
   * terminal is already hung up, so its jobs get the hangup from the kernel). The
   * exit still arrives through onExit. Windows has no signals; `kill()` again.
   */
  private forceKill(session: PtySessionData): void {
    if (session.forceKillTimer) {
      clearTimeout(session.forceKillTimer);
      session.forceKillTimer = undefined;
    }
    try {
      if (process.platform === 'win32') session.pty.kill();
      else session.pty.kill('SIGKILL');
    } catch {
      // already gone
    }
  }

  /** Forget a session whose shell has exited, live or closing. */
  private removeSession(session: PtySessionData): void {
    if (session.timeout) clearTimeout(session.timeout);
    if (session.forceKillTimer) {
      clearTimeout(session.forceKillTimer);
      session.forceKillTimer = undefined;
    }
    if (this.sessions.get(session.terminalId) === session) this.sessions.delete(session.terminalId);
    if (this.closing.get(session.terminalId) === session) this.closing.delete(session.terminalId);
    this.disposeScreen(session);
  }

  private disposeScreen(session: PtySessionData): void {
    if (session.disposed) return;
    session.disposed = true;
    session.screen.dispose();
  }
}

export const ptyService = new PtyService();
