/**
 * Hami feed store (Story 66.1) — the representative summary and the Hami news list,
 * read once for the whole app and shared. The summary feeds every piece that shows
 * it (useRepresentativeSummary — the card, the news chips, the floating button, the
 * Hami tab, the Hami welcome), the news list feeds the notifications list
 * (useHamiNews), and both feed the alert watcher (useHamiAlerts). Each of them used
 * to read on its own mount and reconnect — the same thing two or three times a screen.
 *
 * A feed runs while something holds it (`hold…` returns the release). A hold reads —
 * a piece just came on screen — unless a read asked since the last change is still
 * out: pieces mounting together share one read. A reconnect reads once (a change made
 * while disconnected sends nothing). The summary also takes every
 * `representative:summary` broadcast; the news list reads again on each (its change
 * signal, Story 63.2) and on request (`refreshHamiNews` — a refused read). Every read
 * and every broadcast takes a turn, and a read lands only if nothing newer — a later
 * read or a broadcast — came since it was asked: a late answer never overwrites a
 * fresher broadcast. The last release stops the feed and forgets its value.
 *
 * Listeners hear each landing — the summary with its source (a read or a broadcast),
 * the list or its failure — for the alert watcher's baselines. Nothing here joins the
 * `dashboard` room the broadcasts come on: the screens that show the feed hold it.
 */

import { create } from 'zustand';
import type { RepresentativeNewsList, RepresentativeSummary } from '@hammoc/shared';
import { getSocket } from '../services/socket';
import { representativeApi } from '../services/api/representative';

interface HamiFeedState {
  /** The latest summary while the summary feed is held. */
  summary: RepresentativeSummary | undefined;
  /** The latest news list while the news feed is held. */
  news: RepresentativeNewsList | undefined;
  /** The latest news read failed (the last list, if any, stands). */
  newsFailed: boolean;
}

export const useHamiFeedStore = create<HamiFeedState>(() => ({
  summary: undefined,
  news: undefined,
  newsFailed: false,
}));

export type HamiSummarySource = 'read' | 'broadcast';
export type HamiNewsOutcome = { list: RepresentativeNewsList } | { failed: true };

interface Feed<L> {
  holders: number;
  /** Bumped by every read asked and every broadcast. */
  turn: number;
  /** The turn of the read still out, or -1. */
  outAt: number;
  listeners: Set<L>;
}

const newFeed = <L>(): Feed<L> => ({ holders: 0, turn: 0, outAt: -1, listeners: new Set() });

/** Ask once: a read asked at this turn and still out answers for this ask too. */
function ask<T, L>(feed: Feed<L>, force: boolean, request: () => Promise<T>, landed: (value: T) => void, failed?: () => void) {
  if (!force && feed.outAt === feed.turn) return;
  const mine = ++feed.turn;
  feed.outAt = mine;
  request().then(
    (value) => {
      if (feed.outAt === mine) feed.outAt = -1;
      if (feed.holders > 0 && mine === feed.turn) landed(value);
    },
    () => {
      if (feed.outAt === mine) feed.outAt = -1;
      if (feed.holders > 0 && mine === feed.turn) failed?.();
    },
  );
}

// ── The summary ─────────────────────────────────────────────────────────────

type SummaryListener = (summary: RepresentativeSummary, source: HamiSummarySource) => void;
const summaryFeed = newFeed<SummaryListener>();

function takeSummary(summary: RepresentativeSummary, source: HamiSummarySource) {
  useHamiFeedStore.setState({ summary });
  for (const listener of [...summaryFeed.listeners]) listener(summary, source);
}

// Display only — a failed read keeps the last value (or none).
const readSummary = (force: boolean) =>
  ask(summaryFeed, force, () => representativeApi.summary(), (summary) => takeSummary(summary, 'read'));

const onSummaryBroadcast = (summary: RepresentativeSummary) => {
  summaryFeed.turn++;
  takeSummary(summary, 'broadcast');
};
const onSummaryReconnect = () => readSummary(true);

/** Hold the summary feed while a piece shows it; the returned function lets go. */
export function holdHamiSummary(): () => void {
  if (summaryFeed.holders++ === 0) {
    const socket = getSocket();
    socket.on('representative:summary', onSummaryBroadcast);
    socket.on('connect', onSummaryReconnect);
  }
  readSummary(false);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--summaryFeed.holders > 0) return;
    const socket = getSocket();
    socket.off('representative:summary', onSummaryBroadcast);
    socket.off('connect', onSummaryReconnect);
    summaryFeed.turn++; // a read still out lands nowhere
    summaryFeed.outAt = -1;
    useHamiFeedStore.setState({ summary: undefined });
  };
}

/** Hear every summary that lands, with its source. */
export function listenHamiSummary(listener: SummaryListener): () => void {
  summaryFeed.listeners.add(listener);
  return () => {
    summaryFeed.listeners.delete(listener);
  };
}

// ── The news list ───────────────────────────────────────────────────────────

type NewsListener = (outcome: HamiNewsOutcome) => void;
const newsFeed = newFeed<NewsListener>();

function tellNews(outcome: HamiNewsOutcome) {
  for (const listener of [...newsFeed.listeners]) listener(outcome);
}

const readNews = (force: boolean) =>
  ask(
    newsFeed,
    force,
    () => representativeApi.news(),
    (list) => {
      useHamiFeedStore.setState({ news: list, newsFailed: false });
      tellNews({ list });
    },
    () => {
      useHamiFeedStore.setState({ newsFailed: true });
      tellNews({ failed: true });
    },
  );

// A summary broadcast is the list's change signal; a reconnect may have missed one.
const onNewsSignal = () => readNews(true);

/** Hold the news feed while a piece shows it; the returned function lets go. */
export function holdHamiNews(): () => void {
  if (newsFeed.holders++ === 0) {
    const socket = getSocket();
    socket.on('representative:summary', onNewsSignal);
    socket.on('connect', onNewsSignal);
  }
  readNews(false);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--newsFeed.holders > 0) return;
    const socket = getSocket();
    socket.off('representative:summary', onNewsSignal);
    socket.off('connect', onNewsSignal);
    newsFeed.turn++; // a read still out lands nowhere
    newsFeed.outAt = -1;
    useHamiFeedStore.setState({ news: undefined, newsFailed: false });
  };
}

/** Read the list again now (a refused read: what the screen showed is not the server's). */
export function refreshHamiNews(): void {
  if (newsFeed.holders > 0) readNews(true);
}

/** Hear every list read that lands — the list, or its failure. */
export function listenHamiNews(listener: NewsListener): () => void {
  newsFeed.listeners.add(listener);
  return () => {
    newsFeed.listeners.delete(listener);
  };
}
