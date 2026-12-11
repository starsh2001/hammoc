/**
 * useMethodologyLoopMax — a project's dashboard loop iteration cap for one
 * methodology (`bmadLoopMax` · `grovespecLoopMax`).
 *
 * Read by the settings field (to edit it) and the dashboard loop card (to run
 * with it), so both see the same value: fetched from the project settings,
 * then kept current through the multi-device `project:settings-changed` feed
 * and read again on reconnect (a change made while disconnected sends nothing).
 * A read is dropped when a newer value — a pushed change or a later read —
 * landed while it was out. `loopMax` is undefined until the first answer
 * arrives; a failed fetch with no value yet falls back to the default so the
 * loop card is never stuck waiting — flagged `unread`, not taken for "the
 * project stores no value", so the card can say whose cap it runs with.
 * `reload` reads again on demand (the loop card's retry — RU-04.2.1 v2 #25);
 * with no value yet the cap is pending again until that read answers.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_METHODOLOGY_LOOP_MAX,
  type MethodologyLoopMaxKey,
  type ProjectSettingsApiResponse,
} from '@hammoc/shared';
import { projectsApi } from '../services/api/projects';
import { getSocket } from '../services/socket';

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

export function useMethodologyLoopMax(
  projectSlug: string,
  settingKey: MethodologyLoopMaxKey,
): MethodologyLoopMaxState {
  const [override, setOverride] = useState<number | undefined>(undefined);
  const [loaded, setLoaded] = useState(false);
  const [unread, setUnread] = useState(false);
  const reloadRef = useRef<() => void>(() => {});

  const apply = useCallback(
    (settings: ProjectSettingsApiResponse) => {
      setOverride(settings[settingKey]);
      setLoaded(true);
      setUnread(false);
    },
    [settingKey],
  );

  useEffect(() => {
    let cancelled = false;
    // Bumped by every value that lands; a read answers only if nothing newer did.
    let version = 0;
    setLoaded(false);
    setUnread(false);
    setOverride(undefined);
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
          if (cancelled) return;
          setLoaded(true);
          // A value that landed earlier still stands; only none at all is unread.
          if (version === 0) setUnread(true);
        });
    };
    load();
    reloadRef.current = () => {
      // No value yet: the default stand-in waits for this read, not runs ahead of it.
      if (version === 0) {
        setLoaded(false);
        setUnread(false);
      }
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
  }, [projectSlug, apply]);

  const reload = useCallback(() => reloadRef.current(), []);

  return {
    loopMax: loaded ? (override ?? DEFAULT_METHODOLOGY_LOOP_MAX) : undefined,
    isOverride: override !== undefined,
    unread,
    apply,
    reload,
  };
}
