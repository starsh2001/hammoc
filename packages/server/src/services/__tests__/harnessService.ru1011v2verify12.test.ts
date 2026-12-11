/**
 * Story 65.6 — RU-10.1.1 v2 verify12 regression tests (#21, #22). Every case
 * except the "kept as is" guards fails on the pre-fix code.
 *
 * #21: a body-only save cut the frontmatter off with a pattern of its own that
 * missed a UTF-8 BOM and mis-read an empty block, so the file lost its
 * frontmatter (or kept part of the old body as frontmatter).
 * #22: the harness editors were handed a UTF-8 BOM as the text's first
 * character, and a save of a text without it dropped the file's BOM.
 *
 * User scope is redirected via HAMMOC_HARNESS_HOME_OVERRIDE, so nothing
 * touches the real home directory.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import type { Request, Response } from 'express';
import { harnessAgentService, resolveAgentSourceLocation } from '../harnessAgentService.js';
import { harnessCommandService, resolveCommandSourceLocation } from '../harnessCommandService.js';
import { harnessSkillService } from '../harnessSkillService.js';
import { claudeMdService } from '../claudeMdService.js';
import { projectService } from '../projectService.js';
import { harnessSkillController } from '../../controllers/harnessSkillController.js';

const BOM = String.fromCharCode(0xfeff);
const BOM_BYTES = Buffer.from([0xef, 0xbb, 0xbf]);
const SECRET = 'AKIAQWERTYUIOPASDFGH';

describe('RU-10.1.1 v2 verify12 regressions', () => {
  let base: string;
  let userRoot: string;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1011v12-'));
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
    vi.restoreAllMocks();
    await fs.rm(base, { recursive: true, force: true });
  });

  const readText = (file: string) => fs.readFile(file, 'utf-8');

  async function writeCommand(name: string, text: string) {
    await fs.writeFile(path.join(userRoot, 'commands', name), text);
    return resolveCommandSourceLocation({ scope: 'user', relativePath: name });
  }

  async function writeAgent(name: string, text: string) {
    await fs.writeFile(path.join(userRoot, 'agents', `${name}.md`), text);
    return resolveAgentSourceLocation({ scope: 'user', name });
  }

  describe('#21 a body save keeps the frontmatter the read found', () => {
    const commandShapes: Array<[string, string]> = [
      ['BOM + LF', `${BOM}---\ndescription: D\n---\nBody\n`],
      ['BOM + CRLF', `${BOM}---\r\ndescription: D\r\n---\r\nBody\r\n`],
    ];

    for (const [label, source] of commandShapes) {
      it(`command, ${label}: a body save and a frontmatter + body save keep the BOM and the block`, async () => {
        const eol = source.includes('\r\n') ? '\r\n' : '\n';
        const file = path.join(userRoot, 'commands', 'c1.md');
        const loc = await writeCommand('c1.md', source);
        await harnessCommandService.updateCommand(loc, { body: `NewBody${eol}` });
        expect(await readText(file)).toBe(source.replace('Body', 'NewBody'));

        await harnessCommandService.updateCommand(loc, { frontmatter: { description: 'D2' }, body: `Other${eol}` });
        expect(await readText(file)).toBe(source.replace('description: D', 'description: D2').replace('Body', 'Other'));
      });
    }

    it('agent with a BOM: a body save and a frontmatter + body save keep the BOM and the block', async () => {
      const source = `${BOM}---\nname: agz\ndescription: D\n---\nBody\n`;
      const file = path.join(userRoot, 'agents', 'agz.md');
      const loc = await writeAgent('agz', source);
      await harnessAgentService.updateAgent(loc, { body: 'NewBody\n' });
      expect(await readText(file)).toBe(source.replace('Body', 'NewBody'));

      const read = await harnessAgentService.readAgent(loc);
      await harnessAgentService.updateAgent(loc, {
        frontmatter: { ...read.frontmatter, description: 'D2' },
        toolsState: 'omitted',
        body: 'Other\n',
      });
      expect(await readText(file)).toBe(`${BOM}---\nname: agz\ndescription: D2\n---\nOther\n`);
      expect((await harnessAgentService.readAgent(loc)).frontmatter.name).toBe('agz');
    });

    it('command with a BOM: replacing a secret keeps the BOM and the block', async () => {
      const file = path.join(userRoot, 'commands', 'sec.md');
      await writeCommand('sec.md', `${BOM}---\ndescription: D\n---\nkey ${SECRET} here\n`);
      const res = await harnessCommandService.replaceSecretWithEnvRef({ scope: 'user', relativePath: 'sec.md' });
      expect(res.replacedCount).toBe(1);
      const text = await readText(file);
      expect(text.startsWith(`${BOM}---\ndescription: D\n---\nkey \${`)).toBe(true);
      expect(text).not.toContain(SECRET);
    });

    it('agent with a BOM: replacing a secret keeps the BOM and the block', async () => {
      const file = path.join(userRoot, 'agents', 'ags.md');
      await writeAgent('ags', `${BOM}---\nname: ags\ndescription: D\n---\nkey ${SECRET} here\n`);
      const res = await harnessAgentService.replaceSecretWithEnvRef({ scope: 'user', name: 'ags' });
      expect(res.replacedCount).toBe(1);
      const text = await readText(file);
      expect(text.startsWith(`${BOM}---\nname: ags\ndescription: D\n---\nkey \${`)).toBe(true);
      expect(text).not.toContain(SECRET);
    });

    it('command with an empty block and a `---` line in its body: the old body does not stay as frontmatter', async () => {
      const file = path.join(userRoot, 'commands', 'empty.md');
      const loc = await writeCommand('empty.md', '---\n---\nA\n---\nB\n');
      expect((await harnessCommandService.readCommand(loc)).body).toBe('A\n---\nB\n');
      await harnessCommandService.updateCommand(loc, { body: 'X\n' });
      expect(await readText(file)).toBe('---\n---\nX\n');
      expect((await harnessCommandService.readCommand(loc)).body).toBe('X\n');
    });

    it('kept as is: a file without a BOM, and a command without frontmatter', async () => {
      const plain = await writeCommand('plain.md', '---\ndescription: D\n---\nBody\n');
      await harnessCommandService.updateCommand(plain, { body: 'NewBody\n' });
      expect(await readText(path.join(userRoot, 'commands', 'plain.md'))).toBe('---\ndescription: D\n---\nNewBody\n');

      const bare = await writeCommand('bare.md', 'just body\n');
      await harnessCommandService.updateCommand(bare, { body: 'new body\n' });
      expect(await readText(path.join(userRoot, 'commands', 'bare.md'))).toBe('new body\n');
    });
  });

  describe('#22 the raw editors get the text without the BOM and saves put it back', () => {
    const expectBomFile = async (file: string, text: string) => {
      expect(await fs.readFile(file)).toEqual(Buffer.concat([BOM_BYTES, Buffer.from(text)]));
    };

    it('command Raw: no BOM in the text, two whole-text saves keep it without a conflict', async () => {
      const file = path.join(userRoot, 'commands', 'c.md');
      const loc = await writeCommand('c.md', `${BOM}---\ndescription: D\n---\nBody\n`);
      const read = await harnessCommandService.readCommand(loc);
      expect(read.raw).toBe('---\ndescription: D\n---\nBody\n');
      let guard = { expectedMtime: read.mtime, expectedVersion: read.version };
      for (const raw of ['---\ndescription: One\n---\nA\n', '---\ndescription: Two\n---\nB\n']) {
        const res = await harnessCommandService.updateCommand(loc, { raw, ...guard });
        guard = { expectedMtime: res.mtime, expectedVersion: res.version };
        await expectBomFile(file, raw);
      }
      expect((await harnessCommandService.readCommand(loc)).version).toBe(guard.expectedVersion);
    });

    it('command without frontmatter: the body has no BOM and a body save keeps it', async () => {
      const file = path.join(userRoot, 'commands', 'bare.md');
      const loc = await writeCommand('bare.md', `${BOM}just body\n`);
      const read = await harnessCommandService.readCommand(loc);
      expect(read.body).toBe('just body\n');
      expect(read.raw).toBe('just body\n');
      const res = await harnessCommandService.updateCommand(loc, {
        body: 'new body\n',
        expectedMtime: read.mtime,
        expectedVersion: read.version,
      });
      await expectBomFile(file, 'new body\n');
      await harnessCommandService.updateCommand(loc, { body: 'again\n', expectedMtime: res.mtime, expectedVersion: res.version });
      await expectBomFile(file, 'again\n');
    });

    it('agent Raw: no BOM in the text, two whole-text saves keep it without a conflict', async () => {
      const file = path.join(userRoot, 'agents', 'agz.md');
      const loc = await writeAgent('agz', `${BOM}---\nname: agz\ndescription: D\n---\nBody\n`);
      const read = await harnessAgentService.readAgent(loc);
      expect(read.raw).toBe('---\nname: agz\ndescription: D\n---\nBody\n');
      let guard = { expectedMtime: read.mtime, expectedVersion: read.version };
      for (const raw of ['---\nname: agz\ndescription: One\n---\nA\n', '---\nname: agz\ndescription: Two\n---\nB\n']) {
        const res = await harnessAgentService.updateAgent(loc, { raw, ...guard });
        guard = { expectedMtime: res.mtime, expectedVersion: res.version };
        await expectBomFile(file, raw);
      }
    });

    async function skillSource(): Promise<Parameters<typeof harnessSkillService.updateSkill>[0]> {
      const res = await harnessSkillService.listCards();
      return res.cards.find((c) => c.name === 'sk')!.sources.find((s) => s.scope === 'user')!;
    }

    it('skill Raw: no BOM in the text, two whole-text saves keep it without a conflict', async () => {
      const file = path.join(userRoot, 'skills', 'sk', 'SKILL.md');
      await fs.writeFile(file, `${BOM}---\nname: sk\ndescription: D\n---\nBody\n`);
      const read = await harnessSkillService.readSkill(await skillSource());
      expect(read.raw).toBe('---\nname: sk\ndescription: D\n---\nBody\n');
      let guard = { expectedMtime: read.skillMdMtime, expectedVersion: read.skillMdVersion };
      for (const raw of ['---\nname: sk\ndescription: One\n---\nA\n', '---\nname: sk\ndescription: Two\n---\nB\n']) {
        const res = await harnessSkillService.updateSkill(await skillSource(), { raw, ...guard });
        guard = { expectedMtime: res.mtime, expectedVersion: res.version };
        await expectBomFile(file, raw);
      }
    });

    it('skill reference file: no BOM in the text, two whole-text saves keep it without a conflict', async () => {
      const file = path.join(userRoot, 'skills', 'sk', 'ref.md');
      await fs.writeFile(path.join(userRoot, 'skills', 'sk', 'SKILL.md'), '---\nname: sk\ndescription: D\n---\nBody\n');
      await fs.writeFile(file, `${BOM}hi\n`);
      const call = async (handler: 'readBundle' | 'writeBundle', body?: unknown) => {
        const json = vi.fn();
        const res = { json, status: vi.fn().mockReturnThis() } as unknown as Response;
        const req = { query: { scope: 'user' }, params: { name: 'sk', 0: 'ref.md' }, body } as unknown as Request;
        await harnessSkillController[handler](req, res);
        expect(res.status).not.toHaveBeenCalled();
        return json.mock.calls[0][0] as { content: string; mtime: string; version: string };
      };
      const read = await call('readBundle');
      expect(read.content).toBe('hi\n');
      let guard = { expectedMtime: read.mtime, expectedVersion: read.version };
      for (const content of ['replaced\n', 'again\n']) {
        const res = await call('writeBundle', { content, ...guard });
        guard = { expectedMtime: res.mtime, expectedVersion: res.version };
        await expectBomFile(file, content);
      }
      expect((await call('readBundle')).version).toBe(guard.expectedVersion);
    });

    it('CLAUDE.md: no BOM in the text, two whole-text saves keep it without a conflict', async () => {
      const project = path.join(base, 'proj');
      await fs.mkdir(project);
      vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(project);
      const file = path.join(project, 'CLAUDE.md');
      await fs.writeFile(file, `${BOM}# Old\n`);
      const ref = { scope: 'project' as const, projectSlug: 'p' };
      const read = await claudeMdService.read(ref);
      expect(read.content).toBe('# Old\n');
      let guard = { expectedMtime: read.mtime, expectedVersion: read.version };
      for (const content of ['# New\n', '# Again\n']) {
        const res = await claudeMdService.write(ref, { content, ...guard });
        guard = { expectedMtime: res.mtime, expectedVersion: res.version };
        await expectBomFile(file, content);
      }
      expect((await claudeMdService.read(ref)).version).toBe(guard.expectedVersion);
    });

    it('kept as is: a file without a BOM gets none, and a text that still carries it gets no second one', async () => {
      const plainFile = path.join(userRoot, 'commands', 'plain.md');
      const plain = await writeCommand('plain.md', '---\ndescription: D\n---\nBody\n');
      await harnessCommandService.updateCommand(plain, { raw: '---\ndescription: E\n---\nBody\n' });
      expect(await fs.readFile(plainFile)).toEqual(Buffer.from('---\ndescription: E\n---\nBody\n'));

      const bomFile = path.join(userRoot, 'commands', 'bom.md');
      const bom = await writeCommand('bom.md', `${BOM}---\ndescription: D\n---\nBody\n`);
      await harnessCommandService.updateCommand(bom, { raw: `${BOM}---\ndescription: E\n---\nBody\n` });
      await expectBomFile(bomFile, '---\ndescription: E\n---\nBody\n');
    });
  });
});
