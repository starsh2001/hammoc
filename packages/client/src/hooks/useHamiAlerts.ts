/**
 * useHamiAlerts (Story 63.5) — watches for new Hami news and tells it where the person
 * is: a bubble next to Hami's button, or — on a screen without the button — a small
 * alert with [Open]. One per app (App.tsx), on while signed in with the assistant on.
 *
 * New news: an unread item whose `id@at` this screen has not seen (a newer turn end of
 * the same conversation included), and a project whose decisions grew. The signals are
 * the existing ones (SM 결정 6): every `representative:summary` re-reads the news list —
 * not only when `unread` moved, since a new turn end of an already-unread conversation
 * keeps the count — and its decision counts are compared with the last one (per
 * conversation, leaving out the conversation on screen — RU-03.2.2 v2 #16).
 *
 * Baselines, no bubble: the first list and summary, and again after a reconnect. News
 * that arrives while the screen is not in front or a phone's keyboard is up joins the
 * baseline silently (the phone path covered the person's absence — 확정 결정 13). Hami's
 * own screens, the project list, login and onboarding show neither. Nothing here reads anything.
 *
 * The summary and the list come from the app's one Hami feed (Story 66.1) — the pieces on
 * screen share its reads. This watcher holds it and hears each landing: a summary read is
 * the baseline while one is due (the start, a reconnect) and otherwise no signal (a piece
 * coming on screen asked for it); a summary broadcast is the live signal; the list the feed
 * reads on it lands with that signal's baseline flag — the feed lands only its newest read.
 */

