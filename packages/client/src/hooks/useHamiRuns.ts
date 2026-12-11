/**
 * useHamiRuns — every project's runs for Hami's runs list (2026-10-21): the
 * stops a person resumes, the trees executing and the roots ended within a day
 * (`GET /api/runner/runs`).
 *
 * Re-read on mount, on reconnect and on every `representative:summary` — the
 * Hami lists' change signal (useHamiNews): the server sends it whenever any
 * project's run list changes, to the `dashboard` room joined while the list is
 * on screen. A progress line is not a list change, so the list is also re-read
 * every 15 seconds while the page is visible. Every request takes a turn number
 * and only the latest one lands; a failed re-read keeps the last list.
 * Screen-local state only, like the other Hami lists.
 */

import { useEffect, useState } from 'react';
import type { RunnerRunsResponse } from '@hammoc/shared';
import { scriptRunnerApi } from '../services/api/scriptRunner';
import { getSocket } from '../services/socket';
import { useDashboardStore } from '../stores/dashboardStore';

const REFETCH_DEBOUNCE_MS = 250;
export const HAMI_RUNS_POLL_MS = 15_000;

export interface UseHamiRunsReturn {
  /** Undefined until the first list arrives. */
  runs: RunnerRunsResponse | undefined;
  /** The last read failed (the last list, if any, stays). */
  loadFailed: boolean;
}

export function useHamiRuns(): UseHamiRunsReturn {
  const [runs, setRuns] = useState<RunnerRunsResponse>();
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    const socket = getSocket();
    const { subscribe, unsubscribe } = useDashboardStore.getState();
    let disposed = false;
    let turn = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const fetchRuns = () => {
      const mine = ++turn;
      scriptRunnerApi.listRuns().then(
        (value) => {
          if (disposed || mine !== turn) return;
          setRuns(value);
          setLoadFailed(false);
        },
        () => {
          if (!disposed && mine === turn) setLoadFailed(true);
        },
      );
    };
    const onChange = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        fetchRuns();
      }, REFETCH_DEBOUNCE_MS);
    };
    const poll = setInterval(() => {
      if (document.visibilityState === 'visible') fetchRuns();
    }, HAMI_RUNS_POLL_MS);

    subscribe();
    socket.on('representative:summary', onChange);
    socket.on('connect', fetchRuns);
    fetchRuns();

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      clearInterval(poll);
      socket.off('representative:summary', onChange);
      socket.off('connect', fetchRuns);
      unsubscribe();
    };
  }, []);

  return { runs, loadFailed };
}
