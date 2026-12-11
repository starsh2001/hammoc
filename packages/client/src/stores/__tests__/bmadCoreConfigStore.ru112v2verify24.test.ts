/**
 * RU-11.2 v2 verify24 new-A regression test — `withFileLineBreaks` picks each line break on its
 * own, so in a file mixing lone CR and LF an edit could put a kept "\r" right before an empty line
 * whose break came out "\n": written one after the other they read back as a single "\r\n", and
 * the empty line was gone from disk. The text written must read back as the editor text.
 */
import { describe, it, expect } from 'vitest';
import { asEditorText, withFileLineBreaks } from '../bmadCoreConfigStore';

describe('withFileLineBreaks — RU-11.2 v2 verify24 new-A (an empty line after a kept CR)', () => {
  it('emptying a line between a CR and an LF keeps the empty line', () => {
    const written = withFileLineBreaks('a\n\nb\n', 'a\rX\nb\n');
    expect(asEditorText(written)).toBe('a\n\nb\n');
    expect(written).toBe('a\r\rb\n');
  });

  it('an empty line added after a CR keeps the empty line', () => {
    const written = withFileLineBreaks('a\n\nb\nc\n', 'a\rb\nc\n');
    expect(asEditorText(written)).toBe('a\n\nb\nc\n');
    expect(written).toBe('a\r\rb\nc\n');
  });

  it('every edit of a mixed file reads back as the edited text', () => {
    const originals = ['a\rX\nb\n', 'a\rb\nc\n', 'a\r\nb\rc\nd', 'x\ry\rz\nw\n', '\r\na\rb\n\n', 'p\nq\rr\r\ns'];
    const edits: Array<(lines: string[]) => string[]> = [
      (ls) => ls.map((l, i) => (i % 2 === 1 ? '' : l)),
      (ls) => ls.flatMap((l) => [l, '']),
      (ls) => ['', ...ls],
      (ls) => ls.map(() => ''),
      (ls) => ls.slice(1),
      (ls) => [...ls.slice(0, 1), '', '', ...ls.slice(1)],
    ];
    for (const original of originals) {
      const lines = asEditorText(original).split('\n');
      for (const edit of edits) {
        const text = edit(lines).join('\n');
        expect(asEditorText(withFileLineBreaks(text, original)), JSON.stringify({ original, text })).toBe(text);
      }
    }
  });
});
