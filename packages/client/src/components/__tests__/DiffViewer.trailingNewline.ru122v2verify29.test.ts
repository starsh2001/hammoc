/**
 * RU-12.2 v2 verify29 regression test (신규-A) — lining up the final newlines must never
 * change which lines the Diff viewer marks as changed. The character refinement of a
 * changed line block can pair the original's final newline with a newline in the middle
 * of the modified text; the last change then looks like a pure addition after the final
 * newline, and adding the "missing" newline re-paired the lines — `…}\n` → `…\n\n}` showed
 * `+1 / -0` (git: `+2 / -1`) and the dropped final newline left no trace.
 */

import { describe, it, expect } from 'vitest';
import { Chunk, type DiffConfig } from '@codemirror/merge';
import { Text } from '@codemirror/state';
import { countChangedLines } from '../DiffViewer';
import { DIFF_VIEWER_DIFF_CONFIG, alignTrailingNewlines } from '../../utils/lineDiff';

function summary(before: string, after: string, config: DiffConfig = DIFF_VIEWER_DIFF_CONFIG) {
  const a = Text.of(before.split('\n'));
  const b = Text.of(after.split('\n'));
  return countChangedLines(Chunk.build(a, b, config), a, b);
}

/** The header summary of what the Diff viewer draws: the shown texts with their diff. */
function shownSummary(before: string, after: string) {
  const shown = alignTrailingNewlines(before, after);
  return summary(shown.original, shown.modified, shown.diffConfig);
}

// `git diff --no-index --numstat` of the same pair.
const NEWLINE_DROPPED: [string, string, number, number][] = [
  ['f() {\n  x();\n}\n', 'f() {\n  x();\n\n}', 2, 1],
  ['  x();\n}\n', '  x();\n\n  y();\n}', 3, 1],
  ['a\nb\n', 'a\n\nb', 2, 1],
  ['a\n', '\na', 2, 1],
];

describe('lining up final newlines keeps the changed lines (RU-12.2 v2 verify29 신규-A)', () => {
  it.each(NEWLINE_DROPPED)('%j -> %j still counts +%i / -%i', (before, after, added, removed) => {
    expect(shownSummary(before, after)).toEqual({ added, removed });
    // and the reverse direction (the final newline added back)
    expect(shownSummary(after, before)).toEqual({ added: removed, removed: added });
  });

  it('every short pair keeps its header summary', () => {
    // All strings of up to 5 characters over `a`, `b` and newline, against each other.
    const strings = [''];
    for (let len = 1, level = ['']; len <= 5; len++) {
      level = level.flatMap((s) => [`${s}a`, `${s}b`, `${s}\n`]);
      strings.push(...level);
    }
    const changed: string[] = [];
    for (const before of strings) {
      for (const after of strings) {
        if (before.endsWith('\n') === after.endsWith('\n') && before !== '' && after !== '') continue;
        const shown = alignTrailingNewlines(before, after);
        if (shown.original === before && shown.modified === after) continue;
        const raw = summary(before, after);
        const aligned = summary(shown.original, shown.modified, shown.diffConfig);
        if (raw.added !== aligned.added || raw.removed !== aligned.removed) {
          changed.push(`${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
        }
      }
    }
    expect(changed).toEqual([]);
  });
});
