/**
 * Script-isolation availability readout (Story 54.4, AC4 — SM Decision 7).
 *
 * Script execution needs the capability isolation the container builds:
 * isolated-vm (the isolate) + esbuild (the async lowering that carries the
 * logical path inside it). Both are OPTIONAL dependencies — an install where
 * either cannot load still installs and runs Hammoc, but scripts do not run:
 * every container launch is refused (fail-closed; no unisolated fallback).
 *
 * The judgment reproduces the container's own conditions: a one-off child of
 * the SAME Node executable, resolving the modules from this directory (the
 * container's), loads isolated-vm, creates an isolate and evaluates in it,
 * and lowers an async function with esbuild. A child — not this process —
 * so an ABI mismatch or a native-load crash can never take the server down.
 *
 * The probe child runs ASYNCHRONOUSLY (RU-14.2 v2 #4, owner decision
 * 2026-10-27): a synchronous child froze the whole server — every socket,
 * stream and REST call — for the probe's length, up to its 30 s timeout per
 * retry window. The server starts one probe in the background at boot (the
 * 54.1 "a server without instances never probes" rule is retired), and every
 * ask while it runs shares that same probe. Launch entries (hub create /
 * adopt / resume, dry run, a child spawn) await the verdict BEFORE their
 * synchronous section; the host's chokepoint then reads the settled verdict
 * synchronously and never probes itself.
 *
 * Consumer contract (54.3 AC8): `getScriptIsolationStatus()` →
 * `Promise<{ available, reason?, runtime? }>`.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from './errors.js';
import { CONTAINER_ENV_ALLOWLIST, ISOLATE_NODE_FLAGS } from './policy.js';

export interface ScriptIsolationStatus {
  /** true = scripts can run in this environment. */
  available: boolean;
  /** One human-readable line when unavailable (missing module / load error /
   * unsupported Node). */
  reason?: string;
  /** What runs scripts when available, e.g. "isolated-vm 6.2.0 + esbuild
   * 0.28.2 (Node v22.19.0)". */
  runtime?: string;
}

/** isolated-vm's supported Node floor (the adopted 6.x line: engines >=22). */
const MIN_NODE_MAJOR = 22;

const PROBE_TIMEOUT_MS = 30_000;

/** Runs in the probe child (CommonJS, `node -e`). argv: base file for module
 * resolution, isolated-vm module name, esbuild module name. Prints ONE JSON
 * line. */
const PROBE_SOURCE = `
const { createRequire } = require('node:module');
const [base, ivmName, esbuildName] = process.argv.slice(1);
const req = createRequire(base);
const version = (name) => { try { return req(name + '/package.json').version; } catch { return 'unknown'; } };
(async () => {
  let step = 'load ' + ivmName;
  // Only a module that cannot LOAD describes the environment. A failure after
  // both loaded (isolate allocation, the esbuild service starting) may be the
  // moment's resource pressure — reported as transient (RU-14.2 v2 #3).
  let loading = true;
  try {
    const ivm = req(ivmName);
    loading = false;
    step = 'evaluate in an isolate';
    const isolate = new ivm.Isolate({ memoryLimit: 8 });
    const ok = isolate.createContextSync().evalSync('6 * 7') === 42;
    isolate.dispose();
    if (!ok) throw new Error('isolate evaluation returned a wrong value');
    step = 'load ' + esbuildName;
    loading = true;
    const esbuild = req(esbuildName);
    loading = false;
    step = 'lower async functions';
    const out = (await esbuild.transform('async function f() { await 0; }', { loader: 'js', supported: { 'async-await': false } })).code;
    if (/\\bawait\\b/.test(out)) throw new Error('async lowering left an await');
    process.stdout.write(JSON.stringify({ available: true, runtime: 'isolated-vm ' + version(ivmName) + ' + esbuild ' + esbuild.version + ' (Node ' + process.version + ')' }) + '\\n');
  } catch (err) {
    process.stdout.write(JSON.stringify({ available: false, reason: step + ' failed: ' + String(err && err.message || err).split('\\n')[0], transient: !loading }) + '\\n');
  }
})();
`;

interface ProbeModules {
  isolatedVm: string;
  esbuild: string;
}

const DEFAULT_MODULES: ProbeModules = { isolatedVm: 'isolated-vm', esbuild: 'esbuild' };

/** Minimum spacing between probes after a transient death: a persistently
 * dying probe must not cost a child process (up to PROBE_TIMEOUT_MS) per
 * launch attempt (12th verify #7) — within the window the last transient
 * status is answered without probing again. */
const TRANSIENT_PROBE_RETRY_MS = 30_000;

let cached: ScriptIsolationStatus | null = null;
let lastTransient: { status: ScriptIsolationStatus; at: number } | null = null;
let transientRetryMs = TRANSIENT_PROBE_RETRY_MS;
let probeModules: ProbeModules = DEFAULT_MODULES;
/** The probe in flight — every ask while it runs shares it. */
let inFlight: Promise<ScriptIsolationStatus> | null = null;
/** Bumped by the test seam: a probe started before a reset records nothing. */
let generation = 0;

