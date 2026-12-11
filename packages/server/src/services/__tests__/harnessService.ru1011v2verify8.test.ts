/**
 * Story 65.6 — RU-10.1.1 v2 verify8 regression tests (new-17d). Each block
 * except the byte-preservation guards fails on the pre-fix code.
 *
 * User scope is redirected via HAMMOC_HARNESS_HOME_OVERRIDE, so nothing
 * touches the real home directory.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessAgentService, resolveAgentSourceLocation } from '../harnessAgentService.js';
import { applyYamlPatch } from '../../utils/structuredEditor.js';
import yaml from 'yaml';

const valueAt = (source: string, key: string): unknown => yaml.parseDocument(source).get(key);

describe('RU-10.1.1 v2 verify8 regressions', () => {
  let base: string;
  let userRoot: string;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1011v8-'));
    userRoot = path.join(base, 'home', '.claude');
    await fs.mkdir(path.join(userRoot, 'agents'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    process.env.HAMMOC_HOME_OVERRIDE = path.join(base, 'home');
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_HOME_OVERRIDE;
    await fs.rm(base, { recursive: true, force: true });
  });

  describe('new-17d a value ending in blank lines keeps exactly its own line breaks', () => {
    it('repeated agent Form saves of a description ending in a blank line do not grow it', async () => {
      const file = path.join(userRoot, 'agents', 'rev.md');
      await fs.writeFile(file, '---\nname: rev\ndescription: Reviews code\nmodel: sonnet\ncolor: blue\n---\nbody\n');
      const loc = await resolveAgentSourceLocation({ scope: 'user', name: 'rev' });
      // "+ Add example" at the end of the description leaves it ending in a blank line.
      for (const head of ['Reviews code', 'Reviews all code', 'Reviews every code']) {
        const read = await harnessAgentService.readAgent(loc);
        await harnessAgentService.updateAgent(loc, {
          frontmatter: { ...read.frontmatter, description: `${head}\n\n<example>e</example>\n\n` },
          toolsState: 'omitted',
        });
        const after = await harnessAgentService.readAgent(loc);
        expect(after.frontmatter.description).toBe(`${head}\n\n<example>e</example>\n\n`);
      }
      expect(await fs.readFile(file, 'utf-8')).toContain('<example>e</example>\n\nmodel: sonnet\n');
    });

    it('a blank line after the replaced pair does not join a value that keeps its line breaks', () => {
      const out = applyYamlPatch('description: Reviews code\n\nmodel: sonnet\n', [{ path: ['description'], value: 'A.\n\n' }]);
      expect(valueAt(out, 'description')).toBe('A.\n\n');
      expect(valueAt(out, 'model')).toBe('sonnet');
    });

    it('the old `|+` value\'s own blank lines are replaced with it', () => {
      const source = 'description: |+\n  A.\n\n\nmodel: sonnet\n';
      const kept = applyYamlPatch(source, [{ path: ['description'], value: 'B.\n\n' }]);
      expect(valueAt(kept, 'description')).toBe('B.\n\n');
      expect(applyYamlPatch(source, [{ path: ['description'], value: 'B' }])).toBe('description: |-\n  B\nmodel: sonnet\n');
    });

    it('nested values and CRLF files take the same rule', () => {
      const nested = applyYamlPatch('outer:\n  inner: x\n\nmodel: sonnet\n', [{ path: ['outer', 'inner'], value: 'A\n\n' }]);
      expect(yaml.parse(nested)).toEqual({ outer: { inner: 'A\n\n' }, model: 'sonnet' });
      const crlf = applyYamlPatch('description: x\r\n\r\nmodel: sonnet\r\n', [{ path: ['description'], value: 'A\n\n' }]);
      expect(crlf).toBe('description: |+\r\n  A\r\n\r\nmodel: sonnet\r\n');
    });

    it('a new key that keeps its line breaks gets exactly its own, mid-file and at an unterminated end', () => {
      const mid = applyYamlPatch('name: a\n\n# tail\n', [{ path: ['description'], value: 'A\n\n' }]);
      expect(valueAt(mid, 'description')).toBe('A\n\n');
      expect(mid).toContain('# tail\n');
      const end = applyYamlPatch('name: a', [{ path: ['description'], value: 'A\n\n' }]);
      expect(valueAt(end, 'description')).toBe('A\n\n');
      const replacedAtEnd = applyYamlPatch('description: x', [{ path: ['description'], value: 'A\n\n' }]);
      expect(valueAt(replacedAtEnd, 'description')).toBe('A\n\n');
    });

    it('a value that drops its trailing line breaks leaves the blank lines and comment after it byte for byte', () => {
      expect(applyYamlPatch('description: x # c\n\nmodel: sonnet\n', [{ path: ['description'], value: 'y' }])).toBe(
        'description: y # c\n\nmodel: sonnet\n',
      );
      expect(applyYamlPatch('description: x\n\nmodel: sonnet\n', [{ path: ['description'], value: 'B\n' }])).toBe(
        'description: |\n  B\n\nmodel: sonnet\n',
      );
    });
  });
});
