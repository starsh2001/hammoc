/**
 * useProjectEffectiveEngine — the engine a project's NEW sessions default to
 * (project override > global default > Claude), as the server computes it
 * (Story BS-38).
 *
 * The dashboard loop cards bake this into the generated runner source when the
 * engine selector is on Default, so the loop runs where single launches go.
 * The value is the settings API's `effectiveProvider` — the chain is never
 * re-implemented here. It stays current through the multi-device
 * `project:settings-changed` feed (project override), refetches when the
 * global default engine changes (the preferences store follows its own feed),
 * and reads again on reconnect — a change made while disconnected sends
 * nothing (the same rule as useMethodologyLoopMax). A read is dropped when a
 * newer value — a pushed change or a later read — landed while it was out.
 *
 * `engine` is undefined while loading or after a failed fetch — callers block
 * the run rather than guess (`failed` tells the two apart). `reload` reads
 * again on demand (the loop card's retry — RU-04.2.1 v2 #25): a failed state
 * goes back to loading while it is out, and the read takes the same
 * newer-value check as every other read.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { EngineProvider, ProjectSettingsApiResponse } from '@hammoc/shared';
import { projectsApi } from '../services/api/projects';
import { getSocket } from '../services/socket';
import { usePreferencesStore } from '../stores/preferencesStore';

export interface ProjectEffectiveEngineState {
  engine: EngineProvider | undefined;
  failed: boolean;
  /** Read the settings again (no-op before the first mount's read is wired). */
  reload: () => void;
}

export function useProjectEffectiveEngine(projectSlug: string): ProjectEffectiveEngineState {
  const [engine, setEngine] = useState<EngineProvider | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const globalDefault = usePreferencesStore((s) => s.preferences.defaultProvider);
  const reloadRef = useRef<() => void>(() => {});

  const apply = useCallback((settings: ProjectSettingsApiResponse) => {
    setEngine(settings.effectiveProvider);
    setFailed(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Bumped by every value that lands; a read answers only if nothing newer
    // did — a push during a read beats the read's late answer (RU-08 v2 #15).
    let version = 0;
    const load = () => {
      const asked = version;
      projectsApi
        .getSettings(projectSlug)
        .then((data) => {
          if (cancelled || version !== asked) return;
          version++;
          apply(data);
        })
        .catch(() => {
          // A value that landed earlier still stands; only none at all is a failure.
          if (cancelled || version !== 0) return;
          setEngine(undefined);
          setFailed(true);
        });
    };
    load();
    reloadRef.current = () => {
      // No value yet: show "checking" again instead of the failure while it reads.
      if (version === 0) setFailed(false);
      load();
    };

    const socket = getSocket();
    const handler = (data: { projectSlug: string; settings: ProjectSettingsApiResponse }) => {
      if (data.projectSlug !== projectSlug) return;
      version++;
      apply(data.settings);
    };
    socket.on('project:settings-changed', handler);
    socket.on('connect', load);
    return () => {
      cancelled = true;
      socket.off('project:settings-changed', handler);
      socket.off('connect', load);
    };
  }, [projectSlug, apply, globalDefault]);

  const reload = useCallback(() => reloadRef.current(), []);
  return { engine, failed, reload };
}
