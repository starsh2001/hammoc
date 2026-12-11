/**
 * RU-10.2.2 v2 verdict regression #16 — a BOM-led file and an empty `---\n---` block are
 * frontmatter too; patching one field must edit that block, not prepend a second one.
 */

import { describe, it, expect } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { applyYamlFrontmatterPatch, splitFrontmatterAndBody } from '../utils/applyYamlFrontmatterPatch.js';

function blockCount(text: string): number {
  return (text.replace(/^\uFEFF/, '').match(/^---[ \t]*$/gm) ?? []).length;
}

describe('RU-10.2.2 v2 #16 — applyYamlFrontmatterPatch', () => {
  it('an empty block is found and filled in place', () => {
    const out = applyYamlFrontmatterPatch('---\n---\nPrompt body\n', { description: 'new' });
    expect(out).toBe('---\ndescription: new\n---\nPrompt body\n');
  });

  it('an empty block followed by a later "---" line in the body is still the empty block', () => {
    const src = '---\n---\nintro\n---\nnot frontmatter\n';
    const out = applyYamlFrontmatterPatch(src, { description: 'd' });
    expect(out).toBe('---\ndescription: d\n---\nintro\n---\nnot frontmatter\n');
  });

  it('a BOM-led file keeps its BOM and one block', () => {
    const src = '\uFEFF---\ndescription: old\nmodel: x\n---\nBody\n';
    const out = applyYamlFrontmatterPatch(src, { description: 'new', model: 'x' });
    expect(out.startsWith('\uFEFF---\n')).toBe(true);
    expect(blockCount(out)).toBe(2); // one opening + one closing marker
    expect(parseYaml(splitFrontmatterAndBody(out).frontmatterRaw ?? '')).toEqual({ description: 'new', model: 'x' });
    expect(splitFrontmatterAndBody(out).body).toBe('Body\n');
  });

  it('a BOM-led file without frontmatter gets the new block after the BOM', () => {
    const out = applyYamlFrontmatterPatch('\uFEFFBody\n', { description: 'd' });
    expect(out).toBe('\uFEFF---\ndescription: d\n---\nBody\n');
  });

  it('clearing every key of a BOM-led file keeps the BOM and drops the block', () => {
    const out = applyYamlFrontmatterPatch('\uFEFF---\ndescription: old\n---\nBody\n', { description: undefined });
    expect(out).toBe('\uFEFFBody\n');
  });

  it('CRLF empty block', () => {
    const out = applyYamlFrontmatterPatch('---\r\n---\r\nBody\r\n', { description: 'd' });
    expect(out).toBe('---\r\ndescription: d\r\n---\r\nBody\r\n');
  });
});
