import { spawn, execSync, type ChildProcess } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import type { Readable, Writable } from 'stream';
import { parseGiantJsonLine } from '../utils/giantJsonLine.js';
import { createLogger } from '../utils/logger.js';
import { noteEngineLaunched } from './orphanEngineCleanup.js';

const log = createLogger('codexAppServerClient');

/** Default per-request response timeout. `turn/start` answers promptly with a
 *  {turn} handle ([observed] — the turn itself proceeds via notifications), so
 *  a request that stays unanswered this long is a wedged process. */
const REQUEST_TIMEOUT_MS = 30000;
/** Grace period between stdin EOF and the hard kill during shutdown. */
const SHUTDOWN_GRACE_MS = 3000;
/** Lines at/above this size are parsed OFF the event loop (worker thread) with
 *  oversized leaves pruned — a monster `thread/resume` echo must never block
 *  the loop (2026-09-13 outage, part 2). Ordinary traffic (deltas, approvals,
 *  multi-MB image notifications) stays well under this and parses inline. */
const GIANT_LINE_BYTES = 8 * 1024 * 1024;
/** Hard cap on a single line — beyond this the line is discarded, not buffered
 *  (V8 cannot hold the decoded string anyway). */
const MAX_LINE_BYTES = 768 * 1024 * 1024;
/** How long a process that died before answering `initialize` gets to flush
 *  its stderr — 'exit' can fire while the stdio streams are still open. */
const STDERR_SETTLE_MS = 1000;

/** Resolves once a child's pipe has ended or closed, or after STDERR_SETTLE_MS. */
function streamSettled(stream: Readable | null | undefined): Promise<void> {
  if (!stream || stream.readableEnded || stream.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, STDERR_SETTLE_MS);
    function done(): void {
      clearTimeout(timer);
      stream!.off('end', done);
      stream!.off('close', done);
      resolve();
    }
    stream.once('end', done);
    stream.once('close', done);
  });
}
/** stderr kept per process for diagnosing an early death. */
const STDERR_TAIL_CHARS = 4096;
/**
 * The pinned app-server (0.164.0 [observed], RU-08 v2 #35) does not serialize
 * the FIRST creation of its state databases across processes: in a home no
 * process ever finished in, a second process starting alongside the first —
 * or while the first shuts down — dies with exit code 1 and this line, before
 * answering `initialize`.
 */
const STATE_RUNTIME_INIT_FAILURE = /failed to initialize (?:sqlite )?state runtime[^\r\n]*/i;

/**
 * Per-home first lifetime (RU-08 v2 #35). The first launch in a CODEX_HOME
 * waits for one dedicated app-server to run its whole lifetime there
 * (initialize → stdin EOF → exit); launches arriving meanwhile wait for the
 * same promise. After it a home needs no ordering, so later launches pass
 * straight through. Keyed on "finished once in this server process", not on
 * database file names — those change between pinned versions.
 * The promise never rejects: a failed primer just lets the real launch report
 * its own error.
 */
const primedHomes = new Map<string, Promise<void>>();

