/**
 * Story 63.1: tells the server what this screen shows and whether a person is
 * at it (`presence:report`). The server's "someone is viewing this
 * conversation" judgement — which decides unread marks and conversation
 * notifications — reads only these reports.
 *
 * - shown conversation: the chat screen's conversation (the Hami conversation
 *   screen is the same chat screen), null anywhere else
 * - foreground: the page is visible
 * - active: a person's input on this page within ACTIVE_WINDOW_MS
 *
 * A report goes out only when one of the three changes, and once on every
 * (re)connect.
 */
import { useEffect, useRef } from 'react';
import { matchPath, useLocation } from 'react-router-dom';
import type { PresenceReport } from '@hammoc/shared';
import { getSocket } from '../services/socket';

/** How long after the last input the person still counts as at the screen. */
export const ACTIVE_WINDOW_MS = 5 * 60 * 1000;

const CHAT_ROUTE = '/project/:projectSlug/session/:sessionId';

// Inputs only a person makes. `scroll` is left out — streaming's auto-scroll
// fires it with nobody there; wheel and touch cover a person's scrolling.
const INPUT_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'touchmove'] as const;

function shownConversation(pathname: string): Pick<PresenceReport, 'sessionId' | 'projectSlug'> {
  const match = matchPath(CHAT_ROUTE, pathname);
  return {
    sessionId: match?.params.sessionId ?? null,
    projectSlug: match?.params.projectSlug ?? null,
  };
}

export function useScreenPresence(enabled: boolean): void {
  const { pathname } = useLocation();
  const shown = shownConversation(pathname);
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const reportRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const socket = getSocket();
    let foreground = document.visibilityState === 'visible';
    // A page opening in the foreground is a person's doing, like bringing a tab
    // to the front (SM decision 2).
    let active = foreground;
    let lastInputAt = active ? Date.now() : 0;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let lastSent: string | null = null;
    let lastPointer: { x: number; y: number } | null = null;

    const report = () => {
      if (!socket.connected) return;
      const next: PresenceReport = { ...shownRef.current, foreground, active };
      const key = JSON.stringify(next);
      if (key === lastSent) return;
      lastSent = key;
      socket.emit('presence:report', next);
    };

    // One timer per idle span — re-armed for the remainder instead of on every
    // input, so a stream of pointer moves does not churn timers.
    const checkIdle = () => {
      idleTimer = null;
      const remaining = lastInputAt + ACTIVE_WINDOW_MS - Date.now();
      if (remaining > 0) {
        idleTimer = setTimeout(checkIdle, remaining);
        return;
      }
      active = false;
      report();
    };

    const markActive = () => {
      lastInputAt = Date.now();
      if (!idleTimer) idleTimer = setTimeout(checkIdle, ACTIVE_WINDOW_MS);
      if (!active) {
        active = true;
        report();
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      // Some browsers re-fire a move at the same spot when content slides under
      // the cursor — only a changed position is the person moving the mouse.
      const prev = lastPointer;
      lastPointer = { x: e.clientX, y: e.clientY };
      if (prev && (prev.x !== e.clientX || prev.y !== e.clientY)) markActive();
    };

    const onVisibility = () => {
      foreground = document.visibilityState === 'visible';
      if (foreground) markActive();
      report();
    };

    const onConnect = () => {
      lastSent = null;
      report();
    };

    if (active) idleTimer = setTimeout(checkIdle, ACTIVE_WINDOW_MS);
    const opts: AddEventListenerOptions = { capture: true, passive: true };
    for (const type of INPUT_EVENTS) window.addEventListener(type, markActive, opts);
    window.addEventListener('pointermove', onPointerMove, opts);
    document.addEventListener('visibilitychange', onVisibility);
    socket.on('connect', onConnect);
    reportRef.current = report;
    report();

    return () => {
      reportRef.current = null;
      if (idleTimer) clearTimeout(idleTimer);
      for (const type of INPUT_EVENTS) window.removeEventListener(type, markActive, opts);
      window.removeEventListener('pointermove', onPointerMove, opts);
      document.removeEventListener('visibilitychange', onVisibility);
      socket.off('connect', onConnect);
    };
  }, [enabled]);

  // The chat screen opened, switched or closed a conversation.
  useEffect(() => {
    reportRef.current?.();
  }, [shown.sessionId, shown.projectSlug]);
}
