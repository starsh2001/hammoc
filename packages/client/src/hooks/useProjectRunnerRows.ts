/**
 * useProjectRunnerRows — the project's runner instance list, the runner tab's
 * own read, refetched on `runner:instances-change` and on reconnect. A screen
 * reads it once and hands it to every piece that shows it (the overview's stop
 * notice and launch buttons — Story 66.1). Null until the first read lands (and
 * while there is no project); a failed refetch keeps the last list (a failed read
 * must not hide a real stop or a running loop), and a failed first read is
 * retried with backoff (with no change to read on, the list would stay unknown)
 * — unless it is a 404: the project cannot be resolved and would 404 forever,
 * so the read waits for the project's re-registration instead (RU-15.2 v2 #31).
 */

import { useEffect, useState } from 'react';
import type { ProjectListChangeEvent, RunnerInstanceRow } from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import { scriptRunnerApi } from '../services/api/scriptRunner';
import { getSocket, joinProjectRoom, leaveProjectRoom } from '../services/socket';

const REFETCH_DEBOUNCE_MS = 250;
const FIRST_READ_RETRY_MS = 1000;
const FIRST_READ_RETRY_MAX_MS = 30_000;

export function useProjectRunnerRows(projectSlug: string | undefined): RunnerInstanceRow[] | null {
  const [rows, setRows] = useState<RunnerInstanceRow[] | null>(null);

  useEffect(() => {
    setRows(null);
    if (!projectSlug) return;
    let alive = true;
    let sequence = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let retryDelay = FIRST_READ_RETRY_MS;
    let loaded = false;
    const load = () => {
      if (retry) clearTimeout(retry);
      retry = null;
      const request = ++sequence;
      scriptRunnerApi.listInstances(projectSlug).then(
        (value) => {
          if (alive && request === sequence) {
            loaded = true;
            setRows(value.instances);
          }
        },
        (err: unknown) => {
          // Keep the last list — the next change or reconnect reads again. With
          // no list yet nothing may come to read again, so retry — but not a
          // project that is gone (404): its re-registration reads again.
          if (!alive || loaded || request !== sequence) return;
          if (err instanceof ApiError && err.status === 404) return;
          retry = setTimeout(load, retryDelay);
          retryDelay = Math.min(retryDelay * 2, FIRST_READ_RETRY_MAX_MS);
        }
      );
    };
    const socket = getSocket();
    joinProjectRoom(projectSlug);
    // Case-folded: Windows can spell one project's slug with either drive-letter case.
    const onChange = (data: { projectSlug: string }) => {
      if (data.projectSlug.toLowerCase() !== projectSlug.toLowerCase()) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        load();
      }, REFETCH_DEBOUNCE_MS);
    };
    // The socket re-joins its held project rooms itself on every connect, before this runs.
    const onReconnect = () => {
      load();
    };
    const onProjectListChange = (data: ProjectListChangeEvent) => {
      if (data.change !== 'created' || data.projectSlug.toLowerCase() !== projectSlug.toLowerCase()) return;
      load();
    };
    socket.on('runner:instances-change', onChange);
    socket.on('project:list-change', onProjectListChange);
    socket.on('connect', onReconnect);
    load();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      if (retry) clearTimeout(retry);
      socket.off('runner:instances-change', onChange);
      socket.off('project:list-change', onProjectListChange);
      socket.off('connect', onReconnect);
      leaveProjectRoom(projectSlug);
    };
  }, [projectSlug]);

  return rows;
}
