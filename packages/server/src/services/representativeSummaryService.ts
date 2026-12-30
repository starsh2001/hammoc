/**
 * Story 60.5: the representative row's one-line summary.
 *
 * Three counts and the latest item, counted with hammoc_overview's
 * classification (classifyOverview — one aggregation, not two) and no model
 * call:
 *   · decisions  — every card waiting for a person (listPendingInteractions),
 *                  also split by project (BS-47 — the Hami panel's project rows);
 *   · inProgress — run trees still executing + conversations with a turn in
 *                  progress that no run holds;
 *   · unread     — Story 63.2: every Hami news item a person has not read
 *                  (representativeNewsService — the list's own computation,
 *                  so the number and the list never disagree).
 *   · runs       — 2026-10-21: what Hami's runs page lists — trees executing
 *                  and the stops a person resumes (the hub's runs view, the
 *                  page's own classification).
 *
 * The summary makes no residence judgment (hard constraint 1); the news
 * service writes its read record only when the residence exists.
 */

import type { RepresentativeNewsItem, RepresentativeSummary } from '@hammoc/shared';
import type { ClassifiedOverview } from './hammocMcpOverviewTools.js';
import { foldConversationLabel } from '../handlers/websocket.js';
import { representativeNewsService, type RepresentativeNewsService } from './representativeNewsService.js';
import { scriptRunnerHub } from './scriptRunnerHubService.js';
import { projectSlugKey } from '../utils/claudeProjectSlug.js';

type Latest = NonNullable<RepresentativeSummary['latest']>;
type RunCounts = NonNullable<RepresentativeSummary['runs']>;

/** The counts and the latest item (pure — exported for tests). `unread` is the whole news, uncapped. */
export function buildRepresentativeSummary(
  classified: ClassifiedOverview,
  unread: readonly RepresentativeNewsItem[],
  runs?: RunCounts,
): RepresentativeSummary {
  // Every item of the three groups competes on the time of its latest event (SM 결정 2).
  const candidates: Latest[] = [
    ...classified.pendings.map((p) => ({
      kind: 'decision' as const,
      projectSlug: p.projectSlug,
      ...(p.firstPrompt ? { title: foldConversationLabel(p.firstPrompt) } : {}),
      at: p.requestedAt,
    })),
    ...classified.runs.map((d) => ({
      kind: 'inProgress' as const,
      projectSlug: d.projectSlug,
      title: d.displayName,
      at: Date.parse(d.createdAt),
    })),
    ...classified.conversations.map((s) => ({
      kind: 'inProgress' as const,
      projectSlug: s.projectSlug,
      ...(s.firstPrompt ? { title: foldConversationLabel(s.firstPrompt) } : {}),
      at: s.startedAt,
    })),
    ...unread.map((item) => ({
      kind: 'unread' as const,
      projectSlug: item.projectSlug,
      ...(item.title ? { title: item.title } : {}),
      at: item.at,
    })),
  ];
  let latest: Latest | undefined;
  for (const item of candidates) {
    if (!Number.isFinite(item.at)) continue;
    if (!latest || item.at > latest.at) latest = item;
  }

  const decisionsByProject: Record<string, number> = {};
  // RU-03.2.2 v2 #16: also by conversation — a screen showing a conversation does not
  // announce that conversation's own cards (always sent, `{}` when none wait).
  const decisionsBySession: NonNullable<RepresentativeSummary['decisionsBySession']> = {};
  for (const p of classified.pendings) {
    decisionsByProject[p.projectSlug] = (decisionsByProject[p.projectSlug] ?? 0) + 1;
    const entry = decisionsBySession[p.sessionId];
    if (entry) entry.count++;
    else decisionsBySession[p.sessionId] = { projectSlug: p.projectSlug, count: 1 };
  }

  // The running conversations by project — no residence judgment here; the screens pick
  // Hami's share (Epic 66 decision 14, Epic 63 hard constraint 5).
  const conversationsByProject: Record<string, number> = {};
  for (const s of classified.conversations) {
    const key = projectSlugKey(s.projectSlug);
    conversationsByProject[key] = (conversationsByProject[key] ?? 0) + 1;
  }

  return {
    decisions: classified.pendings.length,
    ...(classified.pendings.length > 0 ? { decisionsByProject } : {}),
    decisionsBySession,
    inProgress: classified.runs.length + classified.conversations.length,
    unread: unread.length,
    hamiReplies: unread.filter((item) => item.kind === 'hamiReply').length,
    conversationsByProject,
    ...(runs ? { runs } : {}),
    ...(latest ? { latest } : {}),
  };
}

/** The summary as it stands now — the news service's one computation (memory + small files)
 * and the runs view's numbers (memory). */
export async function getRepresentativeSummary(
  news: Pick<RepresentativeNewsService, 'snapshot'> = representativeNewsService,
  readRuns: () => RunCounts = () => scriptRunnerHub.countRuns(),
): Promise<RepresentativeSummary> {
  const { classified, items } = await news.snapshot();
  let runs: RunCounts | undefined;
  try {
    runs = readRuns();
  } catch {
    runs = undefined; // the other counts still go out (the classifyOverview rule)
  }
  return buildRepresentativeSummary(classified, items, runs);
}
