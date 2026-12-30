/**
 * Hami bubbles (Story 63.5) — the pure rules behind the bubble next to Hami's button
 * and the small alert on screens without it: which news is new, which kind it is,
 * and which kinds the person switched off.
 *
 * Kinds: decisions waiting · a conversation that ended · an error or a stop · a run
 * that ended · Hami's reply. The switches are the `hamiBubbles` preference — absent,
 * or a kind left out, is on (types in shared, the reading here: SM 결정 8).
 */

import type { HamiBubbleKind, RepresentativeNewsItem, UserPreferences } from '@hammoc/shared';
import { isHeldRunNews, isUrgentNews, newsKey, newsTargetPath } from '../hooks/useHamiNews';

export const HAMI_BUBBLE_KINDS = [
  'decision', 'conversationEnded', 'errorStopped', 'runEnded', 'hamiReply',
] as const satisfies readonly HamiBubbleKind[];

/** One piece of news a bubble tells. */
export interface HamiAlert {
  kind: HamiBubbleKind;
  projectSlug: string;
  /** The item's title (news); absent for decisions, whose summary carries none. */
  title?: string;
  /** Runner news: the project's folder name as the server knows it — the name when the
   * project list does not have the project (RU-03.2.2 v2 #29). */
  projectName?: string;
  /** Decisions: how many more than before. */
  count?: number;
  /** errorStopped: a run someone meant to stop, not an error — same switch, its own head (RU-03.2.2 v2 #21). */
  held?: true;
  /** Where its tap goes (2026-12-23): the conversation, or a run's page. Absent = the tap
   * opens the notifications (decisions counted per project by an older server). */
  path?: string;
  /** News: the item as seen — its tap is its read. */
  news?: { id: string; at: number };
}

/** Every kind's switch — absent or left out = on. */
export function resolveHamiBubbles(prefs: Pick<UserPreferences, 'hamiBubbles'>): Record<HamiBubbleKind, boolean> {
  const stored = prefs.hamiBubbles ?? {};
  return Object.fromEntries(HAMI_BUBBLE_KINDS.map((kind) => [kind, stored[kind] !== false])) as Record<HamiBubbleKind, boolean>;
}

/** A news item's bubble kind — Hami's reply first, then errors and stops (the list's warning group's test). */
export function newsBubbleKind(item: RepresentativeNewsItem): HamiBubbleKind {
  if (item.kind === 'hamiReply') return 'hamiReply';
  if (isUrgentNews(item)) return 'errorStopped';
  if (item.kind === 'runEnded') return 'runEnded';
  return 'conversationEnded';
}

/**
 * The items a list brings that the screen has not seen (`id@at` — a newer turn end of
 * the same conversation is new news), and every key seen so far. `olderThan`: the
 * previous list's time when its cap left items out — an unseen item no newer than that
 * is an old one moving up into the list (another was read), not news.
 */
export function newNewsAlerts(
  seen: ReadonlySet<string>,
  items: RepresentativeNewsItem[],
  olderThan?: number,
): { alerts: HamiAlert[]; seen: Set<string> } {
  const next = new Set(seen);
  const alerts: HamiAlert[] = [];
  for (const item of items) {
    const key = newsKey(item);
    if (next.has(key)) continue;
    next.add(key);
    if (olderThan !== undefined && item.at <= olderThan) continue;
    const path = newsTargetPath(item);
    alerts.push({
      kind: newsBubbleKind(item),
      projectSlug: item.projectSlug,
      ...(item.title ? { title: item.title } : {}),
      ...(item.projectName ? { projectName: item.projectName } : {}),
      ...(isHeldRunNews(item) ? { held: true as const } : {}),
      ...(path ? { path } : {}),
      news: { id: item.id, at: item.at },
    });
  }
  return { alerts, seen: next };
}

/** A summary's waiting cards: by project, and by conversation where the server splits them. */
export interface DecisionCounts {
  byProject: Readonly<Record<string, number>>;
  bySession?: Readonly<Record<string, { projectSlug: string; count: number }>>;
}

/**
 * The conversations whose decisions grew, with how many more — each alert goes to its
 * conversation (2026-12-23). Measured per conversation when both summaries carry the
 * split, leaving out the conversation the screen is showing — its card is already in
 * front of the person (RU-03.2.2 v2 #16); a summary without the split (an older server)
 * compares the project counts, and those alerts have no conversation to go to. Keep
 * `after` as the next baseline unfiltered.
 */
export function decisionAlerts(
  before: DecisionCounts,
  after: DecisionCounts,
  viewing?: { projectSlug: string; sessionId: string },
): HamiAlert[] {
  if (before.bySession && after.bySession) {
    const alerts: HamiAlert[] = [];
    for (const [sessionId, { projectSlug, count }] of Object.entries(after.bySession)) {
      if (viewing && viewing.sessionId === sessionId && viewing.projectSlug === projectSlug) continue;
      const more = count - (before.bySession[sessionId]?.count ?? 0);
      if (more > 0) {
        alerts.push({ kind: 'decision', projectSlug, count: more, path: `/project/${projectSlug}/session/${encodeURIComponent(sessionId)}` });
      }
    }
    return alerts;
  }
  const alerts: HamiAlert[] = [];
  for (const [projectSlug, count] of Object.entries(after.byProject)) {
    const more = count - (before.byProject[projectSlug] ?? 0);
    if (more > 0) alerts.push({ kind: 'decision', projectSlug, count: more });
  }
  return alerts;
}

/** Drop the kinds switched off. */
export function filterAlerts(alerts: HamiAlert[], switches: Record<HamiBubbleKind, boolean>): HamiAlert[] {
  return alerts.filter((alert) => switches[alert.kind]);
}