type ProbeVerdict = { status: ScriptIsolationStatus; definitive: boolean };

/** `definitive` — the judgment describes the ENVIRONMENT (Node floor, module
 * load result) and may be cached. A probe child that died without printing
 * its verdict (spawn failure, signal, timeout — the transient family) is NOT
 * definitive: the next ask probes again instead of freezing "unsupported"
 * for the server's lifetime (RU-14 12th pass). Neither is a failure the child
 * reports AFTER both modules loaded — isolate allocation, the esbuild service
 * (RU-14.2 v2 #3): resource pressure that passes. A permanent native crash also
 * lands here and re-probes per ask — correctness over caching. Never rejects. */
function probe(): Promise<ProbeVerdict> {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < MIN_NODE_MAJOR) {
    return Promise.resolve({
      status: {
        available: false,
        reason: `Node ${process.version} is outside the supported range for script isolation (Node >= ${MIN_NODE_MAJOR})`,
      },
      definitive: true,
    });
  }
  // The container's environment boundary (policy.ts), minus the memory flag.
  const allowed = new Set(CONTAINER_ENV_ALLOWLIST.map((k) => k.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && allowed.has(key.toUpperCase())) env[key] = value;
  }
  const died = (detail: string): ProbeVerdict => ({
    status: { available: false, reason: `isolation probe did not complete (${detail})` },
    definitive: false,
  });
  return new Promise<ProbeVerdict>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        process.execPath,
        // ISOLATE_NODE_FLAGS: the probe must judge under the container's own
        // launch conditions (RU-14 12th pass — isolated-vm's Node 20+ flag).
        [...ISOLATE_NODE_FLAGS, '-e', PROBE_SOURCE, fileURLToPath(import.meta.url), probeModules.isolatedVm, probeModules.esbuild],
        { env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      );
    } catch (err) {
      resolve(died(err instanceof Error ? err.message : String(err)));
      return;
    }
    let stdout = '';
    let settled = false;
    let timedOut = false;
    const finish = (verdict: ProbeVerdict): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(verdict);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, PROBE_TIMEOUT_MS);
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.on('error', (err) => finish(died(err.message)));
    child.on('close', (code, signal) => {
      if (!timedOut) {
        const line = stdout.trim().split('\n').pop() ?? '';
        try {
          const { transient, ...parsed } = JSON.parse(line) as ScriptIsolationStatus & { transient?: boolean };
          if (typeof parsed.available === 'boolean') {
            finish({ status: parsed, definitive: transient !== true });
            return;
          }
        } catch {
          // fall through — the probe itself died (native crash)
        }
      }
      finish(died(timedOut ? `timed out after ${PROBE_TIMEOUT_MS} ms` : signal ? `signal ${signal}` : `exit code ${code}`));
    });
  });
}

/** The latest verdict, read synchronously by the launch chokepoint: the
 * cached definitive judgment, else the last transient one (its retry window
 * is the ASK's concern — launch entries await getScriptIsolationStatus()
 * first, which re-probes an expired one). `null` = no verdict yet. */
export function settledScriptIsolationStatus(): ScriptIsolationStatus | null {
  return cached ?? lastTransient?.status ?? null;
}

/** Server-wide availability of script execution. Definitive judgments are
 * cached; a probe that died without a verdict is re-judged on the next ask
 * (rate-limited to one probe per transient-retry window). Asks while a probe
 * runs share it. Never rejects. */
export function getScriptIsolationStatus(): Promise<ScriptIsolationStatus> {
  if (cached) return Promise.resolve(cached);
  if (lastTransient && Date.now() - lastTransient.at < transientRetryMs) return Promise.resolve(lastTransient.status);
  if (inFlight) return inFlight;
  const gen = generation;
  const running = probe().then(({ status, definitive }) => {
    if (gen === generation) {
      if (definitive) {
        cached = status;
        lastTransient = null;
      } else {
        lastTransient = { status, at: Date.now() };
      }
      inFlight = null;
    }
    return status;
  });
  inFlight = running;
  return running;
}

/** The single fail-closed check every container launch passes through —
 * synchronous, on a verdict the launch entry already awaited. */
export function assertScriptIsolationAvailable(status: ScriptIsolationStatus): void {
  if (!status.available) {
    throw new ScriptRunnerError(
      SCRIPT_RUNNER_ERRORS.ISOLATION_UNAVAILABLE,
      `script execution is not supported in this environment — ${status.reason ?? 'isolation unavailable'}`,
    );
  }
}

/**
 * Test seam: drop the cached judgment and optionally point the probe at other
 * module names — a name that does not resolve injects a REAL load failure
 * through the same judgment (nothing is uninstalled). No argument restores
 * the product module names. A probe still running records nothing.
 */
export function resetScriptIsolationStatusForTests(
  modules?: Partial<ProbeModules>,
  opts?: { transientRetryMs?: number },
): void {
  cached = null;
  lastTransient = null;
  inFlight = null;
  generation++;
  transientRetryMs = opts?.transientRetryMs ?? TRANSIENT_PROBE_RETRY_MS;
  probeModules = { ...DEFAULT_MODULES, ...modules };
}
