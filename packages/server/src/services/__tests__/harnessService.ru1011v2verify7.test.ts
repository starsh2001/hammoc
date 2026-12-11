/**
 * Story 65.6 — RU-10.1.1 v2 verify7 regression tests (new-17b remainder,
 * new-17c, new-16b). Each block fails on the pre-fix code.
 *
 * User scope is redirected via HAMMOC_HARNESS_HOME_OVERRIDE, so nothing
 * touches the real home directory. Folder links are junctions (no privilege
 * needed on Windows).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessCommandService } from '../harnessCommandService.js';
import { harnessAgentService, resolveAgentSourceLocation } from '../harnessAgentService.js';
import { applyYamlFrontmatterPatch } from '../utils/applyYamlFrontmatterPatch.js';
import { applyYamlPatch } from '../../utils/structuredEditor.js';
import yaml from 'yaml';

async function write(abs: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

/** Lines of `after` that differ from `before` (same line count assumed). */
function changedLines(before: string, after: string): string[] {
  const a = before.split('\n');
  const b = after.split('\n');
  expect(b).toHaveLength(a.length);
  return b.filter((line, i) => line !== a[i]);
}

describe('RU-10.1.1 v2 verify7 regressions', () => {
  let base: string;
  let userRoot: string;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1011v7-'));
    userRoot = path.join(base, 'home', '.claude');
    await fs.mkdir(userRoot, { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    process.env.HAMMOC_HOME_OVERRIDE = path.join(base, 'home');
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_HOME_OVERRIDE;
    // Junctions first, so removing the tree never follows one out of it.
    await fs.unlink(path.join(userRoot, 'commands', 'a-shared')).catch(() => undefined);
    await fs.rm(base, { recursive: true, force: true });
  });

  // ---- new-17b (remainder) -------------------------------------------------

  describe('new-17b an agent Form save keeps a same-value comma-separated `tools` string', () => {
    for (const toolsLine of ['tools: Read, Grep', 'tools: "Read, Grep"']) {
      it(`description-only save leaves \`${toolsLine}\` as written`, async () => {
        const agent = `---\nname: rev\ndescription: old\nmodel: sonnet\ncolor: blue\n${toolsLine}\n---\nbody\n`;
        await write(path.join(userRoot, 'agents', 'rev.md'), agent);
        const loc = await resolveAgentSourceLocation({ scope: 'user', name: 'rev' });
        const read = await harnessAgentService.readAgent(loc);
        expect(read.frontmatter.tools).toEqual(['Read', 'Grep']);
        await harnessAgentService.updateAgent(loc, {
          frontmatter: { ...read.frontmatter, description: 'new' },
          toolsState: 'populated',
        });
        const after = await fs.readFile(path.join(userRoot, 'agents', 'rev.md'), 'utf-8');
        expect(changedLines(agent, after)).toEqual(['description: new']);
      });
    }

    it('a changed tool list is still written', async () => {
      const agent = '---\nname: rev\ndescription: d\ntools: Read, Grep\n---\nbody\n';
      await write(path.join(userRoot, 'agents', 'rev.md'), agent);
      const loc = await resolveAgentSourceLocation({ scope: 'user', name: 'rev' });
      await harnessAgentService.updateAgent(loc, {
        frontmatter: { name: 'rev', description: 'd', tools: ['Read', 'Grep', 'Bash'] },
        toolsState: 'populated',
      });
      const read = await harnessAgentService.readAgent(loc);
      expect(read.frontmatter.tools).toEqual(['Read', 'Grep', 'Bash']);
    });
  });

  // ---- new-17c -------------------------------------------------------------

  describe('new-17c a line-end comment never becomes part of a multi-line value', () => {
    const source = 'description: Reviews code # TODO tighten\nname: rev\n';

    for (const value of ['Reviews code.\nExamples:\n  - after a PR', 'Reviews code.\n']) {
      it(`writing ${JSON.stringify(value)} keeps the value exact and the comment a comment`, () => {
        const out = applyYamlFrontmatterPatch(`---\n${source}---\nbody\n`, { description: value, name: 'rev' });
        const inner = out.split('---\n')[1];
        expect(yaml.parse(inner).description).toBe(value);
        expect(inner).toContain('# TODO tighten');
        expect(inner.split('\n').at(-2)).toBe('name: rev');
      });
    }

    it('a block scalar header comment survives a value change', () => {
      const out = applyYamlPatch('description: |- # keep me\n  line1\n  line2\nname: a\n', [
        { path: ['description'], value: 'one\ntwo' },
      ]);
      expect(yaml.parse(out)).toEqual({ description: 'one\ntwo', name: 'a' });
      expect(out).toContain('# keep me');
    });

    it('a one-line value keeps its line-end comment byte for byte', () => {
      const out = applyYamlPatch('description: old  # two spaces\nname: a\n', [{ path: ['description'], value: 'new' }]);
      expect(out).toBe('description: new  # two spaces\nname: a\n');
    });

    it('an empty `key:` with a comment that gets a block value keeps the value exact', () => {
      const out = applyYamlPatch('k: # note\nname: a\n', [{ path: ['k'], value: 'a\nb\n' }]);
      expect(yaml.parse(out)).toEqual({ k: 'a\nb\n', name: 'a' });
      expect(out).toContain('# note');
    });
  });

  // ---- new-16b -------------------------------------------------------------

  describe('new-16b a link to a sibling folder does not hide the real folder', () => {
    it('both the real folder and the link list their commands', async () => {
      await write(path.join(userRoot, 'commands', 'team', 'deploy.md'), '---\ndescription: d\n---\nbody\n');
      await write(path.join(userRoot, 'commands', 'c.md'), 'c\n');
      await fs.symlink(path.join(userRoot, 'commands', 'team'), path.join(userRoot, 'commands', 'a-shared'), 'junction');
      const list = await harnessCommandService.listCards();
      expect(list.cards.filter((c) => c.scope === 'user').map((c) => c.relativePath).sort()).toEqual([
        'a-shared/deploy.md',
        'c.md',
        'team/deploy.md',
      ]);
    });
  });
});
