/**
 * Story 49.5 (AC2/AC4): the mass-loss verdict — BOTH directions locked by fixtures.
 *
 * The incident shape (2026-09-11: thousands gone in one interval, no age bias, Claude
 * evidence-free paths mixed with Codex dated paths) must ALERT, and the routine-cleanup
 * shape (few files, all Codex-dated past the cleanup age) must stay QUIET. False-positive
 * suppression matters as much as detection — both directions are asserted, not one.
 */

import { describe, it, expect } from 'vitest';
import type { BackupDiffEntry } from '@hammoc/shared';
import {
  DEFAULT_LOSS_THRESHOLDS,
  collectRemovalDateEvidence,
  extractPathDateEvidence,
  judgeMassLoss,
  resolveLossThresholds,
} from '../backupLossDetection.js';

/** A fixed judgment instant, so age arithmetic is deterministic. */
const NOW = Date.UTC(2026, 8, 14); // 2026-09-14
const DAY_MS = 24 * 60 * 60 * 1000;

const daysAgo = (days: number): number => NOW - days * DAY_MS;

describe('extractPathDateEvidence', () => {
  it('reads the date from a Codex rollout path (snapshot-internal form)', () => {
    const evidence = extractPathDateEvidence(
      '/C/Users/o/.codex/sessions/2026/09/11/rollout-2026-09-11T01-02-03-abc.jsonl',
    );
    expect(evidence).toBe(Date.UTC(2026, 8, 11));
  });

  it('returns undefined for a Claude session path — no date is encoded there', () => {
    expect(
      extractPathDateEvidence('/C/Users/o/.claude/projects/d--repo-x/0f9e8d7c.jsonl'),
    ).toBeUndefined();
  });

  it('returns undefined for a non-date sessions segment', () => {
    expect(extractPathDateEvidence('/C/Users/o/.codex/sessions/notes/readme.md')).toBeUndefined();
  });
});

describe('collectRemovalDateEvidence', () => {
  it('collects dated removed entries only — added/changed and undated paths stay out', () => {
    const sink: number[] = [];
    const entries: BackupDiffEntry[] = [
      { path: '/C/u/.codex/sessions/2026/08/01/r1.jsonl', kind: 'removed' },
      { path: '/C/u/.codex/sessions/2026/08/02/r2.jsonl', kind: 'added' },
      { path: '/C/u/.claude/projects/p/uuid.jsonl', kind: 'removed' },
    ];
    for (const entry of entries) collectRemovalDateEvidence(entry, sink);
    expect(sink).toEqual([Date.UTC(2026, 7, 1)]);
  });
});

