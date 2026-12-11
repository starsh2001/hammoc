/**
 * A slow probe whose answer only changes when some files change, reused while
 * those files stay as they were (size + mtime of each).
 *
 * The bundled-binary model scan's path+mtime memo, generalized to several files
 * and to runs that must not be kept: a probe that timed out or failed to spawn
 * says nothing about the files, so it resolves `undefined` — handed to the
 * caller, never remembered. `maxAgeMs` bounds an answer whose truth may also
 * live outside the files (a credential the CLI keeps in the OS keyring), and
 * `forget()` drops it outright when the caller knows it just changed. Concurrent
 * calls on one signature share one run.
 *
 * The signature is taken BEFORE the run, so a file that changes while the probe
 * is running fails the next comparison and is probed again.
 */

import { promises as fs } from 'fs';
import { performance } from 'perf_hooks';

/** Size + mtime of each file (a missing file signs as absent) — equal strings, unchanged files. */
export async function signatureOf(files: readonly string[]): Promise<string> {
  const parts = await Promise.all(
    files.map(async (file) => {
      try {
        const stat = await fs.stat(file);
        return `${file}|${stat.size}|${stat.mtimeMs}`;
      } catch {
        return `${file}|-`;
      }
    }),
  );
  return parts.join('\n');
}

export interface KeyedProbe<T> {
  (): Promise<T | undefined>;
  /** Drop the kept answer, and disown a run in flight, so the next call probes afresh. */
  forget(): void;
}

export function fileKeyedProbe<T>(
  files: () => readonly string[],
  probe: () => Promise<T | undefined>,
  options: { maxAgeMs?: number } = {},
): KeyedProbe<T> {
  let kept: { signature: string; value: T; at: number } | null = null;
  let running: { signature: string; promise: Promise<T | undefined> } | null = null;
  // Monotonic: a wall clock set back would stretch the bound by the same amount.
  const fresh = (at: number) => options.maxAgeMs === undefined || performance.now() - at < options.maxAgeMs;

  const read = (async () => {
    const signature = await signatureOf(files());
    if (kept && kept.signature === signature && fresh(kept.at)) return kept.value;
    if (running?.signature === signature) return running.promise;

    const at = performance.now();
    // eslint-disable-next-line prefer-const -- read by the callback, which only runs after the assignment
    let entry: { signature: string; promise: Promise<T | undefined> };
    const promise: Promise<T | undefined> = probe().then((value) => {
      // A forget() during the run disowns it — its answer may predate the change.
      if (value !== undefined && running === entry) kept = { signature, value, at };
      return value;
    });
    entry = { signature, promise };
    running = entry;
    const clear = () => {
      if (running === entry) running = null;
    };
    entry.promise.then(clear, clear);
    return entry.promise;
  }) as KeyedProbe<T>;

  read.forget = () => {
    kept = null;
    running = null;
  };
  return read;
}
