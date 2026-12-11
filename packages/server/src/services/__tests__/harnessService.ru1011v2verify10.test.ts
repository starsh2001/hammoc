/**
 * Story 65.6 — RU-10.1.1 v2 verify10 regression tests (#17, new-17e). Every
 * case except the "no blank line" shapes and the "kept as is" guard fails on
 * the pre-fix code.
 *
 * User scope is redirected via HAMMOC_HARNESS_HOME_OVERRIDE, so nothing
 * touches the real home directory.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import yaml from 'yaml';
import { applyYamlFrontmatterPatch, splitFrontmatterAndBody } from '../utils/applyYamlFrontmatterPatch.js';
import { harnessAgentService, resolveAgentSourceLocation } from '../harnessAgentService.js';
import { harnessCommandService, resolveCommandSourceLocation } from '../harnessCommandService.js';
import { harnessSkillService } from '../harnessSkillService.js';

/** The frontmatter values as Hammoc reads them back. */
const readBack = (text: string): unknown => yaml.parse(splitFrontmatterAndBody(text).frontmatterRaw ?? '');

describe('RU-10.1.1 v2 verify10 regressions', () => {
  describe('#17 the frontmatter helper keeps the closing fence and the blank lines before it', () => {
    const shapes: Array<[string, string]> = [
      ['a `|+` last value + one blank line', '---\nname: a\nnote: |+\n  keep trailing\n\n---\nBody\n'],
      ['a `|+` last value + two blank lines', '---\nname: a\nnote: |+\n  keep trailing\n\n\n---\nBody\n'],
      ['a plain last value + one blank line', '---\nname: a\nnote: hi\n\n---\nBody\n'],
      ['a plain last value + two blank lines', '---\nname: a\nnote: hi\n\n\n---\nBody\n'],
      ['CRLF + a blank line', '---\r\nname: a\r\nnote: hi\r\n\r\n---\r\nBody\r\n'],
      ['a comment line + a blank line', '---\nname: a\nnote: hi\n# tail\n\n---\nBody\n'],
      ['a closing fence that ends the file', '---\nname: a\nnote: hi\n\n---'],
      ['a closing fence with trailing spaces', '---  \nname: a\nnote: hi\n\n---  \nBody\n'],
      ['no blank line', '---\nname: a\nnote: hi\n---\nBody\n'],
    ];

    for (const [label, source] of shapes) {
      it(`${label}: changing another key changes only that key's line, three saves in a row`, () => {
        let out = source;
        for (const name of ['b', 'c', 'd']) out = applyYamlFrontmatterPatch(out, { name });
        expect(out).toBe(source.replace('name: a', 'name: d'));
        expect(readBack(out)).toEqual({ ...(readBack(source) as object), name: 'd' });
      });

      it(`${label}: a new key leaves every existing line and the blank lines before the fence`, () => {
        const out = applyYamlFrontmatterPatch(source, { model: 'opus' });
        expect(readBack(out)).toEqual({ ...(readBack(source) as object), model: 'opus' });
        // Removing the new key's line gives back the source byte for byte.
        expect(out.replace(/model: opus\r?\n/, '').replace(/\r?\nmodel: opus/, '')).toBe(source);
      });
    }

    it('a `|+` last value + one blank line: the blank line stays below the new key', () => {
      const out = applyYamlFrontmatterPatch('---\nnote: |+\n  keep trailing\n\n---\nBody\n', { model: 'opus' });
      expect(out).toBe('---\nnote: |+\n  keep trailing\nmodel: opus\n\n---\nBody\n');
    });

    it('a value that keeps its line breaks, set as the last key, reads back whole', () => {
      for (const source of ['---\nname: a\n---\nBody\n', '---\nname: a\n\n---\nBody\n']) {
        const set = applyYamlFrontmatterPatch(source, { description: 'A\n\n' });
        expect(readBack(set)).toEqual({ name: 'a', description: 'A\n\n' });
        expect(applyYamlFrontmatterPatch(set, { name: 'b' })).toBe(set.replace('name: a', 'name: b'));
      }
    });

    it('kept as is: a new block, an empty block and a whole-document re-render', () => {
      expect(applyYamlFrontmatterPatch('Body\n', { name: 'x' })).toBe('---\nname: x\n---\nBody\n');
      expect(applyYamlFrontmatterPatch('---\n---\nBody\n', { name: 'x' })).toBe('---\nname: x\n---\nBody\n');
      expect(applyYamlFrontmatterPatch('---\n# only a comment\n---\nBody\n', { name: 'x' }))
        .toBe('---\n# only a comment\nname: x\n---\nBody\n');
      // A flow-map root takes the whole-document re-render.
      expect(applyYamlFrontmatterPatch('---\n{ name: a }\n---\nBody\n', { name: 'b' })).toBe('---\n{ name: b }\n---\nBody\n');
    });
  });

  describe('real save paths', () => {
    let base: string;
    let userRoot: string;

    beforeEach(async () => {
      base = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1011v10-'));
      userRoot = path.join(base, 'home', '.claude');
      for (const dir of ['agents', 'commands', path.join('skills', 'sk')]) {
        await fs.mkdir(path.join(userRoot, dir), { recursive: true });
      }
      process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
      process.env.HAMMOC_HOME_OVERRIDE = path.join(base, 'home');
    });

    afterEach(async () => {
      delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
      delete process.env.HAMMOC_HOME_OVERRIDE;
      await fs.rm(base, { recursive: true, force: true });
    });

    it('#17 agent Form saves keep the blank line before the closing fence', async () => {
      const file = path.join(userRoot, 'agents', 'rev.md');
      const source = '---\nname: rev\ndescription: Reviews code\nmodel: sonnet\nnote: |+\n  keep trailing\n\n---\nbody\n';
      await fs.writeFile(file, source);
      const loc = await resolveAgentSourceLocation({ scope: 'user', name: 'rev' });
      for (const model of ['opus', 'haiku']) {
        const read = await harnessAgentService.readAgent(loc);
        await harnessAgentService.updateAgent(loc, { frontmatter: { ...read.frontmatter, model }, toolsState: 'omitted' });
      }
      expect(await fs.readFile(file, 'utf-8')).toBe(source.replace('model: sonnet', 'model: haiku'));
    });

    it('#17 an agent copy changes only the name line', async () => {
      const source = '---\nname: rev\ndescription: Reviews code\nmodel: sonnet\n\n---\nbody\n';
      await fs.writeFile(path.join(userRoot, 'agents', 'rev.md'), source);
      await harnessAgentService.copyAgent({
        sourceScope: 'user',
        sourceName: 'rev',
        targetScope: 'user',
        targetName: 'rev2',
        onConflict: 'rename',
      });
      expect(await fs.readFile(path.join(userRoot, 'agents', 'rev2.md'), 'utf-8')).toBe(source.replace('name: rev', 'name: rev2'));
    });

    it('#17 a command Form save adding a key keeps the `|+` value and the blank line', async () => {
      const file = path.join(userRoot, 'commands', 'go.md');
      await fs.writeFile(file, '---\ndescription: Go\nnote: |+\n  keep trailing\n\n---\nbody\n');
      const loc = await resolveCommandSourceLocation({ scope: 'user', relativePath: 'go.md' });
      await harnessCommandService.updateCommand(loc, { frontmatter: { description: 'Go', model: 'opus' } });
      expect(await fs.readFile(file, 'utf-8')).toBe('---\ndescription: Go\nnote: |+\n  keep trailing\nmodel: opus\n\n---\nbody\n');
    });

    describe('new-17e skill saves keep the frontmatter block as written', () => {
      const shapes: Array<[string, string]> = [
        ['a blank line before the closing fence', '---\nname: sk\ndescription: Does things\n\n---\nBody\n'],
        ['CRLF', '---\r\nname: sk\r\ndescription: Does things\r\n---\r\nBody\r\n'],
        ['a BOM', '﻿---\nname: sk\ndescription: Does things\n---\nBody\n'],
        ['no blank line', '---\nname: sk\ndescription: Does things\n---\nBody\n'],
      ];

      async function source(): Promise<Parameters<typeof harnessSkillService.updateSkill>[0]> {
        const res = await harnessSkillService.listCards();
        return res.cards.find((c) => c.name === 'sk')!.sources.find((s) => s.scope === 'user')!;
      }

      for (const [label, text] of shapes) {
        it(`${label}: body-only saves leave the frontmatter region byte for byte`, async () => {
          const file = path.join(userRoot, 'skills', 'sk', 'SKILL.md');
          await fs.writeFile(file, text);
          const eol = text.includes('\r\n') ? '\r\n' : '\n';
          for (let i = 0; i < 3; i++) {
            await harnessSkillService.updateSkill(await source(), { body: `Body${i}${eol}` });
          }
          expect(await fs.readFile(file, 'utf-8')).toBe(text.replace(`Body${eol}`, `Body2${eol}`));
        });

        it(`${label}: description-only saves change only the description line`, async () => {
          const file = path.join(userRoot, 'skills', 'sk', 'SKILL.md');
          await fs.writeFile(file, text);
          for (const description of ['One', 'Two', 'Three']) {
            await harnessSkillService.updateSkill(await source(), { frontmatter: { description } });
          }
          expect(await fs.readFile(file, 'utf-8')).toBe(text.replace('description: Does things', 'description: Three'));
          expect((await harnessSkillService.readSkill(await source())).frontmatter.description).toBe('Three');
        });
      }
    });
  });
});
