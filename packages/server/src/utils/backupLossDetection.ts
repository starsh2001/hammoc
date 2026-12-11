/**
 * Story 49.5 (AC2/AC4): the mass-loss verdict — a pure module, and the deliberate
 * counterpart of `backupDiff.ts`.
 *
 * 49.4 split aggregation from judgment on purpose ("NOTHING here judges" — backupDiff.ts
 * header); this file is the other side of that boundary, the same discipline 49.3 used to
 * separate the schedule ledger from notification policy. Everything here is a pure function
 * of its inputs: no restic, no filesystem, no clock reads — the caller passes `now`.
 *
 * ## The three axes, and their direction
 *
 * Claude Code routinely deletes old transcripts (`cleanupPeriodDays`), so the deletion
 * history is FULL of legitimate removals. The verdict therefore needs more than a count:
 *
 *  (a) absolute count AND ratio must both cross their thresholds to make a candidate;
 *  (b) a candidate is suppressed when the removals are age-biased (every dated removal is
 *      older than the cleanup age — the routine-cleanup signature);
 *  (c) at extreme scale the suppression in (b) is ignored — that scale IS an incident,
 *      whatever the ages say.
 *
 * Age evidence comes from PATHS ONLY: Codex rollout paths encode a date
 * (`sessions/YYYY/MM/DD/…` — codexHistoryParser header), Claude session paths do not
 * (`projects/<slug>/<uuid>.jsonl`). No evidence = neutral — it never counts toward
 * suppression, because a missed incident costs more than a false alarm (the epic's stated
 * asymmetry; residual false positives are absorbed by the AC5 acknowledgement, not claimed
 * closed by mechanism).
 */

import type { BackupDiffEntry, BackupLossThresholds } from '@hammoc/shared';

/**
 * Default thresholds (Story 49.5 Task 3.3) — code constants with rationale, overridable
 * per-field via `backup.json`'s `lossThresholds` (a file-only advanced setting, which is
 * also the integration tests' route to reproducing detection with small fixtures).
 *
 *  - `removedMin: 500` — the 2026-09-11 incident removed 9,914 files in one interval,
 *    while routine cleanup expires tens-to-low-hundreds a day; 500 sits an order of
 *    magnitude above the routine band and well under the incident scale.
 *  - `ratioMin: 0.1` — the incident shape is effectively 100% of the tree gone; routine
 *    cleanup is around 1%. 10% separates them with margin on both sides.
 *  - `removedExtreme: 5000` — at this scale the interval is an incident regardless of age
 *    bias; half the measured incident, far beyond any cleanup burst.
 *  - `cleanupAgeDays: 30` — aligned with Claude Code's `cleanupPeriodDays` default, the
 *    very mechanism whose deletions this axis exists to recognize.
 */
