/**
 * Start a script run the way every launcher does (runner tab, story launcher, loop
 * cards): a run never waits for an approval, so when the project's permission setting
 * would leave it waiting, the server refuses the launch (RUNNER_RUN_LEVEL_REQUIRED) and
 * this hook asks the person for the run level, then launches again with the pick.
 * `launch` resolves to the new instance, or null when the person cancelled.
 *
 * `proceed` (SR-B v2 #25) is asked after the pick, right before the launch is sent
 * again: the pick can stay open for a while, and a launcher that judged "nothing of
 * mine is going" at the click must judge it again now. False starts nothing (null).
 */

import { useCallback, useState, type ReactNode } from 'react';
import { RUNNER_RUN_LEVEL_REQUIRED, type RunnerInstanceRow, type RunnerRunLevel } from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import { scriptRunnerApi, type RunnerCreateInput } from '../services/api/scriptRunner';
import { RunnerRunLevelDialog } from '../components/scriptRunner/RunnerRunLevelDialog';

interface PendingPick {
  currentMode?: string;
  resolve: (level: RunnerRunLevel | null) => void;
}

export interface RunnerLaunchOptions {
  /** Asked after the run-level pick, before launching again — false starts nothing. */
  proceed?: () => boolean;
}

export function useRunnerLaunch(projectSlug: string): {
  launch: (input: RunnerCreateInput, options?: RunnerLaunchOptions) => Promise<RunnerInstanceRow | null>;
  dialog: ReactNode;
} {
  const [pending, setPending] = useState<PendingPick | null>(null);

  const launch = useCallback(
    async (input: RunnerCreateInput, options?: RunnerLaunchOptions): Promise<RunnerInstanceRow | null> => {
      try {
        return (await scriptRunnerApi.createInstance(projectSlug, input)).instance;
      } catch (err) {
        if (!(err instanceof ApiError) || err.code !== RUNNER_RUN_LEVEL_REQUIRED) throw err;
        const currentMode = (err.details as { effectivePermissionMode?: string } | undefined)?.effectivePermissionMode;
        const level = await new Promise<RunnerRunLevel | null>((resolve) => setPending({ currentMode, resolve }));
        setPending(null);
        if (level === null) return null;
        if (options?.proceed && !options.proceed()) return null;
        return (await scriptRunnerApi.createInstance(projectSlug, { ...input, runLevel: level })).instance;
      }
    },
    [projectSlug],
  );

  const dialog = pending ? (
    <RunnerRunLevelDialog
      currentMode={pending.currentMode}
      onPick={(level) => pending.resolve(level)}
      onCancel={() => pending.resolve(null)}
    />
  ) : null;

  return { launch, dialog };
}
