/**
 * useProjectEffectiveEngine — the engine a project's NEW sessions default to
 * (project override > global default > Claude), as the server computes it
 * (Story BS-38).
 *
 * The dashboard loop cards bake this into the generated runner source when the
 * engine selector is on Default, so the loop runs where single launches go.
 * The value is the settings API's `effectiveProvider` — the chain is never
 * re-implemented here. It comes from a project settings read
 * (useProjectSettingsRead) that follows the global default engine: it stays
 * current through the multi-device `project:settings-changed` feed (project
 * override), reads again when the global default engine changes (the
 * preferences store follows its own feed) and on reconnect — a change made while
 * disconnected sends nothing. A read is dropped when a newer value — a pushed
 * change or a later read — landed while it was out. A screen that also shows the
 * loop cap derives both from one read (`effectiveEngineOf` — Story 66.1).
 *
 * `engine` is undefined while loading or after a failed fetch — callers block
 * the run rather than guess (`failed` tells the two apart). `reload` reads
 * again on demand (the loop card's retry — RU-04.2.1 v2 #25): a failed state
 * goes back to loading while it is out, and the read takes the same
 * newer-value check as every other read.
 */

import type { EngineProvider } from '@hammoc/shared';
import { useProjectSettingsRead, type ProjectSettingsRead } from './useProjectSettingsRead';

export interface ProjectEffectiveEngineState {
  engine: EngineProvider | undefined;
  failed: boolean;
  /** Read the settings again (no-op before the first mount's read is wired). */
  reload: () => void;
}

/** The effective engine of a settings read that follows the global default. */
export function effectiveEngineOf(read: ProjectSettingsRead): ProjectEffectiveEngineState {
  return {
    engine: read.engineLost ? undefined : read.settings?.effectiveProvider,
    failed: read.failed || read.engineFailed,
    reload: read.reload,
  };
}

export function useProjectEffectiveEngine(projectSlug: string): ProjectEffectiveEngineState {
  return effectiveEngineOf(useProjectSettingsRead(projectSlug, { followGlobalDefault: true }));
}