import { useEffect, useRef } from 'react';
import { matchPath, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import type { RepresentativeSummary } from '@hammoc/shared';
import { getSocket } from '../services/socket';
import { useDashboardStore } from '../stores/dashboardStore';
import {
  holdHamiNews,
  holdHamiSummary,
  listenHamiNews,
  listenHamiSummary,
  type HamiNewsOutcome,
  type HamiSummarySource,
} from '../stores/hamiFeedStore';
import { usePreferencesStore } from '../stores/preferencesStore';
import { useProjectStore } from '../stores/projectStore';
import { useFileStore } from '../stores/fileStore';
import { useHamiAlertStore, HAMI_BUBBLE_MS } from '../stores/hamiAlertStore';
import { decisionAlerts, filterAlerts, newNewsAlerts, resolveHamiBubbles, type DecisionCounts, type HamiAlert } from '../utils/hamiBubbles';
import { useSoftKeyboardUp } from '../components/representative/HamiFloatingButton';
import { useHamiAlertText, useOpenHamiAlert } from '../components/representative/HamiBubble';
import { CHAT_ROUTE, useIsHamiScreen } from './useIsHamiScreen';

const TOAST_ID = 'hami-alert';

export function useHamiAlerts(enabled: boolean): void {
  const { t } = useTranslation('common');
  const { pathname } = useLocation();
  const keyboardUp = useSoftKeyboardUp();
  const onHamiScreen = useIsHamiScreen(pathname);
  const alertText = useHamiAlertText();
  const group = useHamiAlertStore((s) => s.current);

  // What delivery needs at the moment news lands — read through refs from the socket handlers.
  const liveRef = useRef({ keyboardUp, pathname, onHamiScreen });
  liveRef.current = { keyboardUp, pathname, onHamiScreen };
  const countsRef = useRef({ decisions: 0, unread: 0 });

  useEffect(() => {
    if (!enabled) return;
    const socket = getSocket();
    const { subscribe, unsubscribe } = useDashboardStore.getState();
    let seen: Set<string> | null = null;
    let lastList: { asOf: number; omitted: number } | null = null;
    let decisions: DecisionCounts | null = null;
    // A summary read is the baseline while this is set. The feed drops a read when a live
    // summary came after it was asked — a late answer must not take the baseline back
    // (RU-03.2.2 v2 #9).
    let rebase = true;
    // Whether the next list to land is a baseline — set by its signal (the start, a
    // reconnect, a live summary); the feed lands only the newest read.
    let listBaseline = true;
    // Grown decisions not told yet: a list read a later signal overtook carries them on.
    let pendingDecisions: HamiAlert[] = [];

    // Names on the alert need the project list; a screen that has none loads it once.
    const projects = useProjectStore.getState();
    if (projects.projects.length === 0 && !projects.isLoading) void projects.fetchProjects();

    const deliver = (alerts: HamiAlert[]) => {
      const { keyboardUp: kb, pathname: path, onHamiScreen: hamiScreen } = liveRef.current;
      if (document.visibilityState !== 'visible' || kb) return;
      if (path === '/' || path.startsWith('/login') || path.startsWith('/onboarding') || hamiScreen) return;
      const shown = filterAlerts(alerts, resolveHamiBubbles(usePreferencesStore.getState().preferences));
      if (shown.length === 0) return;
      useHamiAlertStore.getState().push(shown, useHamiAlertStore.getState().buttons > 0 ? 'bubble' : 'toast');
    };

    const takeSummary = (summary: RepresentativeSummary, asBaseline: boolean) => {
      countsRef.current = { decisions: summary.decisions, unread: summary.unread };
      const next: DecisionCounts = { byProject: summary.decisionsByProject ?? {}, bySession: summary.decisionsBySession };
      // The conversation on screen shows its own cards — not news here (RU-03.2.2 v2 #16).
      // The baseline stays the whole count, so leaving it unanswered pops nothing later.
      const viewing = matchPath(CHAT_ROUTE, liveRef.current.pathname)?.params;
      const grown = decisions && !asBaseline
        ? decisionAlerts(decisions, next, viewing?.projectSlug && viewing.sessionId
          ? { projectSlug: viewing.projectSlug, sessionId: viewing.sessionId }
          : undefined)
        : [];
      decisions = next;
      return grown;
    };

    const takePendingDecisions = () => {
      const taken = pendingDecisions;
      pendingDecisions = [];
      return taken;
    };

    const onList = (outcome: HamiNewsOutcome) => {
      const grown = takePendingDecisions();
      if ('failed' in outcome) {
        // A missed list is taken up by the next signal; the decisions still tell.
        if (!listBaseline) deliver(grown);
        return;
      }
      const { list } = outcome;
      const baseline = listBaseline || seen === null;
      const olderThan = lastList && lastList.omitted > 0 ? lastList.asOf : undefined;
      const result = newNewsAlerts(seen ?? new Set(), list.items, olderThan);
      seen = result.seen;
      lastList = { asOf: list.asOf, omitted: list.omitted };
      if (!baseline) deliver([...grown, ...result.alerts]);
    };

    const onSummary = (summary: RepresentativeSummary, source: HamiSummarySource) => {
      if (source === 'read') {
        // The start's or a reconnect's read; a piece coming on screen asked for any other.
        if (!rebase) return;
        takeSummary(summary, true);
        rebase = false;
        return;
      }
      const asBaseline = rebase || decisions === null;
      rebase = false;
      pendingDecisions.push(...takeSummary(summary, asBaseline));
      // The feed reads the list again on this broadcast; its answer is told with this.
      listBaseline = asBaseline;
    };

    // First values, and again after every reconnect (the feed reads both): baselines.
    const rebaseline = () => {
      rebase = true;
      pendingDecisions = [];
      listBaseline = true;
    };

    subscribe();
    const stopSummary = listenHamiSummary(onSummary);
    const stopList = listenHamiNews(onList);
    socket.on('connect', rebaseline);
    const releaseSummary = holdHamiSummary();
    const releaseList = holdHamiNews();

    return () => {
      stopSummary();
      stopList();
      socket.off('connect', rebaseline);
      releaseSummary();
      releaseList();
      unsubscribe();
      useHamiAlertStore.getState().dismiss();
    };
  }, [enabled]);

  // The small alert: the same words as the bubble, with [Open] — the bubble's tap: the one
  // piece of news's conversation, or the notifications on this screen.
  // Drawn once per arrival (the group changes), not again when names or language change.
  const openAlert = useOpenHamiAlert();
  const wordsRef = useRef({ alertText, t, openAlert });
  wordsRef.current = { alertText, t, openAlert };
  useEffect(() => {
    if (!enabled || !group || group.target !== 'toast') return;
    const { alertText: describe, t: tr, openAlert } = wordsRef.current;
    const { alerts } = group;
    const text = describe(alerts);
    toast(text.head, {
      id: TOAST_ID,
      description: text.line,
      duration: HAMI_BUBBLE_MS,
      action: {
        label: tr('hami.bubble.open'),
        onClick: () => {
          const surface = matchPath(CHAT_ROUTE, liveRef.current.pathname) ? 'panel' : 'window';
          openAlert(alerts, surface, countsRef.current, { raised: useFileStore.getState().openFile !== null });
        },
      },
      onDismiss: () => useHamiAlertStore.getState().dismiss(),
    });
  }, [enabled, group]);
}