function homeKey(home: string): string {
  const resolved = path.resolve(home);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** JSON-RPC message shapes on the wire (newline-delimited, NOT LSP framing). */
export interface CodexRpcNotification {
  method: string;
  params?: Record<string, unknown>;
}

export interface CodexRpcServerRequest {
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

/** Raw JSON-RPC error object from a response (double-encoded envelope inside). */
export interface CodexRpcErrorObject {
  code?: number;
  message?: string;
  data?: unknown;
}

/** Error thrown when a request() is answered with a JSON-RPC error response. */
export class CodexRpcError extends Error {
  readonly rpcError: CodexRpcErrorObject;
  constructor(method: string, rpcError: CodexRpcErrorObject) {
    super(`Codex RPC ${method} failed: ${rpcError.message ?? 'unknown error'}`);
    this.name = 'CodexRpcError';
    this.rpcError = rpcError;
  }
}

/**
 * ServerRequest handler contract: return `true` when the handler takes
 * responsibility for answering (it must eventually call `respond`/
 * `respondError` with the request id). Return `false` to let the client
 * auto-answer with a JSON-RPC error — a pending ServerRequest hangs the turn,
 * so no request is ever left unanswered.
 */
export type CodexServerRequestHandler = (req: CodexRpcServerRequest) => boolean;

/** Minimal child-process surface the client needs — injectable for unit tests. */
export interface CodexChildLike {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  pid?: number;
  killed?: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export interface CodexAppServerClientOptions {
  /** Absolute codex binary path — resolved by codexCliService (single resolution point). */
  binaryPath: string;
  /** Working directory for the spawned process (the project dir). */
  cwd: string;
  /** `-c key=value` config overrides placed after `app-server` (they win over
   *  ~/.codex/config.toml for this process only). Values must be shell-safe
   *  tokens — the Windows spawn goes through a shell. */
  configOverrides?: string[];
  /** Test seam: spawn replacement returning a fake child. */
  spawnFn?: (binaryPath: string, cwd: string, args: string[]) => CodexChildLike;
  /** Test seam: the CODEX_HOME the first-lifetime gate keys on. Real spawns
   *  resolve it from the environment the process inherits; an injected
   *  `spawnFn` without it skips the gate. */
  codexHome?: string;
}

/**
 * JSON-RPC transport for `codex app-server` (Epic 41, Story 41.3 Task 4).
 *
 * Speaks newline-delimited JSON-RPC over stdio (41.1-confirmed framing — NOT
 * LSP `Content-Length`). Owns: spawn, `initialize` → `initialized` handshake,
 * id-correlated requests, notification fan-out (v2 typed channel only — the
 * legacy `codex/event/*` mirror is dropped here), the server→client request
 * slot, and shutdown (stdin EOF → grace → tree kill).
 *
 * Protocol/event semantics translation lives in CodexChatEngine — this class
 * knows framing, not meaning.
 */
export class CodexAppServerClient {
  private readonly options: CodexAppServerClientOptions;
  private child: CodexChildLike | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; method: string }
  >();
  private readonly notificationHandlers = new Set<(n: CodexRpcNotification) => void>();
  private serverRequestHandler: CodexServerRequestHandler | null = null;
  /** Partial-line accumulation as raw Buffer pieces — assembled ONCE per line.
   *  (The old `buffer += chunk` + full re-scan per chunk was O(n²): a ~400MB
   *  resume echo cost a 133s event-loop stall. Scanning only the new chunk and
   *  concatenating at the newline is O(n).) */
  private pendingChunks: Buffer[] = [];
  private pendingBytes = 0;
  /** True while discarding the remainder of a line that blew MAX_LINE_BYTES. */
  private droppingLine = false;
  /** Lines queued behind an in-flight giant (worker-parsed) line — wire order
   *  is preserved; when the queue is empty small lines dispatch synchronously,
   *  exactly like the pre-worker transport. */
  private queueDepth = 0;
  private queueTail: Promise<void> = Promise.resolve();
  private exited = false;
  /** Set once shutdown() ended stdin — a write after that would surface as an
   *  async ERR_STREAM_WRITE_AFTER_END (RU-08 v2 #5), so writeLine drops it. */
  private stdinEnded = false;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private readonly exitWaiters: Array<() => void> = [];
  private startCalled = false;
  /** Set by shutdown() — a process that dies after it is not retried, and a
   *  launch still waiting on the first-lifetime gate never spawns. */
  private stopRequested = false;
  /** Tail of the current process's stderr (diagnosis of an early death). */
  private stderrTail = '';

  constructor(options: CodexAppServerClientOptions) {
    this.options = options;
  }

  /** Spawn the process and run the initialize → initialized handshake. */
  start(): Promise<void> {
    if (this.startCalled) return Promise.reject(new Error('CodexAppServerClient already started'));
    this.startCalled = true;
    const gate = this.firstLifetimeGate();
    // No gate → spawn synchronously, exactly as before.
    return gate ? gate.then(() => this.launch()) : this.launch();
  }

  /** The home's first-lifetime promise, or null when this launch skips the gate. */
  private firstLifetimeGate(): Promise<void> | null {
    const { spawnFn, codexHome } = this.options;
    if (spawnFn && codexHome === undefined) return null;
    const key = homeKey(codexHome ?? (process.env.CODEX_HOME || path.join(os.homedir(), '.codex')));
    let gate = primedHomes.get(key);
    if (!gate) {
      gate = this.runFirstLifetime();
      primedHomes.set(key, gate);
    }
    return gate;
  }

  /** One dedicated app-server lifetime in this home: initialize → EOF → exit. */
  private async runFirstLifetime(): Promise<void> {
    const { binaryPath, cwd, spawnFn } = this.options;
    const primer = new CodexAppServerClient({ binaryPath, cwd, spawnFn });
    try {
      await primer.launch();
    } catch (e) {
      log.debug('codex first-lifetime run failed:', e instanceof Error ? e.message : String(e));
    } finally {
      await primer.shutdown().catch(() => {
        /* best effort — the real launch reports its own failure */
      });
    }
  }

  /**
   * Spawn + handshake, re-spawning ONCE when the process died before answering
   * `initialize` with the state-runtime init failure — the guard against
   * processes outside this server (Codex app/CLI, another Hammoc on the same
   * CODEX_HOME) that the first-lifetime gate cannot order.
   */
  private async launch(): Promise<void> {
    try {
      await this.spawnAndInitialize();
    } catch (err) {
      if (!(await this.diedOfStateRuntimeInit())) throw err;
      log.warn('codex app-server died initializing its state runtime — starting it once more');
      this.resetForRespawn();
      try {
        await this.spawnAndInitialize();
      } catch (retryErr) {
        const cause = (await this.diedOfStateRuntimeInit()) ? this.stateRuntimeFailureLine() : null;
        if (cause && retryErr instanceof Error) throw new Error(`${retryErr.message}: ${cause}`);
        throw retryErr;
      }
    }
  }

  private stateRuntimeFailureLine(): string | null {
    return STATE_RUNTIME_INIT_FAILURE.exec(this.stderrTail)?.[0].trim() ?? null;
  }

  /** Whether the current process exited (not a spawn failure, not our own
   *  shutdown) and its stderr carries the state-runtime init failure. */
  private async diedOfStateRuntimeInit(): Promise<boolean> {
    if (!this.exited || this.stopRequested) return false;
    const code = this.exitInfo?.code;
    if (code === null || code === undefined || code === 0) return false;
    if (this.stateRuntimeFailureLine()) return true;
    await this.stderrSettled();
    return !this.stopRequested && this.stateRuntimeFailureLine() !== null;
  }

  /** Resolves once the current child's stderr has ended (bounded). */
  private stderrSettled(): Promise<void> {
    return streamSettled(this.child?.stderr);
  }

  /**
   * Resolves once the current child's stdout has ended (bounded) — every
   * notification it wrote has been dispatched. Node does not promise the exit
   * event after the pipe's last data, so a mid-turn death reads this before it
   * judges what the turn did (RU-08 v2 #51).
   */
  outputSettled(): Promise<void> {
    return streamSettled(this.child?.stdout);
  }

  private resetForRespawn(): void {
    this.child = null;
    this.exited = false;
    this.exitInfo = null;
    this.stdinEnded = false;
    this.pendingChunks = [];
    this.pendingBytes = 0;
    this.droppingLine = false;
    this.stderrTail = '';
  }

  private async spawnAndInitialize(): Promise<void> {
    if (this.stopRequested) throw new Error('codex app-server was shut down before it started');
    const { binaryPath, cwd, spawnFn, configOverrides = [] } = this.options;
    const args = ['app-server', ...configOverrides.flatMap((kv) => ['-c', kv])];

    const child = spawnFn
      ? spawnFn(binaryPath, cwd, args)
      : this.defaultSpawn(binaryPath, cwd, args);
    this.child = child;
    noteEngineLaunched(); // recorded as this server's engine (orphan cleanup's identity)

    // Listeners ignore a child that a re-spawn has replaced.
    child.on('error', (error) => {
      if (child !== this.child || this.exited) return;
      // spawn() reports OS failures asynchronously and does not emit exit when
      // no process was created. Reject the handshake and release exit waiters.
      // A later error (e.g. kill failing) does not prove a live process exited.
      const failedToSpawn = !child.pid;
      if (failedToSpawn) {
        this.exited = true;
        this.exitInfo = { code: null, signal: null };
      }
      log.warn('codex app-server process error:', error.message);
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
      if (failedToSpawn) {
        for (const w of this.exitWaiters.splice(0)) w();
      }
    });

    child.once('exit', (code, signal) => {
      if (child !== this.child || this.exited) return;
      this.exited = true;
      this.exitInfo = { code, signal };
      log.debug('codex app-server exited', { code, signal });
      // Reject anything still waiting for a response
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`codex app-server exited before answering ${entry.method}`));
      }
      this.pending.clear();
      for (const w of this.exitWaiters.splice(0)) w();
    });

    // Write failures (EPIPE after the process died, write-after-end) arrive as
    // async 'error' events — unhandled they would take the whole server down.
    child.stdin?.on('error', (e: Error) => {
      log.warn('codex stdin error:', e.message);
    });
    child.stdout?.on('data', (d: Buffer) => {
      if (child === this.child) this.onStdout(d);
    });
    child.stderr?.on('data', (d: Buffer) => {
      const raw = d.toString();
      if (child === this.child) this.stderrTail = (this.stderrTail + raw).slice(-STDERR_TAIL_CHARS);
      const text = raw.trim();
      if (text) log.debug('codex stderr:', text.slice(0, 500));
    });

    await this.request('initialize', {
      clientInfo: { name: 'hammoc', title: null, version: '0.0.0' },
      capabilities: { experimentalApi: true },
    });
    this.notify('initialized');
  }

  private defaultSpawn(binaryPath: string, cwd: string, args: string[]): CodexChildLike {
    // The engine itself, never through cmd.exe: the managed copy is a real executable
    // (Story BS-41). Through cmd.exe the process Hammoc held was the shell, so when the
    // tree kill failed its fallback killed only cmd.exe and left codex.exe running with
    // no parent — for days (five such 0.164.0 app-servers found 2026-12-14).
    const child: ChildProcess = spawn(binaryPath, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    return child as CodexChildLike;
  }

  /** Register a listener for v2 typed notifications (legacy mirror pre-filtered). */
  onNotification(handler: (n: CodexRpcNotification) => void): void {
    this.notificationHandlers.add(handler);
  }

  /** Install the server→client request handler (approval bridge). */
  setServerRequestHandler(handler: CodexServerRequestHandler): void {
    this.serverRequestHandler = handler;
  }

  /** Send an id-correlated request and await its response. */
  request(method: string, params?: Record<string, unknown>, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.exited || !this.child) {
      return Promise.reject(new Error(`codex app-server is not running (request ${method})`));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.writeLine({ id, method, ...(params !== undefined && { params }) });
    });
  }

  /** Send a notification (no response expected). */
  notify(method: string, params?: Record<string, unknown>): void {
    this.writeLine({ method, ...(params !== undefined && { params }) });
  }

  /** Answer a ServerRequest with a result. */
  respond(id: number | string, result: unknown): void {
    this.writeLine({ id, result });
  }

  /** Answer a ServerRequest with a JSON-RPC error. */
  respondError(id: number | string, code: number, message: string): void {
    this.writeLine({ id, error: { code, message } });
  }

  /** Whether the process has exited (either gate of the turn boundary). */
  hasExited(): boolean {
    return this.exited;
  }

  /** Exit code/signal once exited (null before). */
  getExitInfo(): { code: number | null; signal: NodeJS.Signals | null } | null {
    return this.exitInfo;
  }

  /** Resolves when the process exits (immediately if already exited). */
  waitForExit(timeoutMs?: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };
      this.exitWaiters.push(() => done(true));
      if (timeoutMs !== undefined) setTimeout(() => done(false), timeoutMs);
    });
  }

  /**
   * Graceful shutdown: stdin EOF → wait grace → hard kill (process tree on
   * Windows, so the engine's own children go too; if that fails, the direct
   * kill still ends the engine — the child is codex.exe itself).
   */
  async shutdown(): Promise<void> {
    this.stopRequested = true;
    if (!this.child) {
      // Still waiting on the first-lifetime gate — it will never spawn now.
      if (!this.exited) {
        this.exited = true;
        this.exitInfo = { code: null, signal: null };
        for (const w of this.exitWaiters.splice(0)) w();
      }
      return;
    }
    if (this.exited) return;
    this.stdinEnded = true;
    try {
      this.child.stdin?.end();
    } catch {
      /* stream already closed */
    }
    const exitedInGrace = await this.waitForExit(SHUTDOWN_GRACE_MS);
    if (!exitedInGrace && !this.exited) {
      log.warn('codex app-server did not exit on stdin EOF — killing');
      this.forceKill();
      await this.waitForExit(2000);
    }
  }

  private forceKill(): void {
    if (!this.child || this.exited) return;
    const pid = this.child.pid;
    if (process.platform === 'win32' && pid) {
      try {
        execSync(`taskkill /pid ${pid} /T /F`, { timeout: 5000, stdio: 'ignore' });
        return;
      } catch {
        /* fall through to child.kill */
      }
    }
    try {
      this.child.kill('SIGKILL');
    } catch {
      /* already dead */
    }
  }

  private writeLine(msg: Record<string, unknown>): void {
    if (this.exited || this.stdinEnded || !this.child?.stdin) {
      // A late approval / question answer during the shutdown grace — the
      // process is going away, nothing reads it.
      if (this.stdinEnded && !this.exited) log.debug('dropping codex write after stdin EOF');
      return;
    }
    try {
      this.child.stdin.write(JSON.stringify(msg) + '\n');
    } catch (e) {
      log.warn('failed to write to codex stdin:', e instanceof Error ? e.message : String(e));
    }
  }

  private onStdout(data: Buffer): void {
    let start = 0;
    while (start < data.length) {
      const nl = data.indexOf(0x0a, start);
      if (nl === -1) break;
      const head = data.subarray(start, nl);
      start = nl + 1;
      if (this.droppingLine) {
        this.droppingLine = false; // the oversized line just ended — resume normally
        continue;
      }
      let lineBuf: Buffer;
      if (this.pendingBytes > 0) {
        this.pendingChunks.push(head);
        lineBuf = Buffer.concat(this.pendingChunks, this.pendingBytes + head.length);
        this.pendingChunks = [];
        this.pendingBytes = 0;
      } else {
        lineBuf = head;
      }
      this.enqueueLine(lineBuf);
    }
    if (start < data.length && !this.droppingLine) {
      const tail = data.subarray(start);
      this.pendingChunks.push(tail);
      this.pendingBytes += tail.length;
      if (this.pendingBytes > MAX_LINE_BYTES) {
        log.error(`codex stdout line exceeded ${MAX_LINE_BYTES} bytes — discarding it`);
        this.pendingChunks = [];
        this.pendingBytes = 0;
        this.droppingLine = true;
      }
    }
  }

  private enqueueLine(lineBuf: Buffer): void {
    if (lineBuf.length < GIANT_LINE_BYTES && this.queueDepth === 0) {
      // Fast path: nothing detoured through the worker — dispatch inline,
      // same synchronous semantics as always.
      this.processSmallLine(lineBuf);
      return;
    }
    this.queueDepth++;
    this.queueTail = this.queueTail
      .then(async () => {
        if (lineBuf.length < GIANT_LINE_BYTES) this.processSmallLine(lineBuf);
        else await this.processGiantLine(lineBuf);
      })
      .catch((e) => {
        log.warn('codex line processing failed:', e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        this.queueDepth--;
      });
  }

  private processSmallLine(buf: Buffer): void {
    const line = buf.toString('utf-8').trim();
    if (!line) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      log.debug('non-JSON line from codex stdout:', line.slice(0, 200));
      return;
    }
    this.route(msg);
  }

  /** Giant line: parse off the event loop. A response (the resume/fork history
   *  echo) has the oversized leaves Hammoc never reads pruned (thread.turns et
   *  al); a notification or server request arrives intact. */
  private async processGiantLine(buf: Buffer): Promise<void> {
    // Capture the size BEFORE the parse — the zero-copy transfer detaches the
    // buffer, so buf.length reads 0 afterwards.
    const sizeMB = Math.round(buf.length / 1024 / 1024);
    try {
      const { value, pruned } = await parseGiantJsonLine(buf);
      log.warn(
        `oversized codex line (${sizeMB}MB) parsed off-loop; ` +
          `pruned: ${pruned.join(', ').slice(0, 300) || '(nothing)'}`
      );
      this.route(value as Record<string, unknown>);
    } catch (e) {
      log.warn('failed to parse oversized codex line:', e instanceof Error ? e.message : String(e));
    }
  }

  private route(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined;
    const hasMethod = typeof msg.method === 'string';

    // ServerRequest: server → client, must be answered
    if (hasId && hasMethod) {
      const req: CodexRpcServerRequest = {
        id: msg.id as number | string,
        method: msg.method as string,
        params: msg.params as Record<string, unknown> | undefined,
      };
      let handled = false;
      if (this.serverRequestHandler) {
        try {
          handled = this.serverRequestHandler(req);
        } catch (e) {
          log.warn(`ServerRequest handler threw for ${req.method}:`, e instanceof Error ? e.message : String(e));
          handled = false;
        }
      }
      if (!handled) {
        // Never leave a ServerRequest pending — it would hang the turn.
        log.warn(`Unhandled Codex ServerRequest ${req.method} — answering with JSON-RPC error`);
        this.respondError(req.id, -32601, `Request not handled by Hammoc: ${req.method}`);
      }
      return;
    }

    // Response to one of our requests
    if (hasId) {
      const id = msg.id as number;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      if (msg.error !== undefined) {
        entry.reject(new CodexRpcError(entry.method, msg.error as CodexRpcErrorObject));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Notification — consume the v2 typed channel ONLY; drop the parallel
    // legacy `codex/event/*` mirror (dual-channel finding, 41.1).
    if (hasMethod) {
      const method = msg.method as string;
      if (method.startsWith('codex/event/') || method === 'codex/event') return;
      const notification: CodexRpcNotification = {
        method,
        params: msg.params as Record<string, unknown> | undefined,
      };
      for (const handler of this.notificationHandlers) {
        try {
          handler(notification);
        } catch (e) {
          log.warn('notification handler threw:', e instanceof Error ? e.message : String(e));
        }
      }
    }
  }
}
