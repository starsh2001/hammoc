/**
 * DiffViewer with scattered changes — RU-12.2 v2 verify16 #35. Uses the real diff engine
 * and the real CodeMirror views: a 400-line file with 44 lines changed 9 lines apart must
 * show 44 changes in both layouts, not one 380-line block (the library's default
 * `scanLimit` gives up on ranges over 16,000 characters and reports them whole).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { Chunk } from '@codemirror/merge';
import { Text } from '@codemirror/state';
import { DiffViewer, countChangedLines } from '../DiffViewer';
import { DIFF_VIEWER_DIFF_CONFIG, lineFirstDiff } from '../../utils/lineDiff';

vi.mock('../../hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light', resolvedTheme: 'light', toggleTheme: vi.fn(), setTheme: vi.fn() }),
}));

const line = (i: number) => `  const value_${i} = computeSomething(${i}, "abcdefghij", options.flag${i % 7});`;

/** 400 lines (~28k chars); every 9th line from line 10 gets a suffix — 44 changed lines. */
function scattered(): { before: string; after: string; changed: number } {
  const a: string[] = [];
  const b: string[] = [];
  let changed = 0;
  for (let i = 0; i < 400; i++) {
    a.push(line(i));
    const hit = i >= 10 && (i - 10) % 9 === 0;
    if (hit) changed++;
    b.push(hit ? `${line(i)} // changed` : line(i));
  }
  return { before: a.join('\n'), after: b.join('\n'), changed };
}

describe('Diff viewer diff config (RU-12.2 v2 verify16 #35)', () => {
  afterEach(() => cleanup());

  it('keeps scattered changes apart, matching git (+44 / -44)', () => {
    const { before, after, changed } = scattered();
    const a = Text.of(before.split('\n'));
    const b = Text.of(after.split('\n'));
    const chunks = Chunk.build(a, b, DIFF_VIEWER_DIFF_CONFIG);
    expect(chunks).toHaveLength(changed);
    expect(countChangedLines(chunks, a, b)).toEqual({ added: changed, removed: changed });
  });

  it('describes the same text: unchanged runs are equal and the changes rebuild the new side', () => {
    const cases: [string, string][] = [
      ['a\nb\nc\n', 'a\nB\nc\n'],
      ['x', 'x\ny\n'],
      ['', 'only\n'],
      ['é😀\nz\n', 'é😀!\nz\n'],
      ['1\n2\n3\n4\n5', '0\n1\n3\n4\n5\n6'],
    ];
    for (const [before, after] of cases) {
      let rebuilt = '';
      let pos = 0;
      for (const c of lineFirstDiff(before, after)) {
        rebuilt += before.slice(pos, c.fromA) + after.slice(c.fromB, c.toB);
        pos = c.toA;
      }
      expect(rebuilt + before.slice(pos)).toBe(after);
    }
  });

  it.each(['side-by-side', 'inline'] as const)('the %s layout lists every change', async (layout) => {
    const { before, after, changed } = scattered();
    render(
      <DiffViewer filePath="src/scattered.ts" original={before} modified={after} layout={layout} responsiveLayout={false} />,
    );
    await waitFor(() => expect(screen.getByTestId('position-indicator')).toHaveTextContent(`/${changed}`));
    expect(screen.getByTestId('change-summary')).toHaveTextContent(`+${changed} / -${changed}`);
  });
});
