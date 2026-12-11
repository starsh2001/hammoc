/**
 * DiffViewer change summary — RU-12.2 v2 #18. Counted with the real diff engine: an
 * added blank line counts as one added line, and a long deleted line as one removed
 * line (not "characters ÷ 40") — the same in both layouts, which share this count.
 */

import { describe, it, expect } from 'vitest';
import { Chunk } from '@codemirror/merge';
import { Text } from '@codemirror/state';
import { countChangedLines } from '../DiffViewer';

function summary(before: string, after: string) {
  const a = Text.of(before.split('\n'));
  const b = Text.of(after.split('\n'));
  return countChangedLines(Chunk.build(a, b), a, b);
}

describe('countChangedLines (RU-12.2 v2 #18)', () => {
  it('counts an added blank line', () => {
    expect(summary('a\nb', 'a\n\nb')).toEqual({ added: 1, removed: 0 });
  });

  it('counts a long deleted line as one line', () => {
    expect(summary(`${'x'.repeat(400)}\nb`, 'b')).toEqual({ added: 0, removed: 1 });
  });

  it('counts replaced and inserted lines', () => {
    expect(summary('a\nb\nc', 'a\nX\nY\nc')).toEqual({ added: 2, removed: 1 });
    expect(summary('a\nb\nc', 'a\nc')).toEqual({ added: 0, removed: 1 });
  });
});

// RU-12.2 v2 verify7 #28: the empty last line after a final newline is not a line —
// every expectation below is `git diff --no-index --numstat` of the same pair.
describe('countChangedLines matches git at the end of the file (RU-12.2 v2 #28)', () => {
  it.each([
    ['export const a = 1;\n', 'export const a = 1;\n\nexport const zz = 42;', 2, 0],
    ['export const a = 1;\n', 'export const a = 1;\n\nexport const zz = 42;\n', 2, 0],
    ['x\ny', 'x\ny\nz', 2, 1],
    ['x\ny\n', 'x\n', 0, 1],
    ['x\n', 'x\ny\n', 1, 0],
    ['x', 'x\ny\n', 2, 1],
    ['x\ny\n', 'x\ny', 1, 1],
    ['', 'x\n', 1, 0],
    ['x\n', '', 0, 1],
    ['x', 'x\n', 1, 1],
    ['a\nb\n', 'a\nB\n', 1, 1],
    ['a\n\n', 'a\n', 0, 1],
  ])('%j -> %j counts +%i / -%i', (before, after, added, removed) => {
    expect(summary(before, after)).toEqual({ added, removed });
  });
});
