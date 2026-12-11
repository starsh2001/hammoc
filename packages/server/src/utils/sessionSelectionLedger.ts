/**
 * Pending claude-selection ledger — a turn's EXPLICIT model / thinking-effort
 * pick waiting to be folded into sessions-index.json.
 *
 * Same design (and the same 2026-08-21 EPERM rationale) as the retired
 * sessionOriginLedger once used: a dedicated index write at pick time would
 * race the just-booting engine holding the index file open on Windows, so the
 * pick is parked here at `onSessionInit` (final session id known) and rides
 * the index update the turn end performs ANYWAY. `updateSessionIndex` rebuilds a claude
 * entry from the JSONL on every turn end, so it both PRESERVES a previously
 * recorded selection and folds a parked one in.
 *
 * CONTRACT — best-effort within ONE server process lifetime: a failed index
 * write leaves the park for the next turn end to carry; a server restart drops
 * parked entries (memory-only). Losing a park costs one re-entry re-seed at
 * worst — the next explicit pick re-records.
 *
 * CLEAR DISCIPLINE (writer side): writers peek, persist, then clear — and the
 * clear is identity-guarded (the exact object peeked), so a NEWER park landing
 * while the write was in flight survives to ride the next index write.
 */

import type { ThinkingEffort } from '@hammoc/shared';
import { projectSlugKey } from './claudeProjectSlug.js';

/**
 * A turn's explicit selection. At least one field is present when parked.
 * `null` = the person sent that axis at "Default": the record's pick for it is
 * CLEARED, so the conversation follows the default chain again — distinct from
 * an absent field (the turn said nothing about the axis: a turn the server
 * opened on its own, or an untouched axis — the record stays). RU-01.2.1 v2 #58.
 */
export interface SessionSelection {
  model?: string | null;
  effort?: ThinkingEffort | null;
}

/** Hygiene bound, not a policy cap (FIFO eviction below). */
export const MAX_PENDING_SELECTIONS = 1000;

// Insertion-ordered (Map guarantees it) so overflow eviction is FIFO.
const pending = new Map<string, SessionSelection>();

// Newline separator: cannot appear in a project slug or session id.
const key = (projectSlug: string, sessionId: string) => `${projectSlug}\n${sessionId}`;

/** Park a turn's explicit selection until an index write can carry it.
 *  Merges over an existing park (model-only pick must not drop a parked effort);
 *  a newer clear (`null`) replaces a parked pick and a newer pick replaces a parked clear. */
export function noteSessionSelection(projectSlug: string, sessionId: string, selection: SessionSelection): void {
  const k = key(projectSlug, sessionId);
  if (pending.size >= MAX_PENDING_SELECTIONS && !pending.has(k)) {
    const oldest = pending.keys().next();
    if (!oldest.done) pending.delete(oldest.value);
  }
  const existing = pending.get(k);
  pending.set(k, { ...existing, ...selection });
}

/** Read a parked selection WITHOUT consuming it (see clear discipline). */
export function peekSessionSelection(projectSlug: string, sessionId: string): SessionSelection | undefined {
  return pending.get(key(projectSlug, sessionId));
}

/**
 * Release a parked selection after an index write PERSISTED it. `persisted`
 * must be the exact object returned by {@link peekSessionSelection}: a newer
 * park that replaced it mid-write is a different object and stays parked.
 */
export function clearSessionSelection(projectSlug: string, sessionId: string, persisted: SessionSelection): void {
  const k = key(projectSlug, sessionId);
  if (pending.get(k) === persisted) {
    pending.delete(k);
    clears++;
  }
}

let clears = 0;

/**
 * Monotonic count of releases. A reader holding an index entry read after taking this
 * count may pair it with a later peek only while the count is unchanged — a release in
 * between means an index write landed that the entry may predate, and the pick it carried
 * is no longer parked (RU-03.2.1 v2 verify6 신규-진행중모델, join replay).
 */
export function sessionSelectionClearCount(): number {
  return clears;
}

/**
 * Story BS-35 (AC14) / RU-09.1.1 v2 #23: a relocated project's index lives under its new
 * slug, so its parked picks follow — otherwise the next index write (keyed by the new slug)
 * never finds them. Slugs compare case-folded on Windows (projectSlugKey).
 */
export function relocateSessionSelections(fromSlug: string, toSlug: string): void {
  const fromKey = projectSlugKey(fromSlug);
  for (const [k, selection] of [...pending]) {
    const cut = k.indexOf('\n');
    if (projectSlugKey(k.slice(0, cut)) !== fromKey) continue;
    pending.delete(k);
    pending.set(key(toSlug, k.slice(cut + 1)), selection);
  }
}

/** Test-only: wipe the ledger between cases. */
export function resetSessionSelectionLedger(): void {
  pending.clear();
}

/** Test-only: current parked count (hygiene-bound assertions). */
export function pendingSelectionCount(): number {
  return pending.size;
}
