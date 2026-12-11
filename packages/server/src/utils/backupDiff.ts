/**
 * Story 49.4 (AC2): fold `restic diff --json` output lines into a {@link BackupSnapshotDiff}.
 *
 * ## Why a pure module, and why exactly one
 *
 * The epic's AC2 says "the aggregation logic lives in ONE place". Story 49.4's comparison
 * screen and Story 49.5's mass-deletion detection both consume snapshot diffs, and if each
 * counted lines its own way, "how many files were removed" could answer differently on the
 * screen and in the detector — the exact drift 49.3 avoided by sharing `computeNextDueAt`.
 * So: this module aggregates, and NOTHING here judges. Threshold verdicts (absolute counts,
 * ratios, age bias — 49.5's business) do not belong in this file; the detector takes the
 * aggregate as input, the same separation 49.3 drew between ledger and notification policy.
 *
 * ## Input shape (measured on 0.19.1, spike 49.4 §0.6)
 *
 * One JSON object per line: `change` lines (`{"message_type":"change","path":"/C/…",
 * "modifier":"M"}` — modifiers `+` added, `-` removed, `M` content changed, and per restic's
 * docs `U`/`T` for metadata/type changes, folded into `changed`) and a final `statistics`
 * line. Lines that fail to parse are dropped without comment — the same rule the 49.2
 * progress parser follows, because restic mixes plain text into its output even under
 * `--json` and a strict parser would fail a healthy diff.
 *
 * ## The staging artifacts are NOT filtered out
 *
 * `.hammoc-backup-staging/` paths stay in the aggregate on purpose. 49.2 pinned the two
 * artifacts (redacted copy, plan report) to fixed paths with deterministic serialization
 * precisely so that an unchanged plan produces byte-identical artifacts — which restic then
 * does not report at all. If a staging path DOES appear in a diff, something really changed
 * (a redaction decision, a classification), and hiding that would misreport the interval.
 */

import type { BackupDiffEntry, BackupSnapshotDiff } from '@hammoc/shared';

/**
 * Cap on the display excerpt carried in {@link BackupSnapshotDiff.entries}.
 *
 * Counts are exhaustive regardless; only the path list is capped. 200 because the screen
 * shows a scrollable excerpt, not a file browser — a 40,000-line mass-deletion diff must
 * not put 40,000 paths on the socket when the number plus a sample tells the story.
 */
export const DIFF_ENTRY_DISPLAY_LIMIT = 200;

/** A streaming accumulator: feed `diff --json` lines, read the aggregate at the end. */
export interface BackupDiffAccumulator {
  consumeLine(line: string): void;
  result(): BackupSnapshotDiff;
}

/**
 * Story 49.5 (Task 2.1): optional per-entry observer.
 *
 * The display excerpt is capped at {@link DIFF_ENTRY_DISPLAY_LIMIT}, but the mass-loss
 * detector's age evidence needs EVERY removed path — so the observer receives every entry,
 * uncapped, while parsing and classification stay in this one module (the epic's "the
 * aggregation logic lives in ONE place", extended rather than duplicated: the detector
 * never parses diff lines itself). Opt-in: existing callers pass nothing and see no change.
 */
export function createDiffAccumulator(
  fromId: string,
  toId: string,
  onEntry?: (entry: BackupDiffEntry) => void,
): BackupDiffAccumulator {
  let added = 0;
  let removed = 0;
  let changed = 0;
  const entries: BackupDiffEntry[] = [];
  let entriesTruncated = false;

  return {
    consumeLine(line: string): void {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return; // non-JSON chatter — dropped, never fatal
      }
      if (parsed.message_type !== 'change' || typeof parsed.path !== 'string') return;

      const modifier = typeof parsed.modifier === 'string' ? parsed.modifier : '';
      const kind: BackupDiffEntry['kind'] =
        modifier === '+' ? 'added' : modifier === '-' ? 'removed' : 'changed';
      if (kind === 'added') added += 1;
      else if (kind === 'removed') removed += 1;
      else changed += 1;

      onEntry?.({ path: parsed.path, kind });

      if (entries.length < DIFF_ENTRY_DISPLAY_LIMIT) {
        entries.push({ path: parsed.path, kind });
      } else {
        entriesTruncated = true;
      }
    },
    result(): BackupSnapshotDiff {
      return { fromId, toId, added, removed, changed, entries, entriesTruncated };
    },
  };
}