export const DEFAULT_LOSS_THRESHOLDS: BackupLossThresholds = {
  removedMin: 500,
  ratioMin: 0.1,
  removedExtreme: 5000,
  cleanupAgeDays: 30,
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Codex rollout path fragment: `…/sessions/<YYYY>/<MM>/<DD>/…` (snapshot-internal form,
 * `/C/Users/…` — measured in 49.2). The date is read from the path alone; nothing else in
 * the codebase encodes a session date in its path, so this is the whole evidence surface.
 */
const CODEX_SESSION_DATE = /\/sessions\/(\d{4})\/(\d{2})\/(\d{2})\//;

/**
 * Date evidence from a snapshot-internal path, epoch ms at UTC midnight — or undefined.
 *
 * Undefined is NEUTRAL, not "recent" and not "old": Claude session paths
 * (`projects/<slug>/<uuid>.jsonl`) carry no date, and treating their absence as either
 * age would let the evidence-free majority decide the bias verdict.
 */
export function extractPathDateEvidence(path: string): number | undefined {
  const match = CODEX_SESSION_DATE.exec(path);
  if (!match) return undefined;
  const [, year, month, day] = match;
  const time = Date.UTC(Number(year), Number(month) - 1, Number(day));
  return Number.isFinite(time) ? time : undefined;
}

/** What the detector needs from one interval's diff observation. */
export interface LossDetectionInput {
  /** Exhaustive removed-file count (the accumulator's, never the capped excerpt length). */
  removed: number;
  /** Date evidence (epoch ms) of removed entries whose PATH carried one. */
  removedDateEvidence: number[];
  /** Previous snapshot's `summary.total_files_processed` — the ratio denominator. */
  previousFileCount?: number;
  thresholds: BackupLossThresholds;
  /** The judgment instant, injected — this module never reads the clock. */
  now: number;
}

export interface LossVerdict {
  verdict: 'alert' | 'quiet';
  removed: number;
  removedRatio?: number;
  /** True when dated evidence existed and ALL of it was at/past the cleanup age. */
  ageBiased: boolean;
}

/**
 * Fold one removed entry into an evidence collector — the observer-side helper, so the
 * monitor's diff callback stays one line and the filtering rule (removed entries only,
 * dated paths only) lives next to the judgment it feeds.
 */
export function collectRemovalDateEvidence(entry: BackupDiffEntry, sink: number[]): void {
  if (entry.kind !== 'removed') return;
  const evidence = extractPathDateEvidence(entry.path);
  if (evidence !== undefined) sink.push(evidence);
}

/** The three-axis verdict. Pure — see the module header for the axes and their direction. */
export function judgeMassLoss(input: LossDetectionInput): LossVerdict {
  const { removed, removedDateEvidence, previousFileCount, thresholds, now } = input;

  const removedRatio =
    typeof previousFileCount === 'number' && previousFileCount > 0
      ? removed / previousFileCount
      : undefined;

  // (a) candidate: absolute AND ratio. An absent denominator makes the ratio axis neutral —
  // it neither promotes nor blocks (older repositories lack the summary field, and losing
  // detection there would silence exactly the machines with the longest history).
  const isCandidate = (count: number): boolean =>
    count >= thresholds.removedMin &&
    (typeof previousFileCount === 'number' && previousFileCount > 0
      ? count / previousFileCount >= thresholds.ratioMin
      : true);
  const candidate = isCandidate(removed);

  // (b) age bias: at least one dated removal, and ALL dated removals at/past the cleanup
  // age. Partial evidence never suppresses the whole (fail-open — a missed incident costs
  // more than a false alarm), and zero evidence cannot suppress at all.
  const cutoff = now - thresholds.cleanupAgeDays * DAY_MS;
  const ageBiased =
    removedDateEvidence.length > 0 && removedDateEvidence.every((time) => time <= cutoff);

  // The evidence vouches only for the removals that carried it. The undated rest is neutral,
  // so it is judged on its own: when it alone makes a candidate, a handful of old dated
  // removals beside it cannot silence it (RU-13.4 v2 #4 — 1,000 lost Claude transcripts
  // plus a few old Codex rollouts used to read as routine cleanup).
  const undatedCandidate = isCandidate(removed - removedDateEvidence.length);

  // (c) extreme scale overrides the age-bias suppression only — the candidate gate stands.
  const suppressed = ageBiased && !undatedCandidate && removed < thresholds.removedExtreme;

  return {
    verdict: candidate && !suppressed ? 'alert' : 'quiet',
    removed,
    ...(removedRatio !== undefined ? { removedRatio } : {}),
    ageBiased,
  };
}

/**
 * Fold `backup.json` overrides onto the defaults — the ONE place effective thresholds are
 * computed, shared by the settings summary (screen), the monitor (judgment) and the tests.
 */
export function resolveLossThresholds(
  overrides?: Partial<BackupLossThresholds>,
): BackupLossThresholds {
  return {
    removedMin: overrides?.removedMin ?? DEFAULT_LOSS_THRESHOLDS.removedMin,
    ratioMin: overrides?.ratioMin ?? DEFAULT_LOSS_THRESHOLDS.ratioMin,
    removedExtreme: overrides?.removedExtreme ?? DEFAULT_LOSS_THRESHOLDS.removedExtreme,
    cleanupAgeDays: overrides?.cleanupAgeDays ?? DEFAULT_LOSS_THRESHOLDS.cleanupAgeDays,
  };
}
