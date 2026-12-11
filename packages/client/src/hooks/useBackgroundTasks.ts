/**
 * ISSUE-134 — the post-turn background-task feed for the chat view.
 *
 * The in-turn indicators are driven by the live stream, which is exactly why the
 * work disappeared: when the turn finalizes, the stream is gone and so is every
 * counter derived from it. This hook is the opposite shape — a POLL against the
 * server's transcript+process view, active precisely while the session is NOT
 * streaming. The two never overlap, so the chat never shows two sources of truth
 * for the same task.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { SessionBackgroundTasksResponse } from '@hammoc/shared';

import { backgroundTasksApi } from '../services/api/backgroundTasks';

/** Poll cadence. A surviving task is a minutes-scale fact, not a seconds-scale one. */
export const BACKGROUND_TASKS_POLL_MS = 15_000;

interface UseBackgroundTasksResult {
  state: SessionBackgroundTasksResponse | null;
  refresh: () => void;
}

export function useBackgroundTasks(
  projectSlug: string | null,
  sessionId: string | null,
  enabled: boolean,
): UseBackgroundTasksResult {
  const [state, setState] = useState<SessionBackgroundTasksResponse | null>(null);
  // Guards a slow response from painting a session the user has already left.
  const targetRef = useRef<string | null>(null);
  targetRef.current = projectSlug && sessionId ? `${projectSlug}/${sessionId}` : null;

  const fetchOnce = useCallback(async () => {
    if (!projectSlug || !sessionId) return;
    const target = `${projectSlug}/${sessionId}`;
    try {
      const next = await backgroundTasksApi.list(projectSlug, sessionId);
      if (targetRef.current === target) setState(next);
    } catch {
      // A failed poll leaves the last known answer standing: dropping the bar on a
      // transient error would make running work vanish again, which is the defect.
    }
  }, [projectSlug, sessionId]);

  useEffect(() => {
    if (!enabled || !projectSlug || !sessionId) {
      setState(null);
      return;
    }
    void fetchOnce();
    const id = setInterval(() => {
      // Polling a hidden tab buys nothing — the answer is re-fetched on return.
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void fetchOnce();
    }, BACKGROUND_TASKS_POLL_MS);
    return () => clearInterval(id);
  }, [enabled, projectSlug, sessionId, fetchOnce]);

  return { state, refresh: () => void fetchOnce() };
}
