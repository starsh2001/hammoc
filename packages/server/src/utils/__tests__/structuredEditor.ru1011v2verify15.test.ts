/**
 * Story 65.7 — RU-10.1.1 v2 verify15 regression tests (#23 remaining branch).
 * Every case except the "kept as is" guards fails on the pre-fix code.
 *
 * The YAML indentation step was measured only from a map key to the map under
 * it, while the `indent` option also places a list under a key. A file whose
 * only nesting is lists (`tools:\n    - Read`) read as "no step" and got two
 * spaces — re-rendering the list turned its untouched items to two spaces too.
 */

import { describe, it, expect } from 'vitest';
import { applyYamlPatch } from '../structuredEditor.js';
import { applyYamlFrontmatterPatch } from '../../services/utils/applyYamlFrontmatterPatch.js';

const AGENT = 'name: rev\ndescription: d\ntools:\n    - Read\n    - Grep\n';

describe('RU-10.1.1 v2 verify15 #23 — a list-only YAML file keeps its step', () => {
  it('a list value changed: the old item lines stay, the new one takes four spaces', () => {
    expect(applyYamlPatch(AGENT, [{ path: ['tools'], value: ['Read', 'Grep', 'Write'] }])).toBe(
      'name: rev\ndescription: d\ntools:\n    - Read\n    - Grep\n    - Write\n',
    );
  });

  it('a new nested map takes the four-space step', () => {
    expect(applyYamlPatch(AGENT, [{ path: ['x', 'y'], value: 1 }])).toBe(`${AGENT}x:\n    y: 1\n`);
  });

  it('two lists: changing one does not mix two- and four-space lists', () => {
    const source = 'tools:\n    - Read\nother:\n    - a\n';
    expect(applyYamlPatch(source, [{ path: ['tools'], value: ['Read', 'Write'] }])).toBe(
      'tools:\n    - Read\n    - Write\nother:\n    - a\n',
    );
  });

  it('CRLF four-space list: line ends stay CRLF', () => {
    expect(applyYamlPatch('tools:\r\n    - Read\r\n', [{ path: ['tools'], value: ['Read', 'Write'] }])).toBe(
      'tools:\r\n    - Read\r\n    - Write\r\n',
    );
  });

  it('agent frontmatter: adding a tool keeps the four-space list and the body', () => {
    const source = `---\n${AGENT}---\nbody\n`;
    expect(applyYamlFrontmatterPatch(source, { tools: ['Read', 'Grep', 'Write'] })).toBe(
      '---\nname: rev\ndescription: d\ntools:\n    - Read\n    - Grep\n    - Write\n---\nbody\n',
    );
  });

  it('kept as is: a list flush with its key is not a step (two-space fallback)', () => {
    const flush = 'tools:\n- Read\n- Grep\n';
    expect(applyYamlPatch(flush, [{ path: ['x', 'y'], value: 1 }])).toBe(`${flush}x:\n  y: 1\n`);
  });

  it('kept as is: a two-space map step still wins over a wider list step', () => {
    const source = 'a:\n  b: 1\nl:\n    - x\n';
    expect(applyYamlPatch(source, [{ path: ['n', 'm'], value: 1 }])).toBe(`${source}n:\n  m: 1\n`);
  });
});
