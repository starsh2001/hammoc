/**
 * Detects whether the bundled Claude Code engine (the platform binary shipped
 * inside @anthropic-ai/claude-agent-sdk-<platform>-<arch>) actually recognizes a
 * given model id.
 *
 * Native 1M context is opted into via the `[1m]` model suffix, but the binary
 * only honors it for models baked into its own model table. If the selected model
 * is newer than the bundled binary, the suffix is silently ignored and the model
 * falls back to ~200K — which makes long sessions auto-compact far below their
 * real limit and can break resume (thinking-block signature rejection). This util
 * lets the server surface that silent fallback instead of failing mysteriously.
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { isNative1MModel } from '@hammoc/shared';
import { createLogger } from './logger.js';

const log = createLogger('bundledBinaryModelSupport');

/** Claude model ids embedded in the binary, e.g. claude-opus-4-8, claude-sonnet-4-6, claude-opus-4-20250514. */
const MODEL_ID_RE = /claude-(?:opus|sonnet|haiku|fable|mythos)-[0-9]+(?:-[0-9]+)*/g;

let cache: { path: string; mtimeMs: number; models: Set<string> } | null = null;
let scanPromise: Promise<Set<string>> | null = null;

const SDK_PKG = '@anthropic-ai/claude-agent-sdk';

let muslRuntime: boolean | undefined;

/** `excludeNetwork` exists at runtime on current Node 22 but is missing from @types/node. */
type DiagnosticReport = NodeJS.ProcessReport & { excludeNetwork?: boolean };

function diagnosticReport(): DiagnosticReport | undefined {
  return process.report as DiagnosticReport | undefined;
}

/**
 * Whether this Node runs on musl libc — the SDK's own rule (no glibc runtime version in the
 * diagnostic report header), decided ONCE. The SDK makes the same check on every `query()`
 * that lacks `pathToClaudeCodeExecutable`, and a default report reverse-resolves every open
 * TCP/UDP handle's addresses with synchronous DNS on the main thread: on Linux with a slow
 * reverse lookup (Docker Desktop port mapping ≈1s per connection, an unreachable DNS 10s per
 * address) the whole server froze (RU-02 v2 #7). Here the report is built with network
 * handles excluded where Node supports it; boot also primes this before the server listens.
 */
export function isMuslRuntime(): boolean {
  if (muslRuntime !== undefined) return muslRuntime;
  muslRuntime = false;
  if (process.platform !== 'linux') return muslRuntime;
  const report = diagnosticReport();
  if (typeof report?.getReport !== 'function') return muslRuntime;
  const canExclude = typeof report.excludeNetwork === 'boolean';
  const previous = canExclude ? report.excludeNetwork : undefined;
  if (canExclude) report.excludeNetwork = true;
  try {
    const header = (report.getReport() as { header?: { glibcVersionRuntime?: string } }).header;
    muslRuntime = header?.glibcVersionRuntime === undefined;
  } catch {
    // keep false — the glibc package first, the SDK's order when it cannot tell
  } finally {
    if (canExclude) report.excludeNetwork = previous as boolean;
  }
  return muslRuntime;
}

/**
 * Boot-time preparation (call before the server listens): stop diagnostic reports from
 * reverse-resolving network handles — nothing in Hammoc reads those host names, and any
 * other library that builds a report to tell libc apart would otherwise block on DNS the
 * same way — and settle the libc check while no connection is open (Node versions without
 * `process.report.excludeNetwork` cannot exclude them later).
 */
export function prepareBundledEngineResolution(): void {
  const report = diagnosticReport();
  if (report && typeof report.excludeNetwork === 'boolean') {
    report.excludeNetwork = true;
  } else if (process.platform === 'linux') {
    log.warn('process.report.excludeNetwork is unavailable on this Node — the engine libc check runs once at boot instead');
  }
  isMuslRuntime();
}

/**
 * Resolve the platform binary path (claude.exe on Windows, claude elsewhere) bundled inside
 * @anthropic-ai/claude-agent-sdk, or null if not installed. Same package order as the SDK's
 * own lookup — on Linux both the glibc and the `-musl` package can be installed, so the libc
 * decides which goes first. Every SDK `query()` passes this as `pathToClaudeCodeExecutable`
 * so the SDK skips its per-call lookup (RU-02 v2 #7); CLI mode (cliSessionPool) prefers this
 * version-pinned engine over a system install — the same Claude Code CLI binary, so SDK and
 * CLI modes run the identical engine.
 */
