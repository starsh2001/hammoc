/**
 * useAppResumeRecovery - Brings the connection back when the screen comes back (Story 66.1)
 *
 * A phone screen turned back on, a tab returned to, a BFCache restore or the network back
 * online. The connection may be alive, dead without knowing it (a short hide over a network
 * change), or already down. Rather than judging by how long the screen was hidden, ask:
 * 1. Down → reconnect at once (backoff reset). A hung attempt is abandoned once after 4 s
 *    (the socket service's watchdog); after that the library's retries carry on.
 * 2. Looks up → a short round trip to the server. Answered → nothing to do: no disconnect, no
 *    re-join, no re-read — the answer proves the link carried everything sent before it.
 *    No answer within 2 s → reconnect as in 1. The link dropping during the check (the send
 *    itself notices an expired ping deadline after a long sleep) → reconnect at once.
 * 3. An in-app login in flight (Claude OAuth / Codex device auth): its process is bound to
 *    this socket on the server, and the flow REQUIRES leaving the tab, so an unanswered check
 *    does not tear the connection down — a dead link is ended by the library's ping deadline
 *    and the login reports `connection-lost`. A dropped or already-down link reconnects.
 * After a reconnect the open conversation is re-joined by the chat screen, once per
 * connection. Triggers arriving while a check, a watched attempt or that re-join is in
 * progress merge into it. Each resume ends with one report (`connection:resume-report`) the
 * server writes to its log. Sign-in is re-checked after a hide of more than 5 minutes.
 */

import { useEffect } from 'react';
import type { ResumeOutcome, ResumeReport } from '@hammoc/shared';
import {
  getSocket,
  isSocketConnectionAllowed,
  reconnectWithWatchdog,
  verifyConnection,
  connectionAttemptCount,
  currentTransport,
  RESUME_WATCHDOG_MS,
} from '../services/socket';
import { isLoginInProgress } from '../services/loginState';
import { useAuthStore } from '../stores/authStore';
import { useMessageStore } from '../stores/messageStore';
import { debugLog } from '../utils/debugLogger';

/** Re-check auth if page was hidden for more than 5 minutes */
const AUTH_RECHECK_THRESHOLD_MS = 5 * 60 * 1000;

/**
 * After a reconnect, how long the resume waits for the open conversation's re-join answer
 * before it reports without it (the screen left the conversation, the answer never came).
 */
const RESYNC_WAIT_MS = 15_000;

type Trigger = ResumeReport['trigger'];

interface ResumeRun {
  trigger: Trigger;
  startedAt: number;
  hiddenMs: number | null;
  attemptsAtStart: number;
  phase: 'verifying' | 'reconnecting' | 'resyncing' | 'done';
  outcome: ResumeOutcome | null;
  verifyMs: number | null;
  connectMs: number | null;
  resyncMs: number | null;
  watchdog: boolean;
  /** End of the reconnect's watched window — a trigger inside it merges. */
  watchUntil: number;
  cleanups: Array<() => void>;
}

const elapsed = (run: ResumeRun) => Math.round(performance.now() - run.startedAt);

