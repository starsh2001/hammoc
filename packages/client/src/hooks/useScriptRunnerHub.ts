/**
 * Script-runner hub data lifecycle (Story 54.3) — joins the project room,
 * loads the instance list (and the open instance's detail), and refetches on
 * `runner:instances-change` (short debounce — a burst of transitions becomes
 * one refetch) and on reconnect (the retired queue hooks' reconnect idiom).
 *
 * A call finishing, a log line or a new execution position is not a state
 * transition: the server pushes `runner:instance-progress` for it instead
 * (throttled per instance), and the open detail — or, on the hub, the rows'
 * latest-log lines — refetch on it. Nothing is polled while a script waits
 * on a model turn; the only timers left heal a failed detail or list read.
 */

import { useCallback, useEffect, useRef } from 'react';
import type { ProjectListChangeEvent } from '@hammoc/shared';
import {
  getSocket,
  joinProjectRoom,
  leaveProjectRoom,
} from '../services/socket';
import { useScriptRunnerStore } from '../stores/scriptRunnerStore';

const REFETCH_DEBOUNCE_MS = 250;
/** Retry cadence of a detail whose last refetch failed. */
export const RUNNER_DETAIL_POLL_MS = 3_000;

export function useScriptRunnerHub(projectSlug: string | undefined, instanceId?: string) {
  const fetchList = useScriptRunnerStore((s) => s.fetchList);
  const fetchLastLogs = useScriptRunnerStore((s) => s.fetchLastLogs);
  const fetchDetail = useScriptRunnerStore((s) => s.fetchDetail);
  const clearDetail = useScriptRunnerStore((s) => s.clearDetail);
  const fetchScripts = useScriptRunnerStore((s) => s.fetchScripts);
  // A detail to heal: a kept detail whose refetch failed, or a first read
  // that failed for any reason but "gone" (RU-15.2 v2 #12 — a stopped run
  // sends no event that would ever retry it).
  const detailFailing = useScriptRunnerStore((s) =>
    s.detailId === instanceId &&
    (s.detailRefreshError !== null || (s.detailError !== null && s.detailError.status !== 404))
  );
  // RU-15.2 v2 #10: a failed list read — first or kept — retries the same way,
  // except "gone" (v2 #31 — a 404 is a project the server cannot resolve; it
  // would 404 forever). The project's re-registration re-reads it instead.
  const listFailing = useScriptRunnerStore(
    (s) => s.projectSlug === projectSlug && s.listError !== null && s.listError.status !== 404
  );
  const instanceRef = useRef(instanceId);
  instanceRef.current = instanceId;

  const refresh = useCallback(() => {
    if (!projectSlug) return;
    // A caller still holding this callback after the store moved to another
    // project (a late save / delete response, RU-15.2 v2 #2) must not pull
    // the store back to this one — only the mount effect switches projects.
    if (useScriptRunnerStore.getState().projectSlug !== projectSlug) return;
    void fetchList(projectSlug);
    if (instanceRef.current) void fetchDetail(projectSlug, instanceRef.current);
  }, [projectSlug, fetchList, fetchDetail]);

  // Room + event subscription for the project.
  useEffect(() => {
    if (!projectSlug) return;
    const socket = getSocket();
    joinProjectRoom(projectSlug);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onChange = (data: { projectSlug: string }) => {
      if (data.projectSlug !== projectSlug) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        refresh();
      }, REFETCH_DEBOUNCE_MS);
    };
    // The server already throttles per instance — no debounce on top.
    const onProgress = (data: { projectSlug: string; instanceId: string }) => {
      if (data.projectSlug !== projectSlug) return;
      if (instanceRef.current) {
        const detail = useScriptRunnerStore.getState().detail;
        if (
          data.instanceId === instanceRef.current ||
          (detail?.instance.instanceId === instanceRef.current &&
            [...detail.children, ...(detail.descendants ?? [])].some(
              (child) => child.instanceId === data.instanceId
            ))
        ) {
          void fetchDetail(projectSlug, instanceRef.current);
        }
      } else {
        void fetchLastLogs(projectSlug);
      }
    };
    // Session activity can change without a script call completing (for
    // example an approval wait). Refresh the current workspace from facts.
    const onSessionChange = (data: {
      projectSlug?: string | null;
      sessionId: string;
      owner?: { instanceId: string } | null;
    }) => {
      const currentId = instanceRef.current;
      if (!currentId || (data.projectSlug && data.projectSlug !== projectSlug)) return;
      const detail = useScriptRunnerStore.getState().detail;
      if (detail?.instance.instanceId !== currentId) return;
      const rootId = detail.instance.rootInstanceId ?? currentId;
      const relevant =
        detail.ownedSessionIds.includes(data.sessionId) ||
        detail.sessions?.some((session) => session.sessionId === data.sessionId) ||
        data.owner?.instanceId === rootId;
      if (relevant) onChange({ projectSlug });
    };
    // The socket re-joins its held project rooms itself on every connect, before this runs.
    const onReconnect = () => {
      refresh();
    };
    // A 404 list / detail is not retried (v2 #31) — the project registered
    // again is the event that can make them answer, so read them again then.
    // The script library read the same 404 on the hub, so it is re-read too
    // when it was ever asked for. Case-folded: Windows can spell one
    // project's slug with either drive-letter case.
    const onProjectListChange = (data: ProjectListChangeEvent) => {
      if (data.change !== 'created' || data.projectSlug.toLowerCase() !== projectSlug.toLowerCase()) return;
      refresh();
      const state = useScriptRunnerStore.getState();
      if (state.projectSlug === projectSlug && (state.scripts !== null || state.scriptsError !== null)) {
        void fetchScripts(projectSlug);
      }
    };
    socket.on('runner:instances-change', onChange);
    socket.on('project:list-change', onProjectListChange);
    socket.on('runner:instance-progress', onProgress);
    socket.on('session:stream-change', onSessionChange);
    socket.on('session:waiting-change', onSessionChange);
    socket.on('session:question-change', onSessionChange);
    socket.on('session:ownership-change', onSessionChange);
    socket.on('connect', onReconnect);
    return () => {
      if (timer) clearTimeout(timer);
      socket.off('runner:instances-change', onChange);
      socket.off('project:list-change', onProjectListChange);
      socket.off('runner:instance-progress', onProgress);
      socket.off('session:stream-change', onSessionChange);
      socket.off('session:waiting-change', onSessionChange);
      socket.off('session:question-change', onSessionChange);
      socket.off('session:ownership-change', onSessionChange);
      socket.off('connect', onReconnect);
      leaveProjectRoom(projectSlug);
    };
  }, [projectSlug, refresh, fetchDetail, fetchLastLogs, fetchScripts]);

  // Initial load, and the detail whenever the open instance changes.
  useEffect(() => {
    if (!projectSlug) return;
    void fetchList(projectSlug);
  }, [projectSlug, fetchList]);

  useEffect(() => {
    if (!projectSlug || !instanceId) return;
    void fetchDetail(projectSlug, instanceId);
    return () => clearDetail();
  }, [projectSlug, instanceId, fetchDetail, clearDetail]);

  // Stale-detail healing (RU-15 3rd pass ②): while a kept detail is flagged
  // stale — or the first read failed (v2 #12) — keep retrying whatever the
  // state, so the "retrying automatically" notice is true even when no
  // further event would come.
  useEffect(() => {
    if (!projectSlug || !instanceId || !detailFailing) return;
    const interval = setInterval(
      () => void fetchDetail(projectSlug, instanceId),
      RUNNER_DETAIL_POLL_MS
    );
    return () => clearInterval(interval);
  }, [projectSlug, instanceId, detailFailing, fetchDetail]);

  useEffect(() => {
    if (!projectSlug || !listFailing) return;
    const interval = setInterval(() => void fetchList(projectSlug), RUNNER_DETAIL_POLL_MS);
    return () => clearInterval(interval);
  }, [projectSlug, listFailing, fetchList]);

  return { refresh };
}
