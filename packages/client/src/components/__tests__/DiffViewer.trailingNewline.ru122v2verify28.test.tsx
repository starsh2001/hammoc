/**
 * RU-12.2 v2 verify28 regression test (verdict #45) — a document's empty last line (the
 * whole of an empty document, or the spot after a final newline) is never drawn as a
 * changed line. The merge library widens changes to whole lines on both sides, so when
 * only one side ended without a newline it pulled the other side's empty last line into
 * the chunk: a blank red deleted line above a new file's content, a blank green line
 * under a deleted file's. Real diff engine and real CodeMirror views.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { Chunk } from '@codemirror/merge';
import { Text } from '@codemirror/state';
import { DiffViewer, countChangedLines } from '../DiffViewer';
import { DIFF_VIEWER_DIFF_CONFIG, alignTrailingNewlines } from '../../utils/lineDiff';

vi.mock('../../hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light', resolvedTheme: 'light', toggleTheme: vi.fn(), setTheme: vi.fn() }),
}));

function shownChunks(before: string, after: string) {
  const shown = alignTrailingNewlines(before, after);
  const a = Text.of(shown.original.split('\n'));
  const b = Text.of(shown.modified.split('\n'));
  return { a, b, chunks: Chunk.build(a, b, shown.diffConfig) };
}

/** Whether a chunk's range on one side reaches into that document's empty last line. */
function coversEmptyLastLine(doc: Text, from: number, to: number): boolean {
  const last = doc.line(doc.lines);
  return last.length === 0 && to > from && to > last.from;
}

// Each pair drew an empty last line as a changed line before.
const WIDENED: [string, string][] = [
  ['', 'x\ny'],
  ['x\ny', ''],
  ['a\n', 'a\nb'],
  ['export const a = 1;\n', 'export const a = 1;\n\nexport const zz = 42;'],
  ['a\nc\n', 'a\nB\nc\nd'],
  ['x\ny\nz', 'x\n'],
  ['a\nb\n', 'a\nb\nb'],
  ['ab\n', 'ac\nd'],
];

/** The header summary of the texts as given (before the final newlines are lined up). */
function rawSummary(before: string, after: string) {
  const a = Text.of(before.split('\n'));
  const b = Text.of(after.split('\n'));
  return countChangedLines(Chunk.build(a, b, DIFF_VIEWER_DIFF_CONFIG), a, b);
}

// The final newline is itself part of the change — the texts are left as they are.
const NEWLINE_CHANGED: [string, string][] = [
  ['a\nb\n', 'a\nb'],
  ['x\n', 'y'],
  ['x', 'x\ny\n'],
  ['x', 'x\n'],
  ['a\nbc\n', 'a\nbcd'],
];

// RU-12.2 v2 #28 — `git diff --no-index --numstat` of the same pair.
const NUMSTAT: [string, string, number, number][] = [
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
];

describe('Diff viewer texts keep the empty last line out of chunks (RU-12.2 v2 #45)', () => {
  it.each(WIDENED)('%j -> %j: no chunk covers an empty last line, same summary', (before, after) => {
    const { a, b, chunks } = shownChunks(before, after);
    expect(chunks.length).toBeGreaterThan(0);
    for (const c of chunks) {
      expect(coversEmptyLastLine(a, c.fromA, c.toA)).toBe(false);
      expect(coversEmptyLastLine(b, c.fromB, c.toB)).toBe(false);
    }
    expect(countChangedLines(chunks, a, b)).toEqual(rawSummary(before, after));
  });

  it.each(NEWLINE_CHANGED)('%j -> %j: a changed final newline is left as it is', (before, after) => {
    const shown = alignTrailingNewlines(before, after);
    expect({ original: shown.original, modified: shown.modified }).toEqual({ original: before, modified: after });
  });

  it.each(NUMSTAT)('%j -> %j still counts +%i / -%i', (before, after, added, removed) => {
    const { a, b, chunks } = shownChunks(before, after);
    expect(countChangedLines(chunks, a, b)).toEqual({ added, removed });
  });
});

describe('Diff viewer draws no blank changed line (RU-12.2 v2 #45)', () => {
  afterEach(() => cleanup());

  async function renderDiff(original: string, modified: string, layout: 'inline' | 'side-by-side') {
    const { container } = render(
      <DiffViewer filePath="src/new.ts" original={original} modified={modified} layout={layout} responsiveLayout={false} />,
    );
    await waitFor(() => expect(screen.getByTestId('change-summary')).toBeInTheDocument());
    return container;
  }

  it('inline: a new file has no deleted line above its content', async () => {
    const container = await renderDiff('', 'x\ny', 'inline');
    expect(screen.getByTestId('change-summary')).toHaveTextContent('+2 / -0');
    expect(container.querySelectorAll('.cm-deletedChunk .cm-deletedLine')).toHaveLength(0);
    expect(container.querySelectorAll('.cm-changedLine')).toHaveLength(2);
  });

  it('inline: a deleted file has no added line under its removed content', async () => {
    const container = await renderDiff('x\ny', '', 'inline');
    expect(screen.getByTestId('change-summary')).toHaveTextContent('+0 / -2');
    expect(container.querySelectorAll('.cm-changedLine')).toHaveLength(0);
    expect(container.querySelectorAll('.cm-deletedChunk .cm-deletedLine')).toHaveLength(2);
  });

  it('inline: lines appended after a final newline are not preceded by a deleted line', async () => {
    const container = await renderDiff('export const a = 1;\n', 'export const a = 1;\n\nexport const zz = 42;', 'inline');
    expect(screen.getByTestId('change-summary')).toHaveTextContent('+2 / -0');
    expect(container.querySelectorAll('.cm-deletedChunk .cm-deletedLine')).toHaveLength(0);
  });

  it('side-by-side: the empty original side of a new file is not painted', async () => {
    const container = await renderDiff('', 'x\ny', 'side-by-side');
    const editors = container.querySelectorAll('.cm-mergeViewEditor');
    expect(editors).toHaveLength(2);
    expect(editors[0].querySelectorAll('.cm-changedLine')).toHaveLength(0);
    expect(editors[1].querySelectorAll('.cm-changedLine')).toHaveLength(2);
  });
});
