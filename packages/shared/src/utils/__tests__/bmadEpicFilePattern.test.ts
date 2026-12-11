/**
 * RU-11.2 v2 verify27 new-B (verdict #46): the one prd.epicFilePattern rule.
 * The bmad-auto runtime's port is held to this same table
 * (packages/server/src/services/__tests__/bmadAutoRuntime.test.ts).
 */
import { describe, it, expect } from 'vitest';
import { epicFilePatternToRegExp } from '../bmadEpicFilePattern.js';

/** The epic number a pattern reads from a file name, `undefined` when the file is not selected. */
function epicOf(pattern: string, file: string): number | undefined {
  const m = epicFilePatternToRegExp(pattern)?.exec(file);
  return m ? parseInt(m[1], 10) : undefined;
}

describe('epicFilePatternToRegExp', () => {
  it('reads the epic number at {n}, allowing a leading numeric prefix', () => {
    expect(epicOf('epic-{n}*.md', 'epic-1-a.md')).toBe(1);
    expect(epicOf('epic-{n}*.md', '6-epic-2-b.md')).toBe(2);
    expect(epicOf('epic-{n}*.md', 'epic-12.md')).toBe(12);
    expect(epicOf('epic-{n}*.md', 'index.md')).toBeUndefined();
    expect(epicOf('epic-{n}*.md', 'epic-x.md')).toBeUndefined();
  });

  it('reads ? as exactly one character (glob), not "optional previous character"', () => {
    expect(epicOf('epic-{n}?.md', 'epic-1a.md')).toBe(1);
    expect(epicOf('epic-{n}?.md', 'epic-1.md')).toBeUndefined();
    expect(epicOf('epic?{n}.md', 'epic-3.md')).toBe(3);
    expect(epicOf('epic?{n}.md', 'epic3.md')).toBeUndefined();
  });

  it('treats every other regex character as literal', () => {
    expect(epicOf('epic+{n}.md', 'epic+4.md')).toBe(4);
    expect(epicOf('epic+{n}.md', 'epicc4.md')).toBeUndefined();
    expect(epicOf('epic-{n}.md', 'epic-5xmd')).toBeUndefined();
    expect(epicOf('(epic)-{n}.md', '(epic)-6.md')).toBe(6);
    expect(epicOf('epic-[{n}].md', 'epic-[7].md')).toBe(7);
  });

  it('selects no epic file for a pattern without {n} (it cannot give an epic number)', () => {
    expect(epicFilePatternToRegExp('epic-*.md')).toBeNull();
    expect(epicFilePatternToRegExp('*.md')).toBeNull();
    expect(epicFilePatternToRegExp('epic-?-a.md')).toBeNull();
    expect(epicFilePatternToRegExp('')).toBeNull();
  });

  it('a pattern led by {n} reads a leading number as the epic number (kept meaning)', () => {
    // The optional "digits-" prefix and a leading {n} overlap: the prefix is
    // tried first, then dropped so {n} can take the first number.
    expect(epicOf('{n}*', '6-epic-2-b.md')).toBe(6);
    expect(epicOf('{n}-*.md', '3-intro.md')).toBe(3);
  });
});
