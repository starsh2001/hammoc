/**
 * useProjectSettingsRead — one read of a project's settings for a screen, shared by
 * the pieces that need them (Story 66.1): on the BMad / GroveSpec overviews the
 * dashboard loop's engine (useProjectEffectiveEngine) and its iteration cap
 * (useMethodologyLoopMax) both come from it, so a mount, a reconnect or a retry
 * reads once, not once per piece.
 *
 * Read on mount and again on reconnect (a change made while disconnected sends
 * nothing); kept current through the multi-device `project:settings-changed` feed.
 * A read is dropped when a newer value — a pushed change or a later read — landed
 * while it was out (RU-08 v2 #15). `settings` is undefined until the first answer;
 * `failed` says no value could be read at all (a failed read keeps a value already
 * known). `reload` reads again on demand (a card's retry — RU-04.2.1 v2 #25): with
 * no value yet it goes back to loading while it is out.
 *
 * `followGlobalDefault` also reads again when the global default engine changes —
 * the effective engine follows it (BS-38). Until that read lands the engine known
 * before stands; if it fails, the engine is gone (`engineLost`, and `engineFailed`
 * until a retry goes out) while the rest of the settings stand, until a value lands.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectSettingsApiResponse } from '@hammoc/shared';
import { projectsApi } from '../services/api/projects';
import { getSocket } from '../services/socket';
import { usePreferencesStore } from '../stores/preferencesStore';

export interface ProjectSettingsRead {
  /** The latest settings; undefined until the first answer. */
  settings: ProjectSettingsApiResponse | undefined;
  /** An answer came — a value, or a failure — and no reload with no value is out. */
  loaded: boolean;
  /** No value could be read: the read failed with nothing known. */
  failed: boolean;
  /** A read after a global-default change failed — the engine known before no longer stands. */
  engineLost: boolean;
  /** `engineLost`, and no read is out (the last one failed). */
  engineFailed: boolean;
  /** Take a settings response (e.g. a PATCH result) without reading. */
  apply: (settings: ProjectSettingsApiResponse) => void;
  /** Read the settings again (no-op before the mount's read is wired). */
  reload: () => void;
}

export function useProjectSettingsRead(
  projectSlug: string,
  options: { followGlobalDefault?: boolean } = {},
): ProjectSettingsRead {
  const followGlobalDefault = options.followGlobalDefault === true;
  const [settings, setSettings] = useState<ProjectSettingsApiResponse | undefined>(undefined);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [engineLost, setEngineLost] = useState(false);
  const [engineFailed, setEngineFailed] = useState(false);
  const globalDefault = usePreferencesStore((s) => s.preferences.defaultProvider);
  const reloadRef = useRef<() => void>(() => {});
  const followRef = useRef<() => void>(() => {});

  const apply = useCallback((next: ProjectSettingsApiResponse) => {
    setSettings(next);
    setLoaded(true);
    setFailed(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Bumped by every value that lands; a read answers only if nothing newer did.
    let version = 0;
    let hasValue = false;
    // Set by a global-default change until a value lands: the engine known before is stale.
    let engineStale = false;
    setSettings(undefined);
    setLoaded(false);
    setFailed(false);
    setEngineLost(false);
    setEngineFailed(false);

    const land = (data: ProjectSettingsApiResponse) => {
      version++;
      hasValue = true;
      engineStale = false;
      setEngineLost(false);
      setEngineFailed(false);
      apply(data);
    };
    const load = () => {
      const asked = version;
      projectsApi
        .getSettings(projectSlug)
        .then((data) => {
          if (cancelled || version !== asked) return;
          land(data);
        })
        .catch(() => {
          if (cancelled) return;
          setLoaded(true);
          // A value that landed earlier still stands; only none at all is a failure.
          if (!hasValue) setFailed(true);
          if (engineStale) {
            setEngineLost(true);
            setEngineFailed(true);
          }
        });
    };
    load();
    reloadRef.current = () => {
      // No value yet: show "checking" again instead of the failure while it reads.
      if (!hasValue) {
        setLoaded(false);
        setFailed(false);
      }
      if (engineStale) setEngineFailed(false);
      load();
    };
    followRef.current = () => {
      // A read still out was asked under the old default — its engine is stale.
      version++;
      engineStale = true;
      load();
    };

    const socket = getSocket();
    const handler = (data: { projectSlug: string; settings: ProjectSettingsApiResponse }) => {
      if (data.projectSlug !== projectSlug) return;
      land(data.settings);
    };
    socket.on('project:settings-changed', handler);
    socket.on('connect', load);
    return () => {
      cancelled = true;
      reloadRef.current = () => {};
      followRef.current = () => {};
      socket.off('project:settings-changed', handler);
      socket.off('connect', load);
    };
  }, [projectSlug, apply]);

  // The global default the current read was asked under — a change reads again.
  const defaultSeenRef = useRef(globalDefault);
  useEffect(() => {
    if (defaultSeenRef.current === globalDefault) return;
    defaultSeenRef.current = globalDefault;
    if (followGlobalDefault) followRef.current();
  }, [globalDefault, followGlobalDefault]);

  const reload = useCallback(() => reloadRef.current(), []);
  return { settings, loaded, failed, engineLost, engineFailed, apply, reload };
}