export function useAppResumeRecovery(): void {
  useEffect(() => {
    let hiddenAt: number | null = null;
    let current: ResumeRun | null = null;

    const detach = (run: ResumeRun) => {
      for (const cleanup of run.cleanups.splice(0)) cleanup();
    };

    const finish = (run: ResumeRun) => {
      if (run.phase === 'done') return;
      run.phase = 'done';
      detach(run);
      if (current === run) current = null;
      const report: ResumeReport = {
        outcome: run.outcome ?? 'already-down',
        trigger: run.trigger,
        hiddenMs: run.hiddenMs,
        verifyMs: run.verifyMs,
        connectMs: run.connectMs,
        resyncMs: run.resyncMs,
        attempts: Math.max(0, connectionAttemptCount() - run.attemptsAtStart),
        watchdog: run.watchdog,
        transport: currentTransport(),
      };
      debugLog.reconnect('resume: done', { ...report });
      // Sent on this connection, or — when the link is down (a held login) — buffered by
      // socket.io and sent first thing on the next one.
      getSocket().emit('connection:resume-report', report);
    };

    /** The open conversation's re-join answer, sent by the chat screen's connect handler. */
    const awaitResync = (run: ResumeRun) => {
      const { currentSessionId } = useMessageStore.getState();
      if (!currentSessionId) {
        finish(run);
        return;
      }
      run.phase = 'resyncing';
      const socket = getSocket();
      const onStatus = (data: { sessionId?: string }) => {
        if (data?.sessionId !== currentSessionId) return;
        run.resyncMs = elapsed(run);
        finish(run);
      };
      socket.on('stream:status', onStatus);
      const cap = setTimeout(() => finish(run), RESYNC_WAIT_MS);
      run.cleanups.push(() => {
        socket.off('stream:status', onStatus);
        clearTimeout(cap);
      });
    };

    const reconnect = (run: ResumeRun) => {
      run.phase = 'reconnecting';
      run.watchUntil = performance.now() + RESUME_WATCHDOG_MS;
      const socket = getSocket();
      const onConnect = () => {
        socket.off('connect', onConnect);
        run.connectMs = elapsed(run);
        awaitResync(run);
      };
      socket.on('connect', onConnect);
      run.cleanups.push(() => socket.off('connect', onConnect));
      reconnectWithWatchdog(() => {
        run.watchdog = true;
      });
    };

    const startResume = (trigger: Trigger, hiddenMs: number | null) => {
      if (hiddenMs !== null && hiddenMs > AUTH_RECHECK_THRESHOLD_MS) {
        useAuthStore.getState().recheckAuth();
      }
      // A signed-out screen never opens the connection (RU-03.1 v2 verify6 new-A).
      if (!isSocketConnectionAllowed()) return;

      const busy = current && (
        current.phase === 'verifying'
        || current.phase === 'resyncing'
        || (current.phase === 'reconnecting' && performance.now() < current.watchUntil)
      );
      if (busy) {
        debugLog.reconnect(`${trigger}: merged into the resume in progress`, { phase: current!.phase });
        return;
      }
      // The previous resume is still waiting out the library's retries — this one takes
      // over (a fresh attempt now); the previous one is reported as it stands.
      if (current) finish(current);

      const socket = getSocket();
      const run: ResumeRun = {
        trigger,
        startedAt: performance.now(),
        hiddenMs,
        attemptsAtStart: connectionAttemptCount(),
        phase: 'verifying',
        outcome: null,
        verifyMs: null,
        connectMs: null,
        resyncMs: null,
        watchdog: false,
        watchUntil: 0,
        cleanups: [],
      };
      current = run;

      if (!socket.connected) {
        debugLog.reconnect(`${trigger}: socket down → reconnect`, { hiddenMs });
        run.outcome = 'already-down';
        reconnect(run);
        return;
      }

      debugLog.reconnect(`${trigger}: verifying the connection`, { hiddenMs });
      void verifyConnection().then((result) => {
        if (current !== run || run.phase !== 'verifying') return;
        if (result.ok) {
          run.outcome = 'verified';
          run.verifyMs = result.rttMs;
          finish(run);
          return;
        }
        if (result.reason === 'timeout' && isLoginInProgress()) {
          debugLog.reconnect(`${trigger}: no answer during a login → connection kept`);
          run.outcome = 'login-held';
          finish(run);
          return;
        }
        debugLog.reconnect(`${trigger}: check ${result.reason} → reconnect`);
        run.outcome = result.reason === 'timeout' ? 'verify-timeout' : 'verify-dropped';
        reconnect(run);
      });
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        return;
      }
      const hiddenMs = hiddenAt === null ? null : Math.max(0, Date.now() - hiddenAt);
      hiddenAt = null;
      startResume('visibilitychange', hiddenMs);
    };

    // pageshow fires when page is restored from BFCache (back-forward cache).
    // Safari commonly uses BFCache, where visibilitychange may not fire.
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) startResume('pageshow', null);
    };

    // online fires when the browser detects network connectivity restored.
    // Covers Wi-Fi reconnect, mobile data switch, airplane mode off, etc.
    const handleOnline = () => {
      startResume('online', null);
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('online', handleOnline);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('online', handleOnline);
      if (current) {
        current.phase = 'done';
        detach(current);
        current = null;
      }
    };
  }, []);
}