describe('judgeMassLoss — the three axes (AC2/AC4)', () => {
  const thresholds = DEFAULT_LOSS_THRESHOLDS;

  it('ALERTS on the incident shape: mass removal, no age bias, mixed evidence', () => {
    // 9,914 files (the measured incident), recent Codex dates mixed with evidence-free
    // Claude paths — nothing suppresses.
    const verdict = judgeMassLoss({
      removed: 9914,
      removedDateEvidence: [daysAgo(1), daysAgo(3)],
      previousFileCount: 10_000,
      thresholds,
      now: NOW,
    });
    expect(verdict.verdict).toBe('alert');
    expect(verdict.removed).toBe(9914);
    expect(verdict.removedRatio).toBeCloseTo(0.9914);
    expect(verdict.ageBiased).toBe(false);
  });

  it('stays QUIET on the routine-cleanup shape: few files, ALL dated past the cleanup age', () => {
    const verdict = judgeMassLoss({
      removed: 120,
      removedDateEvidence: [daysAgo(45), daysAgo(60), daysAgo(90)],
      previousFileCount: 10_000,
      thresholds,
      now: NOW,
    });
    expect(verdict.verdict).toBe('quiet');
    expect(verdict.ageBiased).toBe(true);
  });

  it('suppresses a candidate whose removals are ALL cleanup-aged (age bias beats a+b)', () => {
    // Over both count and ratio thresholds, but every dated removal is old and the dated
    // removals are nearly all of them — the aggressive-cleanup shape, not the incident shape.
    const verdict = judgeMassLoss({
      removed: 800,
      removedDateEvidence: Array.from({ length: 790 }, (_, i) => daysAgo(40 + (i % 20))),
      previousFileCount: 5_000,
      thresholds,
      now: NOW,
    });
    expect(verdict.verdict).toBe('quiet');
    expect(verdict.ageBiased).toBe(true);
  });

  it('a few old dated removals do not silence an undated mass loss (RU-13.4 v2 #4)', () => {
    // 1,000 Claude transcripts (no date in the path) gone, plus a couple of old Codex
    // rollouts. The dated two vouch for themselves only; the undated thousand are neutral
    // and alone make a candidate.
    const verdict = judgeMassLoss({
      removed: 1_002,
      removedDateEvidence: [daysAgo(40), daysAgo(55)],
      previousFileCount: 2_000,
      thresholds,
      now: NOW,
    });
    expect(verdict.verdict).toBe('alert');
    expect(verdict.ageBiased).toBe(true);
  });

  it('extreme scale ignores the age-bias suppression (axis c)', () => {
    const verdict = judgeMassLoss({
      removed: 6_000,
      removedDateEvidence: [daysAgo(40), daysAgo(55)],
      previousFileCount: 10_000,
      thresholds,
      now: NOW,
    });
    expect(verdict.verdict).toBe('alert');
    expect(verdict.ageBiased).toBe(true); // biased, and overridden — both facts reported
  });

  it('requires BOTH absolute and ratio axes for a candidate', () => {
    // Over the count, under the ratio: a big repository losing 1% is routine churn.
    expect(
      judgeMassLoss({
        removed: 600,
        removedDateEvidence: [],
        previousFileCount: 100_000,
        thresholds,
        now: NOW,
      }).verdict,
    ).toBe('quiet');
    // Over the ratio, under the count: a tiny repository losing half of ten files.
    expect(
      judgeMassLoss({
        removed: 5,
        removedDateEvidence: [],
        previousFileCount: 10,
        thresholds,
        now: NOW,
      }).verdict,
    ).toBe('quiet');
  });

  it('treats an absent ratio denominator as neutral — the absolute axis decides alone', () => {
    const verdict = judgeMassLoss({
      removed: 600,
      removedDateEvidence: [],
      thresholds,
      now: NOW,
    });
    expect(verdict.verdict).toBe('alert');
    expect(verdict.removedRatio).toBeUndefined();
  });

  it('never suppresses on zero date evidence — no evidence is neutral, not "old"', () => {
    const verdict = judgeMassLoss({
      removed: 600,
      removedDateEvidence: [],
      previousFileCount: 1_000,
      thresholds,
      now: NOW,
    });
    expect(verdict.ageBiased).toBe(false);
    expect(verdict.verdict).toBe('alert');
  });

  it('does not suppress on PARTIAL old evidence — one recent dated removal breaks the bias', () => {
    const verdict = judgeMassLoss({
      removed: 800,
      removedDateEvidence: [daysAgo(45), daysAgo(2)],
      previousFileCount: 5_000,
      thresholds,
      now: NOW,
    });
    expect(verdict.ageBiased).toBe(false);
    expect(verdict.verdict).toBe('alert');
  });

  it('honours threshold overrides — the integration tests reproduce detection through these', () => {
    const small = resolveLossThresholds({ removedMin: 3, removedExtreme: 10 });
    const verdict = judgeMassLoss({
      removed: 4,
      removedDateEvidence: [],
      previousFileCount: 10,
      thresholds: small,
      now: NOW,
    });
    expect(verdict.verdict).toBe('alert');
  });
});

describe('resolveLossThresholds', () => {
  it('returns the documented defaults with no overrides', () => {
    expect(resolveLossThresholds()).toEqual({
      removedMin: 500,
      ratioMin: 0.1,
      removedExtreme: 5000,
      cleanupAgeDays: 30,
    });
  });

  it('folds partial overrides field by field', () => {
    expect(resolveLossThresholds({ ratioMin: 0.5 })).toEqual({
      removedMin: 500,
      ratioMin: 0.5,
      removedExtreme: 5000,
      cleanupAgeDays: 30,
    });
  });
});
