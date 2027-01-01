/**
 * useMethodologyStatus - unified methodology status fetching hook (Epic 43, Story 43.2)
 *
 * Mirrors useBmadStatus's proven shape (module-level cache so HMR remounts don't
 * flash a loading skeleton). This is the single client data source for the unified
 * methodology-status boundary. Intentionally not wired to any consumer yet — the
 * overview's enum routing consumes it in Story 43.3.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import type { MethodologyStatusEnvelope, Methodology } from '@hammoc/shared';
import i18n from '../i18n';
import { methodologyStatusApi } from '../services/api/methodologyStatus.js';
import { useProjectStore } from '../stores/projectStore.js';
import { ApiError } from '../services/api/client.js';
import {
  getSocket,
  joinProjectRoom,
  leaveProjectRoom,
} from '../services/socket';

export interface UseMethodologyStatusReturn {
  data: MethodologyStatusEnvelope | null;
  /** Convenience derived from the envelope: the resolved methodology (null until loaded). */
  methodology: Methodology | null;
  /** Convenience derived from the envelope: the status payload (null for none/unregistered). */
  status: unknown;
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  retry: () => void;
}

// Module-level cache survives HMR remounts (Vite preserves module state).
const cache = new Map<string, MethodologyStatusEnvelope>();
// The serialized form of each cached envelope, so a read that returns the same
// content keeps the same object and nothing below re-renders.
const cacheJson = new Map<string, string>();

/**
 * Why a read runs. A periodic poll is a background check whose answer is almost
 * always unchanged, so it stays silent (no refreshing state — the cards neither
 * show "refreshing" nor lock their buttons every few seconds). A read caused by
 * something that likely changed the data (mount, retry, reconnect, a runner
 * change, the tab coming back) shows it, because until it lands the data on
 * screen is known to be behind.
 */
type RefreshReason = 'silent' | 'visible';

export interface UseMethodologyStatusOptions {
  /** Revalidate while visible; omitted by methodologies without live disk polling. */
  pollIntervalMs?: number;
}

