/**
 * RU-12.2 v2 verify30 regression test (신규-A) — an edit that only adds (or only removes)
 * whole lines, with the newline-less side ending the file, never draws a document's empty
 * last line as a changed line. The final newlines used to be lined up only when the
 * lined-up texts marked the same lines as the texts as given — but the texts as given are
 * exactly the ones whose chunk pulls the empty last line in (and can swallow the line
 * before it), so an edit that inserts a line before a file's last `}` and appends a new
 * function without a final newline was left as given and drew a blank deleted line.
 * Real diff engine and real CodeMirror views.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { Chunk } from '@codemirror/merge';
import { Text } from '@codemirror/state';
import { DiffViewer } from '../DiffViewer';
import { alignTrailingNewlines } from '../../utils/lineDiff';

vi.mock('../../hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light', resolvedTheme: 'light', toggleTheme: vi.fn(), setTheme: vi.fn() }),
}));

/** Whether any chunk the Diff viewer draws for this pair reaches into an empty last line. */
function drawsEmptyLastLine(before: string, after: string): boolean {
  const shown = alignTrailingNewlines(before, after);
  const a = Text.of(shown.original.split('\n'));
  const b = Text.of(shown.modified.split('\n'));
  const covers = (doc: Text, from: number, to: number) => {
    const last = doc.line(doc.lines);
    return last.length === 0 && to > from && to > last.from;
  };
  return Chunk.build(a, b, shown.diffConfig).some((c) => covers(a, c.fromA, c.toA) || covers(b, c.fromB, c.toB));
}

/** git's lines: each keeps its newline, so a last line without one is a line of its own. */
function gitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function isSubsequence(short: string[], long: string[]): boolean {
  let i = 0;
  for (const line of long) if (i < short.length && short[i] === line) i++;
  return i === short.length;
}

/** Pairs git sees as adding lines only, or removing lines only, where one side ends without a newline. */
function pureEdits(texts: string[]): [string, string][] {
  const pairs: [string, string][] = [];
  for (const before of texts) {
    for (const after of texts) {
      if (before === after || (before.endsWith('\n') === after.endsWith('\n') && before !== '' && after !== '')) continue;
      const a = gitLines(before);
      const b = gitLines(after);
      if (isSubsequence(a, b) || isSubsequence(b, a)) pairs.push([before, after]);
    }
  }
  return pairs;
}

// Lines inserted before the file's last line and a block appended without a final newline.
const INSERT_AND_APPEND: [string, string][] = [
  ['function f() {\n  x();\n}\n', 'function f() {\n  x();\n  y();\n}\n\nfunction g() {\n  z();\n}'],
  ['class A {\n  a() {}\n}\n', 'class A {\n  a() {}\n  b() {}\n}\n\nclass B {\n  c() {}\n}'],
  ['  a();\n}\n', '  a();\n  b();\n}\n}'],
  ['{\n  "a": 1\n}\n', '{\n  "a": 1,\n  "b": 2\n}\n}'],
];

describe('pure additions and removals draw no empty last line (RU-12.2 v2 verify30 신규-A)', () => {
  it.each(INSERT_AND_APPEND)('%j -> %j', (before, after) => {
    expect(drawsEmptyLastLine(before, after)).toBe(false);
    // and the reverse direction (the appended block removed)
    expect(drawsEmptyLastLine(after, before)).toBe(false);
  });

  it('every short pure edit over a, b and newline', () => {
    const texts = [''];
    for (let len = 1, level = ['']; len <= 5; len++) {
      level = level.flatMap((s) => [`${s}a`, `${s}b`, `${s}\n`]);
      texts.push(...level);
    }
    const drawn = pureEdits(texts).filter(([before, after]) => drawsEmptyLastLine(before, after));
    expect(drawn.map((pair) => JSON.stringify(pair))).toEqual([]);
  });

  it('every pure edit of code files up to four lines', () => {
    const lines = ['}', '  y();', '', 'function g() {'];
    const texts = new Set(['']);
    for (let n = 1, level: string[][] = [[]]; n <= 4; n++) {
      level = level.flatMap((l) => lines.map((line) => [...l, line]));
      for (const l of level) {
        texts.add(`${l.join('\n')}\n`);
        texts.add(l.join('\n'));
      }
    }
    const drawn = pureEdits([...texts]).filter(([before, after]) => drawsEmptyLastLine(before, after));
    expect(drawn.map((pair) => JSON.stringify(pair))).toEqual([]);
  });
});

describe('inline Diff view of an insert-and-append edit (RU-12.2 v2 verify30 신규-A)', () => {
  afterEach(() => cleanup());

  it('draws no blank deleted line', async () => {
    const [before, after] = INSERT_AND_APPEND[0];
    const { container } = render(
      <DiffViewer filePath="src/f.ts" original={before} modified={after} layout="inline" responsiveLayout={false} />,
    );
    await waitFor(() => expect(screen.getByTestId('change-summary')).toBeInTheDocument());
    const deleted = [...container.querySelectorAll('.cm-deletedChunk .cm-deletedLine')];
    expect(deleted.length).toBeGreaterThan(0);
    expect(deleted.filter((line) => line.textContent === '')).toHaveLength(0);
  });
});
