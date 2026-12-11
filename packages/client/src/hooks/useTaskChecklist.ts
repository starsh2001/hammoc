/**
 * Shared task-checklist snapshots for tool cards.
 *
 * A task can be created in one turn and completed several turns later, so the
 * running list has to be replayed across the whole conversation — not per card
 * and not per turn.
 *
 * The two render paths need different slices of it, and the split is exact:
 * live segments always come AFTER all settled history, so they cannot affect a
 * history card's snapshot. History cards therefore replay history alone, while
 * live cards replay history plus the turn being streamed. Both agree on every
 * shared key because they share the same history prefix.
 *
 * Story 57.3: the list holds only the history window; the replay of everything
 * before it arrives as the prefix summary's end state and seeds this replay.
 */

import { useMemo } from 'react';
import { useMessageStore } from '../stores/messageStore';
import {
  buildTaskChecklistSnapshots,
  collectTaskToolCalls,
  type TaskChecklistRow,
} from '../utils/taskChecklist';
import type { StreamingSegment } from '../stores/chatStore';
import type { HistoryMessage, TaskChecklistRow as Row } from '@hammoc/shared';

type Snapshots = Map<string, TaskChecklistRow[]>;

const NO_SEGMENTS: readonly StreamingSegment[] = [];
const NO_ROWS: readonly Row[] = [];
const NO_MESSAGES: readonly HistoryMessage[] = [];

/**
 * One card = one hook call, so a transcript with N task cards would otherwise
 * replay the conversation N times per render. The inputs are arrays whose
 * identity only changes when their content does, so caching the last replay per
 * caller shape collapses all cards onto one computation.
 */
// The start state is part of the key: prepending an earlier page changes it (and
// the messages), and a stale start would replay the window from the wrong list.
let historyCache: { messages: unknown; initial: unknown; calls: ReturnType<typeof collectTaskToolCalls>; snapshots: Snapshots } | null = null;
let liveCache: { history: unknown; segments: unknown; snapshots: Snapshots } | null = null;

function replayHistory(messages: readonly HistoryMessage[], initial: readonly Row[]) {
  if (historyCache?.messages === messages && historyCache.initial === initial) return historyCache;
  const calls = collectTaskToolCalls(messages, NO_SEGMENTS);
  historyCache = { messages, initial, calls, snapshots: buildTaskChecklistSnapshots(calls, initial) };
  return historyCache;
}

function replay(
  messages: readonly HistoryMessage[],
  segments: readonly StreamingSegment[],
  initial: readonly Row[]
): Snapshots {
  const history = replayHistory(messages, initial);
  // Story 57.4: a streaming chunk changes the segment array every frame. Without a
  // task tool in the turn the live replay IS the history replay; with one, only the
  // turn's calls are collected — the history scan stays cached, so a chunk never
  // walks the whole conversation.
  const liveCalls = collectTaskToolCalls(NO_MESSAGES, segments);
  if (liveCalls.length === 0) return history.snapshots;
  if (liveCache?.history === history && liveCache.segments === segments) return liveCache.snapshots;
  const snapshots = buildTaskChecklistSnapshots([...history.calls, ...liveCalls], initial);
  liveCache = { history, segments, snapshots };
  return snapshots;
}

/**
 * Snapshot lookup for task-tool cards, keyed by card key.
 *
 * Pass the segments being rendered to cover live cards; omit them for history
 * cards, whose snapshots never depend on the streaming turn.
 */
export function useTaskChecklistSnapshots(
  streamingSegments: readonly StreamingSegment[] = NO_SEGMENTS
): Snapshots {
  const messages = useMessageStore((s) => s.messages);
  const initial = useMessageStore((s) => s.prefixSummary?.taskChecklist ?? NO_ROWS);
  return useMemo(() => replay(messages, streamingSegments, initial), [messages, streamingSegments, initial]);
}

/**
 * One card's snapshot (Story 57.4). Selecting the card's own entry — instead of the
 * whole map — keeps a message-array change (turn end, earlier page) from
 * re-rendering every history tool card: only task cards get a new snapshot.
 */
export function useTaskChecklistSnapshot(key: string): TaskChecklistRow[] | undefined {
  return useMessageStore((s) => replay(s.messages, NO_SEGMENTS, s.prefixSummary?.taskChecklist ?? NO_ROWS).get(key));
}

/** Test seam — drops the shared replay caches. */
export function __resetTaskChecklistCache(): void {
  historyCache = null;
  liveCache = null;
}
