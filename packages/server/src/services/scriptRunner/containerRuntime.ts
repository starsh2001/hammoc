/**
 * Script container runtime (Story 52.1, AC1; isolation layer Story 54.4) —
 * runs INSIDE the forked child process the host spawns per start/resume.
 *
 * Two layers (owner decision ⑴, 2026-09-26): the OS process boundary (51.2 —
 * forced kill, crash isolation, heartbeat/CPU/memory budgets, serialized IPC)
 * is the OUTER shell; the script itself runs in an isolated-vm isolate INSIDE
 * this process, where the global surface is ECMAScript + `api` + timers + the
 * determinism shims — no process, require, dynamic import, fetch or other
 * host API (Story 54.4, AC1). Everything that touches a script value lives in
 * the isolate (isolateBootstrap.ts); this module keeps only the IPC relay,
 * the heartbeat, the host watchdog and the timer executor, and crosses the isolate boundary with
 * copied primitives only.
 *
 * The isolate runs SYNCHRONOUSLY on this process's main thread (SM Decision
 * 2, Task 1.3 measurement): a synchronous runaway blocks the heartbeat timer —
 * the host's heartbeat-gap kill — and process.cpuUsage() includes the
 * isolate's CPU, so the budget measurement is unchanged.
 *
 * This module is an ENTRY POINT for child_process.fork, not a library —
 * nothing in the server imports it.
 */
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import type * as EsbuildModule from 'esbuild';
import type * as IvmModule from 'isolated-vm';
import {
  bootstrapScript,
  ISOLATE_BOOTSTRAP_SOURCE,
  ISOLATE_DISPOSED_EXIT_CODE,
  LOWERING_SUPPORTED,
  SCRIPT_BODY_SUFFIX,
  scriptLoweringInput,
} from './isolateBootstrap.js';
import { SCRIPT_RUNNER_ERRORS } from './errors.js';
import { instrumentScript } from './siteInstrumentation.js';
import { DEFAULT_CONTAINER_MAX_OLD_SPACE_MB } from './policy.js';
import type { ContainerToHost, HostToContainer } from './types.js';

type StartMessage = Extract<HostToContainer, { type: 'start' }>;

// Captured before anything else runs (5th-pass #13 — kept although the script
// can no longer reach this realm at all).
const realSend = process.send?.bind(process);
const realCpuUsage = process.cpuUsage.bind(process);

function post(msg: ContainerToHost): void {
  realSend?.(msg);
}

/**
 * Periodic self-report (Story 52.4, AC6): a timer-based heartbeat carrying
 * the process.cpuUsage() DELTA since script start (boot/loader/isolate-setup
 * CPU is not the script's). While the script awaits an engine turn the event
 * loop is idle — beats keep flowing and the CPU delta stays flat. A
 * SYNCHRONOUS runaway inside the isolate blocks this timer entirely — the
 * silence itself is the host's kill signal.
 */
function startHeartbeat(intervalMs: number): void {
  const base = realCpuUsage();
  const beat = () => {
    const cpu = realCpuUsage(base);
    post({ type: 'heartbeat', cpuUserMicros: cpu.user, cpuSystemMicros: cpu.system });
  };
  // One immediate beat BEFORE the script runs: it arms the host's gap
  // detection, so a script that blocks synchronously from its very first
  // statement is still caught as heartbeat silence.
  beat();
  setInterval(beat, intervalMs);
}

/** The memory budget the host assembled into NODE_OPTIONS
 * (containerMaxOldSpaceMb) — also the isolate's heap limit: the script heap
 * is the ISOLATE heap now, and the process-wide V8 flag does not bind it
 * (Task 1.3 measurement), so the budget value must be applied to the isolate
 * explicitly or the option would silently stop limiting script memory. */
function memoryBudgetMb(): number {
  const match = /--max-old-space-size=(\d+)/.exec(process.env.NODE_OPTIONS ?? '');
  const mb = match ? Number(match[1]) : DEFAULT_CONTAINER_MAX_OLD_SPACE_MB;
  return Math.max(8, mb); // isolated-vm's minimum
}

/** What crosses INTO the isolate: copied primitives only. */
type Primitive = string | number | boolean | null | undefined;
type Deliver = (kind: string, a?: Primitive, b?: Primitive, c?: Primitive, d?: Primitive) => string | undefined;

interface IsolateRuntime {
  isolate: IvmModule.Isolate;
  deliver: IvmModule.Reference<Deliver>;
}

const liveTimers = new Map<number, { handle: NodeJS.Timeout | NodeJS.Immediate; immediate: boolean }>();
let runtime: IsolateRuntime | null = null;

