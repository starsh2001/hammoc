/**
 * useMethodologyLoopMax — a project's dashboard loop iteration cap for one
 * methodology (`bmadLoopMax` · `grovespecLoopMax`).
 *
 * Read by the settings field (to edit it) and the dashboard loop card (to run
 * with it), so both see the same value: it comes from a project settings read
 * (useProjectSettingsRead) — fetched, then kept current through the
 * multi-device `project:settings-changed` feed and read again on reconnect (a
 * change made while disconnected sends nothing). A read is dropped when a newer
 * value — a pushed change or a later read — landed while it was out. The
 * overview's loop card shares the read its loop engine comes from
 * (`methodologyLoopMaxOf` — Story 66.1). `loopMax` is undefined until the first
 * answer arrives; a failed fetch with no value yet falls back to the default so
 * the loop card is never stuck waiting — flagged `unread`, not taken for "the
 * project stores no value", so the card can say whose cap it runs with.
 * `reload` reads again on demand (the loop card's retry — RU-04.2.1 v2 #25);
 * with no value yet the cap is pending again until that read answers.
 */

import {
  DEFAULT_METHODOLOGY_LOOP_MAX,
  type MethodologyLoopMaxKey,
  type ProjectSettingsApiResponse,
} from '@hammoc/shared';
import { useProjectSettingsRead, type ProjectSettingsRead } from './useProjectSettingsRead';

export interface MethodologyLoopMaxState {
  /** Effective cap (override ?? default); undefined while loading. */
  loopMax: number | undefined;
  /** True when the project stores its own value (not the default). */
  isOverride: boolean;
  /** True when the settings could not be read and `loopMax` is the default in their place. */
  unread: boolean;
  /** Apply a settings response (e.g. the PATCH result) without refetching. */
  apply: (settings: ProjectSettingsApiResponse) => void;
  /** Read the settings again (the loop card's retry). */
  reload: () => void;
}

/** One methodology's loop cap from a project settings read. */
export function methodologyLoopMaxOf(read: ProjectSettingsRead, settingKey: MethodologyLoopMaxKey): MethodologyLoopMaxState {
  const override = read.settings?.[settingKey];
  return {
    loopMax: read.loaded ? (override ?? DEFAULT_METHODOLOGY_LOOP_MAX) : undefined,
    isOverride: override !== undefined,
    unread: read.failed,
    apply: read.apply,
    reload: read.reload,
  };
}

export function useMethodologyLoopMax(
  projectSlug: string,
  settingKey: MethodologyLoopMaxKey,
): MethodologyLoopMaxState {
  return methodologyLoopMaxOf(useProjectSettingsRead(projectSlug), settingKey);
}
