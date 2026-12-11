/**
 * RU-12.2 v2 verify31 regression test (신규-A) — CRLF files keep the lined-up final
 * newlines and their changes. The lined-up diff is handed to the layouts as a ready change
 * list for exactly the lined-up texts, but the layouts do not diff the texts as given:
 * a CodeMirror document splits them at line breaks and joins them with `\n`. With a CRLF
 * anywhere the texts never matched, so the lined-up texts were re-diffed — `…}\r\n` →
 * `…\r\n\r\n}` showed `+1 / -0` (git: `+2 / -1`) and the dropped final newline left no
 * trace, while the same edit in an LF file showed `+2 / -1`.
 *
 * The documents are built the way the two layouts build them (side-by-side: an
 * `EditorState` per side; inline: the original split at `\r?\n`, the modified text as an
 * `EditorState`), and the Diff viewer itself is rendered with a CRLF pair.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { Chunk } from '@codemirror/merge';
import { EditorState, Text } from '@codemirror/state';
import { DiffViewer, countChangedLines } from '../DiffViewer';
import { alignTrailingNewlines } from '../../utils/lineDiff';

vi.mock('../../hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light', resolvedTheme: 'light', toggleTheme: vi.fn(), setTheme: vi.fn() }),
}));

type Layout = 'side-by-side' | 'inline';
const LAYOUTS: Layout[] = ['side-by-side', 'inline'];

/** The chunks a layout builds for this pair, with the documents it builds them on. */
function layoutChunks(before: string, after: string, layout: Layout) {
  const shown = alignTrailingNewlines(before, after);
  const a =
    layout === 'side-by-side'
      ? EditorState.create({ doc: shown.original }).doc
      : Text.of(shown.original.split(/\r?\n/));
  const b = EditorState.create({ doc: shown.modified }).doc;
  return { a, b, chunks: Chunk.build(a, b, shown.diffConfig) };
}

function layoutSummary(before: string, after: string, layout: Layout) {
  const { a, b, chunks } = layoutChunks(before, after, layout);
  return countChangedLines(chunks, a, b);
}

function drawsEmptyLastLine(before: string, after: string, layout: Layout): boolean {
  const { a, b, chunks } = layoutChunks(before, after, layout);
  const covers = (doc: Text, from: number, to: number) => {
    const last = doc.line(doc.lines);
    return last.length === 0 && to > from && to > last.from;
  };
  return chunks.some((c) => covers(a, c.fromA, c.toA) || covers(b, c.fromB, c.toB));
}

const crlf = (text: string) => text.replace(/\n/g, '\r\n');

// `git diff --no-index --numstat` of the CRLF pair (the same numbers as the LF pair).
const NEWLINE_DROPPED: [string, string, number, number][] = [
  ['f() {\n  x();\n}\n', 'f() {\n  x();\n\n}', 2, 1],
  ['  x();\n}\n', '  x();\n\n  y();\n}', 3, 1],
  ['a\nb\n', 'a\n\nb', 2, 1],
  ['a\n', '\na', 2, 1],
];

// Lines inserted before the file's last line and a block appended without a final newline.
const INSERT_AND_APPEND: [string, string][] = [
  ['function f() {\n  x();\n}\n', 'function f() {\n  x();\n  y();\n}\n\nfunction g() {\n  z();\n}'],
  ['class A {\n  a() {}\n}\n', 'class A {\n  a() {}\n  b() {}\n}\n\nclass B {\n  c() {}\n}'],
  ['  a();\n}\n', '  a();\n  b();\n}\n}'],
  ['{\n  "a": 1\n}\n', '{\n  "a": 1,\n  "b": 2\n}\n}'],
];

describe('CRLF texts keep the lined-up changes (RU-12.2 v2 verify31 신규-A)', () => {
  describe.each(LAYOUTS)('%s layout', (layout) => {
    it.each(NEWLINE_DROPPED)('%j -> %j counts +%i / -%i in CRLF', (before, after, added, removed) => {
      expect(layoutSummary(crlf(before), crlf(after), layout)).toEqual({ added, removed });
      expect(layoutSummary(crlf(after), crlf(before), layout)).toEqual({ added: removed, removed: added });
      // and the LF file counts the same
      expect(layoutSummary(before, after, layout)).toEqual({ added, removed });
    });

    it.each(INSERT_AND_APPEND)('%j -> %j draws no empty last line in CRLF', (before, after) => {
      expect(drawsEmptyLastLine(crlf(before), crlf(after), layout)).toBe(false);
      expect(drawsEmptyLastLine(crlf(after), crlf(before), layout)).toBe(false);
    });

    it('every short pair counts the same in CRLF as in LF', () => {
      const strings = [''];
      for (let len = 1, level = ['']; len <= 4; len++) {
        level = level.flatMap((s) => [`${s}a`, `${s}b`, `${s}\n`]);
        strings.push(...level);
      }
      const differs: string[] = [];
      for (const before of strings) {
        for (const after of strings) {
          if (before.endsWith('\n') === after.endsWith('\n') && before !== '' && after !== '') continue;
          const lf = layoutSummary(before, after, layout);
          const cr = layoutSummary(crlf(before), crlf(after), layout);
          if (lf.added !== cr.added || lf.removed !== cr.removed) {
            differs.push(`${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
          }
        }
      }
      expect(differs).toEqual([]);
    });
  });
});

describe('Diff viewer of a CRLF file whose final newline was dropped (RU-12.2 v2 verify31 신규-A)', () => {
  afterEach(() => cleanup());

  it.each(LAYOUTS)('%s layout shows the git counts', async (layout) => {
    const [before, after] = NEWLINE_DROPPED[0];
    render(
      <DiffViewer filePath="src/f.ts" original={crlf(before)} modified={crlf(after)} layout={layout} responsiveLayout={false} />,
    );
    await waitFor(() => expect(screen.getByTestId('change-summary')).toBeInTheDocument());
    expect(screen.getByTestId('change-summary')).toHaveTextContent('+2 / -1');
  });
});