/** Every entry into the isolate goes through here.
 *
 * - A disposed isolate (memory limit exceeded) ends the container with a
 *   non-zero code — the host's "container exited unexpectedly", as the
 *   pre-54.4 OOM self-abort was.
 * - isolated-vm throws a rejection that is still unhandled when the call's
 *   microtasks drain as the CALL's exception. The pre-54.4 semantics keep the
 *   script alive — it may await that promise later (RU-14 3rd-pass #3) — so
 *   it is logged, not fatal.
 * - A synchronous throw out of a timer callback (reported by the bootstrap as
 *   a 'crash:' result) was an uncaught exception that crashed the old
 *   container — kept as a crash. */
function callIsolate(kind: string, a?: Primitive, b?: Primitive, c?: Primitive, d?: Primitive): void {
  if (!runtime) return;
  let result: unknown;
  try {
    result = runtime.deliver.applySync(undefined, [kind, a, b, c, d]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (runtime.isolate.isDisposed) {
      process.stderr.write(`script isolate disposed: ${message}
`);
      process.exit(ISOLATE_DISPOSED_EXIT_CODE);
    }
    post({ type: 'log', message: `unhandled rejection (kept for a later await): ${message}` });
    return;
  }
  if (typeof result === 'string' && result.startsWith('crash:')) {
    process.stderr.write(`uncaught exception in script: ${result.slice('crash:'.length)}
`);
    process.exit(1);
  }
}

function timerControl(op: string, id: number, ms: number, repeat: boolean): void {
  if (op === 'clear') {
    const entry = liveTimers.get(id);
    if (!entry) return;
    liveTimers.delete(id);
    if (entry.immediate) clearImmediate(entry.handle as NodeJS.Immediate);
    else clearTimeout(entry.handle as NodeJS.Timeout);
    return;
  }
  const fire = () => {
    if (!repeat) liveTimers.delete(id);
    callIsolate('timer', id);
  };
  if (op === 'immediate') {
    liveTimers.set(id, { handle: setImmediate(fire), immediate: true });
  } else {
    liveTimers.set(id, { handle: repeat ? setInterval(fire, ms) : setTimeout(fire, ms), immediate: false });
  }
}

async function lower(esbuild: typeof EsbuildModule, program: string): Promise<string> {
  const result = await esbuild.transform(program, { loader: 'js', supported: LOWERING_SUPPORTED });
  return result.code;
}

/**
 * Build the isolate: load isolated-vm + esbuild (optional dependencies — the
 * host refused to fork at all when the availability readout says they are
 * missing, so a failure here is a defined script error, never a fallback),
 * inject the four host callbacks, and evaluate the lowered bootstrap. Returns
 * the lowered script body too (null + error when the transform fails — the
 * isolate still reports V8's own syntax error first).
 */
async function createRuntime(
  source: string,
): Promise<{ runtime: IsolateRuntime; loweredBody: string | null; loweringError: string | null }> {
  const require = createRequire(import.meta.url);
  const esbuild = require('esbuild') as typeof EsbuildModule;
  // Both transforms go out first: esbuild's service process boots while the
  // isolate is built below (container start latency — the pre-54.4
  // container had neither cost).
  const bootstrapLowered = lower(esbuild, ISOLATE_BOOTSTRAP_SOURCE);
  // The original text is what the isolate compiles first (V8's syntax
  // errors); the lowered body is the instrumented one (execution sites). The
  // position readout must never cost a run: an instrumented text the
  // transform refuses falls back to the plain one.
  const instrumented = instrumentScript(source);
  const scriptLowered = lower(esbuild, scriptLoweringInput(instrumented))
    .catch((err: unknown) => {
      if (instrumented === source) throw err;
      return lower(esbuild, scriptLoweringInput(source));
    })
    .then(
      (code) => ({ loweredBody: code + SCRIPT_BODY_SUFFIX, loweringError: null }),
      (err: unknown) => ({ loweredBody: null, loweringError: err instanceof Error ? err.message : String(err) }),
    );
  const ivm = require('isolated-vm') as typeof IvmModule;

  const isolate = new ivm.Isolate({ memoryLimit: memoryBudgetMb() });
  const context = isolate.createContextSync();
  const jail = context.global;
  // Plain primitives only cross these: JSON text out, numbers/strings back.
  jail.setSync('__hammocSend', new ivm.Callback((text: string) => {
    post(JSON.parse(text) as ContainerToHost);
  }));
  jail.setSync('__hammocTimer', new ivm.Callback(timerControl));
  jail.setSync('__hammocClock', new ivm.Callback(() => performance.now()));
  jail.setSync('__hammocRandom', new ivm.Callback((n: number) => {
    // Independent bound check (RU-14 12th pass): the isolate side validates
    // the request too, but this callback is the host's own line — a request
    // outside the Web Crypto entropy bound is refused, never allocated.
    if (!Number.isInteger(n) || n < 0 || n > 65536) {
      throw new Error(`randomness request outside the entropy bound (${String(n)})`);
    }
    return randomBytes(n).toString('base64');
  }));

  const deliver = isolate
    .compileScriptSync(bootstrapScript(await bootstrapLowered))
    .runSync(context, { reference: true }) as IvmModule.Reference<Deliver>;
  return { runtime: { isolate, deliver }, ...(await scriptLowered) };
}

async function boot(msg: StartMessage): Promise<void> {
  let built: Awaited<ReturnType<typeof createRuntime>>;
  try {
    built = await createRuntime(msg.source);
  } catch (err) {
    post({
      type: 'scriptError',
      code: SCRIPT_RUNNER_ERRORS.ISOLATION_UNAVAILABLE,
      error: `script isolation could not start: ${err instanceof Error ? err.message : String(err)}`,
      escapedOpIds: [],
    });
    return;
  }
  runtime = built.runtime;
  if (msg.heartbeatIntervalMs && msg.heartbeatIntervalMs > 0) {
    startHeartbeat(msg.heartbeatIntervalMs);
  }
  const init = JSON.stringify({
    args: msg.args ?? null,
    preload: msg.determinismPreload ?? {},
    replayCounts: msg.replayCounts ?? {},
    replayElapsed: msg.replayElapsed ?? {},
  });
  // One loop turn between the arming beat and user code: the script may
  // block synchronously forever, and the beat's pipe write must not be
  // stuck behind it.
  setImmediate(() => callIsolate('start', msg.source, built.loweredBody, built.loweringError, init));
}

/** How often the host-liveness watchdog looks (RU-14.1 v2 #12). */
const HOST_WATCH_INTERVAL_MS = 1000;

/**
 * The host-liveness watchdog (RU-14.1 v2 #12): a worker thread — its own
 * event loop, so a synchronous runaway on the main thread cannot block it —
 * that ends this process the moment the host that forked it is gone. The
 * 'disconnect' handler below covers an idle container only; a busy one never
 * reaches it, and POSIX just reparents a child whose parent died (Windows
 * libuv already kills non-detached children with their parent's job). Gone
 * = the parent changed (POSIX reparenting) or the host pid no longer exists.
 * Unref'd: it never keeps the container alive by itself.
 */
function watchHost(hostPid: number): void {
  const watchdog = new Worker(
    `
    const { workerData } = require('node:worker_threads');
    setInterval(() => {
      let alive = process.ppid === workerData.hostPid;
      if (alive) {
        try { process.kill(workerData.hostPid, 0); } catch (err) { alive = err.code === 'EPERM'; }
      }
      if (!alive) process.kill(process.pid, 'SIGKILL');
    }, workerData.intervalMs);
    `,
    { eval: true, workerData: { hostPid, intervalMs: HOST_WATCH_INTERVAL_MS } },
  );
  // A watchdog that cannot run must not crash the container it guards.
  watchdog.on('error', (err) => {
    process.stderr.write(`host watchdog stopped: ${err instanceof Error ? err.message : String(err)}\n`);
  });
  watchdog.unref();
}

// Only wire the bridge when actually forked with an IPC channel — an
// accidental import must stay inert.
if (process.send) {
  watchHost(process.ppid);
  // RU-14 #26: a host that dies without SIGKILLing us leaves the IPC
  // channel closed — exit instead of lingering as an orphan. (A synchronous
  // runaway never gets here — the watchdog above ends that one.)
  process.on('disconnect', () => {
    process.exit(0);
  });
  // RU-14 3rd-pass #3: a container-side rejection must not crash the
  // container. (A floating rejection INSIDE the isolate surfaces through
  // callIsolate, with the same log line.)
  process.on('unhandledRejection', (reason) => {
    post({
      type: 'log',
      message: `unhandled rejection (kept for a later await): ${reason instanceof Error ? reason.message : String(reason)}`,
    });
  });
  process.on('message', (msg: HostToContainer) => {
    if (msg.type === 'start') {
      void boot(msg);
    } else if (msg.type === 'opResult') {
      if (msg.error) {
        callIsolate('opResult', msg.id, undefined, msg.error.code, msg.error.message ?? '');
      } else {
        callIsolate('opResult', msg.id, msg.value === undefined ? undefined : JSON.stringify(msg.value));
      }
    } else if (msg.type === 'pathLive') {
      callIsolate('pathLive', msg.path);
    }
  });
}
