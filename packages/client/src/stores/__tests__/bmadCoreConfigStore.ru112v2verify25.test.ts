/**
 * RU-11.2 v2 verify25 new-A regression test — to keep a "\r" and an "\n" from reading back as one
 * "\r\n", `withFileLineBreaks` rewrote the later "\n" as "\r" even when that "\n" was a line break
 * the edit never touched and the "\r" before it was one picked freely inside the edit. The free
 * one must give way: a line break outside the edit stays the file's own.
 */
import { describe, it, expect } from 'vitest';
import { asEditorText, withFileLineBreaks } from '../bmadCoreConfigStore';

describe('withFileLineBreaks — RU-11.2 v2 verify25 new-A (an untouched LF after a picked CR)', () => {
  it('a line added before an untouched empty LF line keeps that LF', () => {
    const original = 'p\rq\rr\rs\n\nt\r';
    const text = 'p\nq\nr\ns\nNEW\n\nt\n';
    const written = withFileLineBreaks(text, original);
    expect(asEditorText(written)).toBe(text);
    expect(written).toBe('p\rq\rr\rs\nNEW\r\n\nt\r');
  });

  it('an untouched line break stays the file\'s own whenever the edit leaves a free one to change', () => {
    const originals = ['p\rq\rr\rs\n\nt\r', 'a\rb\rc\n\n\nd\r', 'x\ry\r\n\nz\r', 'a\rb\rc\rd\n\ne\n'];
    for (const original of originals) {
      const lines = asEditorText(original).split('\n');
      for (let at = 1; at < lines.length; at++) {
        const text = [...lines.slice(0, at), 'NEW', ...lines.slice(at)].join('\n');
        const written = withFileLineBreaks(text, original);
        const label = JSON.stringify({ original, text });
        expect(asEditorText(written), label).toBe(text);
        // Removing the inserted line (and the break written after it) must give back the file.
        const breaks = written.match(/\r\n|\r|\n/g) ?? [];
        const parts = written.split(/\r\n|\r|\n/);
        parts.splice(at, 1);
        breaks.splice(at, 1);
        const back = parts.map((part, i) => part + (breaks[i] ?? '')).join('');
        expect(back, label).toBe(original);
      }
    }
  });
});