export function useMethodologyStatus(
  projectSlug: string | undefined,
  { pollIntervalMs }: UseMethodologyStatusOptions = {},
): UseMethodologyStatusReturn {
  const cached = projectSlug ? cache.get(projectSlug) ?? null : null;
  const [data, setData] = useState<MethodologyStatusEnvelope | null>(cached);
  const [isLoading, setIsLoading] = useState<boolean>(() => !!projectSlug && !cached);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refreshRef = useRef<() => void>(() => {});

  const retry = useCallback(() => {
    refreshRef.current();
  }, []);

  useEffect(() => {
    if (!projectSlug) return;
    const slug = projectSlug;

    let cancelled = false;
    let inFlight = false;
    let refreshPending = false;
    let pendingVisible = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let pushTimer: ReturnType<typeof setTimeout> | undefined;
    const polling = pollIntervalMs !== undefined && Number.isFinite(pollIntervalMs) && pollIntervalMs > 0;
    const visible = () => document.visibilityState !== 'hidden';
    const clearPoll = () => {
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      pollTimer = undefined;
    };
    const schedulePoll = () => {
      clearPoll();
      if (!cancelled && polling && visible()) {
        // Schedule after completion, so slow scans never overlap or accumulate.
        pollTimer = setTimeout(() => requestRefresh('silent'), pollIntervalMs);
      }
    };
    function requestRefresh(reason: RefreshReason = 'visible') {
      if (cancelled) return;
      if (inFlight) {
        // A reconnect, explicit retry, or runner transition during a scan needs
        // one later read; several signals collapse into that single read. A
        // visible signal shows the refreshing state now — the data on screen is
        // already known to be behind.
        refreshPending = true;
        if (reason === 'visible') {
          pendingVisible = true;
          if (cache.has(slug)) setIsRefreshing(true);
        }
        return;
      }
      clearPoll();
      inFlight = true;
      if (reason === 'visible') {
        const hasCachedData = cache.has(slug);
        setIsLoading(!hasCachedData);
        setIsRefreshing(hasCachedData);
      }

      methodologyStatusApi
        .getStatus(slug)
        .then((res) => {
          // The read resolved the methodology from the files as they are now (SR-C v2 #14).
          useProjectStore.getState().reconcileMethodology(slug, res.methodology);
          if (!cancelled) {
            const json = JSON.stringify(res);
            if (cacheJson.get(slug) !== json || !cache.has(slug)) {
              cache.set(slug, res);
              cacheJson.set(slug, json);
              setData(res);
            } else {
              // Same content: keep the object already on screen.
              setData(cache.get(slug) ?? res);
            }
            setError(null);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setError(err instanceof ApiError
              ? err.message
              : i18n.t('notification:methodologyStatus.loadError'));
          }
        })
        .finally(() => {
          inFlight = false;
          if (cancelled) return;
          setIsLoading(false);
          setIsRefreshing(false);
          if (refreshPending) {
            const reason: RefreshReason = pendingVisible ? 'visible' : 'silent';
            refreshPending = false;
            pendingVisible = false;
            requestRefresh(reason);
          } else {
            schedulePoll();
          }
        });
    }

    // Never display the previous project's artifacts under a new project slug.
    setData(cache.get(projectSlug) ?? null);
    setError(null);
    refreshRef.current = () => {
      setError(null);
      requestRefresh();
    };
    requestRefresh();

    // Existing push signals remain available even without polling. Polling is
    // opt-in for artifacts whose initial creation and app saves do not produce
    // the editor's external-file event (notably GroveSpec candidates.yaml).
    joinProjectRoom(projectSlug);
    const socket = getSocket();
    const scheduleRefetch = () => {
      if (pushTimer !== undefined) clearTimeout(pushTimer);
      pushTimer = setTimeout(requestRefresh, 500);
    };

    // The socket re-joins its held project rooms itself on every connect, before this runs.
    const onReconnect = () => {
      scheduleRefetch();
    };
    const onRunnerChange = (data: { projectSlug: string }) => {
      if (data.projectSlug === projectSlug) scheduleRefetch();
    };
    // A conversation's turn ending is when its work lands on disk (a story
    // moved, a document written) — on this screen or any other device. A turn
    // end with no project is broadcast to every screen; it may be ours.
    const onStreamChange = (data: { active: boolean; projectSlug?: string | null }) => {
      if (data.active) return;
      if (data.projectSlug && data.projectSlug.toLowerCase() !== projectSlug.toLowerCase()) return;
      scheduleRefetch();
    };
    // A methodology install / transition on another screen ends with this broadcast; a
    // read taken while it was copying showed a half-installed state (SR-C v2 #13).
    const onSettingsChange = (data: { projectSlug: string }) => {
      if (data.projectSlug === projectSlug) scheduleRefetch();
    };
    socket.on('connect', onReconnect);
    socket.on('runner:instances-change', onRunnerChange);
    socket.on('session:stream-change', onStreamChange);
    socket.on('project:settings-changed', onSettingsChange);

    const onVisibilityChange = () => {
      if (visible()) requestRefresh();
      else clearPoll();
    };
    if (polling) document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelled = true;
      refreshRef.current = () => {};
      clearPoll();
      if (pushTimer !== undefined) clearTimeout(pushTimer);
      if (polling) document.removeEventListener('visibilitychange', onVisibilityChange);
      socket.off('connect', onReconnect);
      socket.off('runner:instances-change', onRunnerChange);
      socket.off('session:stream-change', onStreamChange);
      socket.off('project:settings-changed', onSettingsChange);
      leaveProjectRoom(projectSlug);
    };
  }, [projectSlug, pollIntervalMs]);

  return {
    data,
    methodology: data?.methodology ?? null,
    status: data?.status ?? null,
    isLoading,
    isRefreshing,
    error,
    retry,
  };
}