export function resolveBundledBinaryPath(): string | null {
  const platform = process.platform;
  const arch = process.arch;
  const exe = platform === 'win32' ? 'claude.exe' : 'claude';
  const pkgs = platform === 'android'
    ? [`${SDK_PKG}-linux-${arch}-android`]
    : platform === 'linux'
      ? (isMuslRuntime()
          ? [`${SDK_PKG}-linux-${arch}-musl`, `${SDK_PKG}-linux-${arch}`]
          : [`${SDK_PKG}-linux-${arch}`, `${SDK_PKG}-linux-${arch}-musl`])
      : [`${SDK_PKG}-${platform}-${arch}`];
  const require = createRequire(import.meta.url);
  for (const pkg of pkgs) {
    try {
      const binPath = path.join(path.dirname(require.resolve(`${pkg}/package.json`)), exe);
      if (fs.existsSync(binPath)) return binPath;
    } catch {
      // not installed — try the next package
    }
  }
  return null;
}

/** Stream the (large) binary in chunks and collect every Claude model id it contains. */
function scanBinaryForModels(binPath: string): Promise<Set<string>> {
  return new Promise((resolve) => {
    const models = new Set<string>();
    let tail = '';
    const stream = fs.createReadStream(binPath, { encoding: 'latin1', highWaterMark: 1 << 22 });
    stream.on('data', (chunk) => {
      const text = tail + (chunk as string);
      const matches = text.match(MODEL_ID_RE);
      if (matches) for (const m of matches) models.add(m);
      // keep a small overlap so ids straddling a chunk boundary still match
      tail = text.slice(-64);
    });
    stream.on('end', () => resolve(models));
    stream.on('error', (err) => {
      log.warn(`binary model scan failed: ${err instanceof Error ? err.message : String(err)}`);
      resolve(new Set());
    });
  });
}

/** Model ids the bundled binary recognizes (memoized by path+mtime). Empty set if unreadable. */
async function getRecognizedModels(): Promise<Set<string>> {
  const binPath = resolveBundledBinaryPath();
  if (!binPath) return new Set();
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(binPath).mtimeMs; } catch { return new Set(); }
  if (cache && cache.path === binPath && cache.mtimeMs === mtimeMs) return cache.models;
  if (!scanPromise) {
    scanPromise = scanBinaryForModels(binPath).then((models) => {
      cache = { path: binPath, mtimeMs, models };
      scanPromise = null;
      return models;
    });
  }
  return scanPromise;
}

/**
 * True when `model` is a known native-1M model but the bundled binary does NOT
 * recognize it — so its 1M context silently falls back to ~200K. Conservative:
 * returns false (no warning) for bare aliases, unreadable binaries, or uncertainty.
 */
export async function modelMissingNative1MSupport(model?: string): Promise<boolean> {
  if (!model) return false;
  const base = model.replace(/\[1m\]$/i, '');
  // Only fully-versioned ids are checkable against the binary; bare aliases like
  // 'opus'/'sonnet' resolve to a concrete model server-side, so skip them.
  if (!/^claude-(?:opus|sonnet|haiku|fable|mythos)-[0-9]/.test(base)) return false;
  if (!isNative1MModel(base)) return false;

  const recognized = await getRecognizedModels();
  if (recognized.size === 0) return false; // couldn't read the binary → don't false-warn

  for (const r of recognized) {
    // exact, or either is the date-suffixed snapshot of the other
    if (r === base || isDateSnapshotOf(r, base) || isDateSnapshotOf(base, r)) return false;
  }
  return true;
}

/**
 * True when `longer` is `shorter` plus a date suffix (claude-opus-4-5-20251101 vs
 * claude-opus-4-5). The suffix must be date-shaped: a bare `-N` version segment is
 * a DIFFERENT model, not a snapshot — a binary that only knows claude-opus-5 must
 * not count as recognizing claude-opus-5-5.
 */
function isDateSnapshotOf(longer: string, shorter: string): boolean {
  return longer.startsWith(`${shorter}-`) && /^\d{8}$/.test(longer.slice(shorter.length + 1));
}
