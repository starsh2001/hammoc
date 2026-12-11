/**
 * Shared helpers for the scriptRunner vitest suites (Story 52.1).
 *
 * Every suite runs on a per-test temp Hammoc home via HAMMOC_HOME_OVERRIDE —
 * the per-suite discipline the story mandates; the global homedir sandbox in
 * vitest.setup.ts is only the second net.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach } from 'vitest';
import { CheckpointStore } from '../checkpointStore.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../errors.js';
import { ScriptRunner, type ScriptRunnerOptions } from '../hostRunner.js';
import type { ScriptEngine } from '../types.js';

/** Install per-test HAMMOC_HOME_OVERRIDE hooks; returns an accessor for the dir. */
export function useTempHammocHome(): () => string {
  let dir = '';
  let previous: string | undefined;
  beforeEach(() => {
    previous = process.env.HAMMOC_HOME_OVERRIDE;
    dir = mkdtempSync(join(tmpdir(), 'hs-runner-test-'));
    process.env.HAMMOC_HOME_OVERRIDE = dir;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
    else process.env.HAMMOC_HOME_OVERRIDE = previous;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup (Windows file locks)
    }
  });
  return () => dir;
}

export const TEST_PROJECT = 'script-runner-tests';

export function makeRunner(
  instanceId: string,
  engine: ScriptEngine,
  opts?: Omit<ScriptRunnerOptions, 'store' | 'engine'>,
): { store: CheckpointStore; runner: ScriptRunner } {
  const store = new CheckpointStore(TEST_PROJECT, instanceId);
  const runner = new ScriptRunner({ store, engine, ...opts });
  return { store, runner };
}

export function outcomesByKey(runner: ScriptRunner, from = 0): Map<string, string> {
  const map = new Map<string, string>();
  for (const record of runner.callOutcomes.slice(from)) map.set(record.key, record.outcome);
  return map;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A mock turn the test ends: `wait` holds until `open()` runs, so the steps
 * a scenario needs inside the turn happen in the test's order, not inside a
 * delay that load can outrun (RU-14.1 v2 verify6). A host abort ends the
 * wait like the mock engine's delayed turn. */
export function turnGate(): { open: () => void; wait: (signal?: AbortSignal) => Promise<void> } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const wait = (signal?: AbortSignal) =>
    Promise.race([
      opened,
      new Promise<never>((_, reject) =>
        signal?.addEventListener(
          'abort',
          () => reject(new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ENGINE_ERROR, 'mock turn aborted')),
          { once: true },
        ),
      ),
    ]);
  return { open, wait };
}

export async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await sleep(10);
  }
  return cond();
}
