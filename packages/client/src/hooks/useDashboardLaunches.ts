/**
 * useDashboardLaunches — what the overview's launch buttons already have going:
 * the project's runner instances (loop buttons) and the conversations the
 * next-step buttons started, with their live state. The overview page reads it
 * once and hands it to its cards (utils/dashboardLaunches matches a button to
 * its work). The runner instances come in from the overview's one read
 * (useProjectRunnerRows), which its stop notice shares (Story 66.1).
 *
 * The conversation list refetches when a conversation of the project starts or
 * ends a turn or raises / settles a question, and on reconnect. Null until the
 * first read lands; a failed refetch keeps the last list, and a failed first
 * read is retried with backoff (a quiet project sends no change to read on, and
 * every launch button waits while the list is unknown).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import type { RunnerInstanceRow, SessionOriginEntry } from '@hammoc/shared';
import { sessionsApi } from '../services/api/sessions';
import { getSocket, joinProjectRoom, leaveProjectRoom } from '../services/socket';

const REFETCH_DEBOUNCE_MS = 250;
const FIRST_READ_RETRY_MS = 1000;
const FIRST_READ_RETRY_MAX_MS = 30_000;

export interface DashboardLaunches {
  /** The project's runner instances (null until read). */
  runs: RunnerInstanceRow[] | null;
  /** Conversations dashboard buttons started, newest first (null until read). */
  sessions: SessionOriginEntry[] | null;
  /** Stop tracking a conversation — its button starts new work again. */
  forgetSession: (sessionId: string) => Promise<void>;
}

function useSessionOrigins(projectSlug: string) {
  const [sessions, setSessions] = useState<SessionOriginEntry[] | null>(null);
  // Drops every read still in flight and reads again — set while mounted.
  const invalidateRef = useRef<() => void>(() => {});

  useEffect(() => {
    let alive = true;
    let sequence = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let retryDelay = FIRST_READ_RETRY_MS;
    let loaded = false;
    setSessions(null);
    const load = () => {
      if (retry) clearTimeout(retry);
      retry = null;
      const request = ++sequence;
      sessionsApi.listOrigins(projectSlug).then(
        (value) => {
          if (alive && request === sequence) {
            loaded = true;
            setSessions(value.sessions);
          }
        },
        () => {
          // Keep the last list — the next change or reconnect reads again. With
          // no list yet nothing may come to read again, so retry.
          if (!alive || loaded || request !== sequence) return;
          retry = setTimeout(load, retryDelay);
          retryDelay = Math.min(retryDelay * 2, FIRST_READ_RETRY_MAX_MS);
        }
      );
    };
    // Debounced: a button's start record lands just after its turn starts.
    const reload = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        load();
      }, REFETCH_DEBOUNCE_MS);
    };
    const socket = getSocket();
    joinProjectRoom(projectSlug);
    // A stream change with no project is broadcast to every screen — it may be ours.
    const onChange = (data: { projectSlug?: string | null }) => {
      if (data.projectSlug && data.projectSlug.toLowerCase() !== projectSlug.toLowerCase()) return;
      reload();
    };
    socket.on('session:stream-change', onChange);
    socket.on('session:question-change', onChange);
    socket.on('connect', load);
    // A read that left before a change this screen made (stop tracking) answers
    // with the list from before it — a new read supersedes it.
    invalidateRef.current = load;
    load();
    return () => {
      alive = false;
      invalidateRef.current = () => {};
      if (timer) clearTimeout(timer);
      if (retry) clearTimeout(retry);
      socket.off('session:stream-change', onChange);
      socket.off('session:question-change', onChange);
      socket.off('connect', load);
      leaveProjectRoom(projectSlug);
    };
  }, [projectSlug]);

  return [sessions, setSessions, invalidateRef] as const;
}

export function useDashboardLaunches(projectSlug: string, runs: RunnerInstanceRow[] | null): DashboardLaunches {
  const [sessions, setSessions, invalidateRef] = useSessionOrigins(projectSlug);
  const { t } = useTranslation('common');
  const forgetSession = useCallback(
    async (sessionId: string) => {
      try {
        await sessionsApi.forgetOrigin(projectSlug, sessionId);
        setSessions((prev) => prev && prev.filter((entry) => entry.sessionId !== sessionId));
        invalidateRef.current();
      } catch {
        toast.error(t('overview.launched.forgetFailed'));
      }
    },
    [projectSlug, setSessions, invalidateRef, t]
  );
  return { runs, sessions, forgetSession };
}
