/**
 * Story 49.4 (AC2): the diff aggregation pure module.
 *
 * Line fixtures follow the shapes measured on restic 0.19.1 (spike 49.4 §0.6): `change`
 * lines with `+`/`-`/`M` modifiers, a final `statistics` line, and — because restic mixes
 * plain text into --json output — non-JSON chatter that must be dropped, not fatal.
 */

import { describe, it, expect } from 'vitest';
import { createDiffAccumulator, DIFF_ENTRY_DISPLAY_LIMIT } from '../backupDiff.js';

const change = (path: string, modifier: string): string =>
  JSON.stringify({ message_type: 'change', path, modifier });

describe('backupDiff', () => {
  it('folds change lines into counts and a display excerpt', () => {
    const acc = createDiffAccumulator('from1', 'to1');
    acc.consumeLine(change('/C/Users/o/.hammoc/snippets/s1.md', 'M'));
    acc.consumeLine(change('/C/Users/o/.hammoc/snippets/s2.md', '+'));
    acc.consumeLine(change('/C/Users/o/proj a/새 한글.txt', '+'));
    acc.consumeLine(change('/C/Users/o/proj a/한글 파일.txt', '-'));
    acc.consumeLine(
      JSON.stringify({
        message_type: 'statistics',
        source_snapshot: 'from1',
        target_snapshot: 'to1',
        changed_files: 1,
      }),
    );

    expect(acc.result()).toEqual({
      fromId: 'from1',
      toId: 'to1',
      added: 2,
      removed: 1,
      changed: 1,
      entries: [
        { path: '/C/Users/o/.hammoc/snippets/s1.md', kind: 'changed' },
        { path: '/C/Users/o/.hammoc/snippets/s2.md', kind: 'added' },
        { path: '/C/Users/o/proj a/새 한글.txt', kind: 'added' },
        { path: '/C/Users/o/proj a/한글 파일.txt', kind: 'removed' },
      ],
      entriesTruncated: false,
    });
  });

  it('folds metadata/type modifiers (U/T) into `changed`', () => {
    const acc = createDiffAccumulator('a', 'b');
    acc.consumeLine(change('/C/x/meta.txt', 'U'));
    acc.consumeLine(change('/C/x/type.txt', 'T'));
    const result = acc.result();
    expect(result.changed).toBe(2);
    expect(result.added).toBe(0);
    expect(result.removed).toBe(0);
  });

  it('ignores unparseable lines and non-change messages without dying', () => {
    const acc = createDiffAccumulator('a', 'b');
    acc.consumeLine('plain text chatter restic sometimes emits');
    acc.consumeLine('{"message_type":"statistics","changed_files":0}');
    acc.consumeLine('{"broken json');
    acc.consumeLine(change('/C/x/f', '+'));
    expect(acc.result().added).toBe(1);
    expect(acc.result().entries).toHaveLength(1);
  });

  it('caps the entry list but keeps EXHAUSTIVE counts — the 49.5 mass-deletion shape', () => {
    // A wiped home produces one `-` line per transcript file. The detector's input must
    // count all of them even though the screen only shows an excerpt.
    const acc = createDiffAccumulator('a', 'b');
    const total = DIFF_ENTRY_DISPLAY_LIMIT + 500;
    for (let i = 0; i < total; i++) {
      acc.consumeLine(change(`/C/Users/o/.claude/projects/p/session-${i}.jsonl`, '-'));
    }
    const result = acc.result();
    expect(result.removed).toBe(total);
    expect(result.entries).toHaveLength(DIFF_ENTRY_DISPLAY_LIMIT);
    expect(result.entriesTruncated).toBe(true);
    // Aggregation only — no verdict fields exist here. The threshold judgment (absolute
    // count, ratio, age bias) is 49.5's, and belongs to the detector, not this module.
    expect(Object.keys(result).sort()).toEqual([
      'added',
      'changed',
      'entries',
      'entriesTruncated',
      'fromId',
      'removed',
      'toId',
    ]);
  });

  it('does NOT filter staging-artifact paths — if they diff, something really changed', () => {
    const acc = createDiffAccumulator('a', 'b');
    acc.consumeLine(change('/C/Users/o/.hammoc-backup-staging/backup-plan-report.json', 'M'));
    expect(acc.result().changed).toBe(1);
  });

  describe('entry observer (Story 49.5 Task 2.1)', () => {
    it('hands the observer EVERY entry, past the display cap, while the excerpt stays capped', () => {
      const seen: string[] = [];
      const acc = createDiffAccumulator('a', 'b', (entry) => seen.push(entry.path));
      const total = DIFF_ENTRY_DISPLAY_LIMIT + 500;
      for (let i = 0; i < total; i++) {
        acc.consumeLine(change(`/C/Users/o/.claude/projects/p/session-${i}.jsonl`, '-'));
      }
      // The observer is the detector's age-evidence channel — it must be exhaustive.
      expect(seen).toHaveLength(total);
      // Existing display/count behavior is untouched by the observer being present.
      const result = acc.result();
      expect(result.removed).toBe(total);
      expect(result.entries).toHaveLength(DIFF_ENTRY_DISPLAY_LIMIT);
      expect(result.entriesTruncated).toBe(true);
    });

    it('reports each entry with its classified kind, not raw modifiers', () => {
      const kinds: string[] = [];
      const acc = createDiffAccumulator('a', 'b', (entry) => kinds.push(entry.kind));
      acc.consumeLine(change('/C/x/a', '+'));
      acc.consumeLine(change('/C/x/b', '-'));
      acc.consumeLine(change('/C/x/c', 'U'));
      expect(kinds).toEqual(['added', 'removed', 'changed']);
    });
  });
});
