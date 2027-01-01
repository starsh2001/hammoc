/**
 * useRepresentativeSummary — the representative row's live summary (Story 60.5).
 *
 * The first value comes from a request when the piece comes on screen (the row
 * renders after the project list loads, so it can miss the room's first
 * broadcast), and again on every reconnect; later values come from
 * `representative:summary` on the `dashboard` room the project list already
 * subscribes to. Every request and every broadcast takes a turn number, and a
 * response lands only if nothing newer arrived since it was asked — a late
 * response never overwrites a fresher broadcast. One summary for the whole app
 * (the Hami feed store — Story 66.1): the card, the news chips, the floating
 * button, the Hami tab, the Hami welcome and the alert watcher share its reads,
 * where each used to read on its own (60.4 SM 결정 6 kept it in component state
 * while it had one user).
 */

import { useEffect } from 'react';
import type { RepresentativeSummary } from '@hammoc/shared';
import { useProjectStore } from '../stores/projectStore';
import { holdHamiSummary, useHamiFeedStore } from '../stores/hamiFeedStore';

export function useRepresentativeSummary(): RepresentativeSummary | undefined {
  useEffect(() => holdHamiSummary(), []);
  return useHamiFeedStore((s) => s.summary);
}

/**
 * Hami at work (2026-12-24): the residence's share of the summary's running conversations.
 * The server splits them by project without knowing which is Hami's (Epic 66 decision 14);
 * the screen knows the residence from the project list. The keys are the server's slug
 * comparison keys — lower-cased on a Windows server — so both spellings are tried.
 */
export function isHamiWorking(summary: RepresentativeSummary | undefined, residenceSlug: string | undefined): boolean {
  const counts = summary?.conversationsByProject;
  if (!counts || !residenceSlug) return false;
  return (counts[residenceSlug] ?? counts[residenceSlug.toLowerCase()] ?? 0) > 0;
}

/** isHamiWorking with the residence read from the project list. */
export function useHamiWorking(summary: RepresentativeSummary | undefined): boolean {
  const residenceSlug = useProjectStore((s) => s.projects.find((p) => p.isRepresentativeResidence)?.projectSlug);
  return isHamiWorking(summary, residenceSlug);
}
