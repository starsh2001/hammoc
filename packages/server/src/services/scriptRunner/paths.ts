/**
 * Checkpoint location (Story 52.1, AC2 / SM Decision 2).
 *
 * Root = `~/.hammoc/script-runner/<projectSlug>/<instanceId>/` — inside the
 * Hammoc home, NOT the project repo (no git pollution) and NOT OS temp
 * (restart survival). `HAMMOC_HOME_OVERRIDE` is honored first, mirroring the
 * harnessPaths precedent with a local resolver (existing utils untouched —
 * hard constraint 2). The server test suite's homedir sandbox is the second
 * net; per-suite overrides remain the discipline.
 */
import os from 'node:os';
import path from 'node:path';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from './errors.js';

const HAMMOC_HOME_OVERRIDE_ENV = 'HAMMOC_HOME_OVERRIDE';

/** Absolute path of the script-runner checkpoint root (override-aware). */
export function getScriptRunnerRoot(): string {
  const override = process.env[HAMMOC_HOME_OVERRIDE_ENV];
  const home = override && override.length > 0 ? override : os.homedir();
  return path.join(home, '.hammoc', 'script-runner');
}

/** Reject path components that could escape the checkpoint root. */
function assertSafeComponent(value: string, label: string): void {
  if (
    value.length === 0 ||
    value.includes('\0') ||
    value.includes('/') ||
    value.includes('\\') ||
    value === '.' ||
    value === '..'
  ) {
    throw new ScriptRunnerError(
      SCRIPT_RUNNER_ERRORS.CHECKPOINT_FORMAT,
      `unsafe ${label} for checkpoint path: ${JSON.stringify(value)}`,
    );
  }
}

/** Per-instance checkpoint directory. `root` overrides the default resolution (harness use). */
export function getInstanceDir(projectSlug: string, instanceId: string, root?: string): string {
  assertSafeComponent(projectSlug, 'projectSlug');
  assertSafeComponent(instanceId, 'instanceId');
  return path.join(root ?? getScriptRunnerRoot(), projectSlug, instanceId);
}

/** Per-project checkpoint directory (registry restore scans this). */
export function getProjectDir(projectSlug: string, root?: string): string {
  assertSafeComponent(projectSlug, 'projectSlug');
  return path.join(root ?? getScriptRunnerRoot(), projectSlug);
}
