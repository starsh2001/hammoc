/**
 * Story 65.7 — RU-10.1.1 v2 verify16 regression tests (new-alias).
 * Every case except the "kept as is" guards fails on the pre-fix code.
 *
 * Splicing only the changed pair (verify6 #17) dropped the document-wide alias
 * check: replacing an anchored collection lost its `&name` (the library's
 * `setIn` swaps in a new node), deleting it left `*name` behind — text that no
 * longer reads as YAML was written. A lone pair holding an alias also failed
 * to render (500) because its anchor lives outside that pair.
 */

import { describe, it, expect } from 'vitest';
import { parseDocument } from 'yaml';
import { applyYamlPatch } from '../structuredEditor.js';
import { applyYamlFrontmatterPatch } from '../../services/utils/applyYamlFrontmatterPatch.js';

const readBack = (text: string): unknown => {
  const doc = parseDocument(text);
  expect(doc.errors).toEqual([]);
  return doc.toJS();
};

const parseErrorOf = (fn: () => unknown): NodeJS.ErrnoException => {
  try {
    fn();
  } catch (err) {
    return err as NodeJS.ErrnoException;
  }
  throw new Error('expected a throw');
};

describe('RU-10.1.1 v2 verify16 new-alias — anchors and aliases survive an edit', () => {
  it('an anchored block list replaced whole keeps its anchor; the alias reads the new list', () => {
    const out = applyYamlPatch('tools: &t\n    - Read\nother: *t\n', [{ path: ['tools'], value: ['Read', 'Write'] }]);
    expect(out).toBe('tools: &t\n    - Read\n    - Write\nother: *t\n');
    expect(readBack(out)).toEqual({ tools: ['Read', 'Write'], other: ['Read', 'Write'] });
  });

  it('an anchored block map replaced whole keeps its anchor', () => {
    const out = applyYamlPatch('base: &b\n  a: 1\nprd: *b\n', [{ path: ['base'], value: { a: 2 } }]);
    expect(out).toBe('base: &b\n  a: 2\nprd: *b\n');
    expect(readBack(out)).toEqual({ base: { a: 2 }, prd: { a: 2 } });
  });

  it('an anchored flow list replaced whole keeps its anchor and flow style', () => {
    const out = applyYamlPatch('tools: &t [Read]\nother: *t\n', [{ path: ['tools'], value: ['Read', 'Write'] }]);
    expect(out).toBe('tools: &t [Read, Write]\nother: *t\n');
  });

  it('an anchored scalar replaced by a list keeps its anchor', () => {
    const out = applyYamlPatch('k: &a 1\nother: *a\n', [{ path: ['k'], value: [1] }]);
    expect(readBack(out)).toEqual({ k: [1], other: [1] });
  });

  it('an anchored empty value filled as a new map keeps its anchor', () => {
    const out = applyYamlPatch('k: &a\nother: *a\n', [{ path: ['k', 'x'], value: 1 }]);
    expect(readBack(out)).toEqual({ k: { x: 1 }, other: { x: 1 } });
  });

  it('a whole-document re-render (top-level list) keeps the anchor too', () => {
    const out = applyYamlPatch('- &a [x]\n- *a\n', [{ path: [0], value: ['y'] }]);
    expect(readBack(out)).toEqual([['y'], ['y']]);
  });

  it('agent frontmatter: replacing an anchored tool list keeps the alias readable', () => {
    const source = '---\nname: rev\ntools: &t\n  - Read\nextra: *t\n---\nbody\n';
    expect(applyYamlFrontmatterPatch(source, { tools: ['Read', 'Write'] })).toBe(
      '---\nname: rev\ntools: &t\n  - Read\n  - Write\nextra: *t\n---\nbody\n',
    );
  });

  it('deleting an anchored value an alias refers to is refused with HARNESS_PARSE_ERROR', () => {
    const err = parseErrorOf(() => applyYamlPatch('base: &b\n  a: 1\nprd: *b\n', [{ path: ['base'] }]));
    expect(err.code).toBe('HARNESS_PARSE_ERROR');
    expect(err.message).toContain('base');
    expect(err.message).toContain('&b');
  });

  it('replacing a value an anchor sits inside, while an alias refers to it, is refused', () => {
    const err = parseErrorOf(() =>
      applyYamlPatch('base:\n  a: &x 1\nother: *x\n', [{ path: ['base'], value: { a: 2 } }]),
    );
    expect(err.code).toBe('HARNESS_PARSE_ERROR');
    expect(err.message).toContain('&x');
  });

  it('a pair holding an alias renders on its own (flow map key set)', () => {
    expect(applyYamlPatch('a: &t 1\nb: {x: *t, y: 2}\n', [{ path: ['b', 'y'], value: 3 }])).toBe(
      'a: &t 1\nb: {x: *t, y: 3}\n',
    );
  });

  it('kept as is: deleting an anchored value no alias refers to', () => {
    expect(applyYamlPatch('base: &b\n  a: 1\nx: 1\n', [{ path: ['base'] }])).toBe('x: 1\n');
  });

  it('kept as is: an anchored scalar changes in place', () => {
    expect(applyYamlPatch('k: &a 1\nother: *a\n', [{ path: ['k'], value: 2 }])).toBe('k: &a 2\nother: *a\n');
  });

  it('kept as is: deleting the alias, or a key inside the anchored map', () => {
    expect(applyYamlPatch('base: &b\n  a: 1\nprd: *b\n', [{ path: ['prd'] }])).toBe('base: &b\n  a: 1\n');
    expect(applyYamlPatch('base: &b\n  a: 1\n  z: 2\nprd: *b\n', [{ path: ['base', 'a'] }])).toBe(
      'base: &b\n  z: 2\nprd: *b\n',
    );
  });
});
