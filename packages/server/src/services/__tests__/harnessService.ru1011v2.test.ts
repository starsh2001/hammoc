/**
 * Story 65.4 — RU-10.1.1 v2 verdict regression tests (one block per adopted
 * finding). Each case fails on the pre-fix code.
 *
 * User scope is redirected via HAMMOC_HARNESS_HOME_OVERRIDE and project roots
 * via a `projectService.resolveOriginalPath` spy, so nothing touches the real
 * home directory. A project without `.gitignore` classifies every
 * `.claude/` path as `shared` (git-tracked).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { existsSync } from 'fs';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { harnessService } from '../harnessService.js';
import { harnessSkillService } from '../harnessSkillService.js';
import { harnessCommandService, resolveCommandSourceLocation } from '../harnessCommandService.js';
import { harnessAgentService, resolveAgentSourceLocation } from '../harnessAgentService.js';
import { resolveSkillSourceLocation } from '../harnessSkillLocation.js';
import { projectService } from '../projectService.js';

// Assembled at run time so the source never spells out a token shape (the release export rejects it).
const SECRET = 'GITHUB_TOKEN=ghp_' + 'abcdefghijklmnopqrstuvwxyz0123456789';
const PLUGIN_KEY = 'sample-plugin@market';

async function writeSkill(claudeRoot: string, name: string, body = `# ${name}\n`): Promise<string> {
  const dir = path.join(claudeRoot, 'skills', name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Skill ${name}\n---\n${body}`);
  return dir;
}

function agentMd(name: string, extraFrontmatter = '', body = 'You review code.\n'): string {
  return `---\nname: ${name}\ndescription: Agent ${name}\nmodel: sonnet\ncolor: blue\n${extraFrontmatter}---\n${body}`;
}

async function writeAgent(claudeRoot: string, name: string, content: string): Promise<void> {
  const dir = path.join(claudeRoot, 'agents');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${name}.md`), content);
}

async function writeCommand(claudeRoot: string, rel: string, content: string): Promise<void> {
  const abs = path.join(claudeRoot, 'commands', ...rel.split('/'));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

describe('RU-10.1.1 v2 verdict regressions', () => {
  let base: string;
  let userRoot: string;
  let projectRoot: string;
  let projectRootB: string;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1011v2-'));
    userRoot = path.join(base, 'home', '.claude');
    projectRoot = path.join(base, 'proj-a');
    projectRootB = path.join(base, 'proj-b');
    await fs.mkdir(userRoot, { recursive: true });
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    await fs.mkdir(path.join(projectRootB, '.claude'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    process.env.HAMMOC_HOME_OVERRIDE = path.join(base, 'home');
    vi.spyOn(projectService, 'resolveOriginalPath').mockImplementation(async (slug: string) => {
      if (slug === 'home') return path.join(base, 'home');
      if (slug === 'b') return projectRootB;
      return projectRoot;
    });
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(base, { recursive: true, force: true });
  });

  // ---- #1 -----------------------------------------------------------------

  describe('#1 skill overwrite copy never deletes before it has copied', () => {
    it('home-directory project → user copy of the same folder is refused and the skill survives', async () => {
      // The home project's `.claude/skills/foo` IS `~/.claude/skills/foo`.
      const dir = await writeSkill(userRoot, 'foo');
      await expect(
        harnessSkillService.copySkill({
          sourceScope: 'project',
          sourceProjectSlug: 'home',
          sourceName: 'foo',
          targetScope: 'user',
          targetName: 'foo',
          onConflict: 'overwrite',
        }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_SKILL_NAME_CONFLICT.code });
      expect(existsSync(path.join(dir, 'SKILL.md'))).toBe(true);
    });

    it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
      'case-only rename onto the same folder on a case-insensitive filesystem is refused',
      async () => {
        const dir = await writeSkill(userRoot, 'demo');
        await expect(
          harnessSkillService.copySkill({
            sourceScope: 'user',
            sourceName: 'demo',
            targetScope: 'user',
            targetName: 'DEMO',
            onConflict: 'overwrite',
          }),
        ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_SKILL_NAME_CONFLICT.code });
        expect(existsSync(path.join(dir, 'SKILL.md'))).toBe(true);
      },
    );

    it('a failed copy leaves the existing target intact', async () => {
      await writeSkill(userRoot, 'foo', 'new body\n');
      const target = await writeSkill(path.join(projectRoot, '.claude'), 'foo', 'old body\n');
      vi.spyOn(fs, 'cp').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
      await expect(
        harnessSkillService.copySkill({
          sourceScope: 'user',
          sourceName: 'foo',
          targetScope: 'project',
          targetProjectSlug: 'a',
          targetName: 'foo',
          onConflict: 'overwrite',
        }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_WRITE_ERROR.code });
      expect(await fs.readFile(path.join(target, 'SKILL.md'), 'utf-8')).toContain('old body');
    });

    it('a successful overwrite replaces the tree and prunes files the source lacks', async () => {
      const src = await writeSkill(userRoot, 'foo', 'new body\n');
      await fs.mkdir(path.join(src, 'references'), { recursive: true });
      await fs.writeFile(path.join(src, 'references', 'keep.md'), 'keep');
      const target = await writeSkill(path.join(projectRoot, '.claude'), 'foo', 'old body\n');
      await fs.mkdir(path.join(target, 'scripts'), { recursive: true });
      await fs.writeFile(path.join(target, 'scripts', 'stale.sh'), 'stale');
      const res = await harnessSkillService.copySkill({
        sourceScope: 'user',
        sourceName: 'foo',
        targetScope: 'project',
        targetProjectSlug: 'a',
        targetName: 'foo',
        onConflict: 'overwrite',
      });
      expect(res.copied).toBe(2);
      expect(await fs.readFile(path.join(target, 'SKILL.md'), 'utf-8')).toContain('new body');
      expect(existsSync(path.join(target, 'references', 'keep.md'))).toBe(true);
      expect(existsSync(path.join(target, 'scripts'))).toBe(false);
    });
  });

  // ---- #2 -----------------------------------------------------------------

  describe('#2 command rename onto an existing name is a conflict, not an overwrite', () => {
    it('single-file copy', async () => {
      await writeCommand(path.join(projectRoot, '.claude'), 'foo.md', 'project foo\n');
      await writeCommand(userRoot, 'bar.md', 'user bar — keep me\n');
      await expect(
        harnessCommandService.copyCommand({
          sourceScope: 'project',
          sourceProjectSlug: 'a',
          sourceRelativePath: 'foo.md',
          targetScope: 'user',
          targetRelativePath: 'bar.md',
          onConflict: 'rename',
        }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_COMMAND_NAME_CONFLICT.code });
      expect(await fs.readFile(path.join(userRoot, 'commands', 'bar.md'), 'utf-8')).toBe('user bar — keep me\n');
    });

    it('directory copy per-file rename onto an existing file fails the batch before writing', async () => {
      await writeCommand(path.join(projectRoot, '.claude'), 'grp/a.md', 'project a\n');
      await writeCommand(path.join(projectRoot, '.claude'), 'grp/c.md', 'project c\n');
      await writeCommand(userRoot, 'grp/a.md', 'user a\n');
      await writeCommand(userRoot, 'grp/b.md', 'user b — keep me\n');
      await expect(
        harnessCommandService.copyDirectory({
          sourceScope: 'project',
          sourceProjectSlug: 'a',
          sourceDirectoryPath: 'grp',
          targetScope: 'user',
          onConflict: 'per-file',
          perFileChoices: { 'grp/a.md': 'rename' },
          perFileRenames: { 'grp/a.md': 'grp/b.md' },
          acknowledgedSecret: true,
        }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_COMMAND_NAME_CONFLICT.code });
      expect(await fs.readFile(path.join(userRoot, 'commands', 'grp', 'b.md'), 'utf-8')).toBe('user b — keep me\n');
      expect(existsSync(path.join(userRoot, 'commands', 'grp', 'c.md'))).toBe(false);
    });

    it('directory copy rename onto a path another file of the batch writes is a conflict', async () => {
      await writeCommand(path.join(projectRoot, '.claude'), 'grp/a.md', 'project a\n');
      await writeCommand(path.join(projectRoot, '.claude'), 'grp/c.md', 'project c\n');
      await writeCommand(userRoot, 'grp/a.md', 'user a\n');
      await expect(
        harnessCommandService.copyDirectory({
          sourceScope: 'project',
          sourceProjectSlug: 'a',
          sourceDirectoryPath: 'grp',
          targetScope: 'user',
          onConflict: 'per-file',
          perFileChoices: { 'grp/a.md': 'rename' },
          perFileRenames: { 'grp/a.md': 'grp/c.md' },
          acknowledgedSecret: true,
        }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_COMMAND_NAME_CONFLICT.code });
      expect(existsSync(path.join(userRoot, 'commands', 'grp', 'c.md'))).toBe(false);
    });
  });

  // ---- #3 -----------------------------------------------------------------

  it('#3 agent rename onto an existing name is a conflict, not an overwrite', async () => {
    await writeAgent(userRoot, 'reviewer', agentMd('reviewer'));
    const existing = agentMd('reviewer-2', 'tools: Read\n', 'Different prompt — keep me.\n');
    await writeAgent(path.join(projectRoot, '.claude'), 'reviewer-2', existing);
    await expect(
      harnessAgentService.copyAgent({
        sourceScope: 'user',
        sourceName: 'reviewer',
        targetScope: 'project',
        targetProjectSlug: 'a',
        targetName: 'reviewer-2',
        onConflict: 'rename',
      }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_AGENT_NAME_CONFLICT.code });
    expect(await fs.readFile(path.join(projectRoot, '.claude', 'agents', 'reviewer-2.md'), 'utf-8')).toBe(existing);
  });

  // ---- #4 -----------------------------------------------------------------

  describe('#4 command create / copy / directory copy hard-block secrets on shared files', () => {
    it('create', async () => {
      await expect(
        harnessCommandService.createCommand({
          scope: 'project',
          projectSlug: 'a',
          relativePath: 'leak.md',
          body: `${SECRET}\n`,
        }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_SECRET_ON_SHARED.code });
      expect(existsSync(path.join(projectRoot, '.claude', 'commands', 'leak.md'))).toBe(false);
    });

    it('copy with acknowledgedSecret', async () => {
      await writeCommand(userRoot, 'leak.md', `${SECRET}\n`);
      await expect(
        harnessCommandService.copyCommand({
          sourceScope: 'user',
          sourceRelativePath: 'leak.md',
          targetScope: 'project',
          targetProjectSlug: 'a',
          onConflict: 'overwrite',
          acknowledgedSecret: true,
        }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_SECRET_ON_SHARED.code });
      expect(existsSync(path.join(projectRoot, '.claude', 'commands', 'leak.md'))).toBe(false);
    });

    it('directory copy with acknowledgedSecret writes nothing', async () => {
      await writeCommand(userRoot, 'grp/a-clean.md', 'clean\n');
      await writeCommand(userRoot, 'grp/b-leak.md', `${SECRET}\n`);
      await expect(
        harnessCommandService.copyDirectory({
          sourceScope: 'user',
          sourceDirectoryPath: 'grp',
          targetScope: 'project',
          targetProjectSlug: 'a',
          onConflict: 'overwrite-all',
          acknowledgedSecret: true,
        }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_SECRET_ON_SHARED.code });
      expect(existsSync(path.join(projectRoot, '.claude', 'commands', 'grp'))).toBe(false);
    });

    it('copy to the user scope (not git-tracked) still goes through after acknowledgement', async () => {
      await writeCommand(path.join(projectRoot, '.claude'), 'leak.md', `${SECRET}\n`);
      const res = await harnessCommandService.copyCommand({
        sourceScope: 'project',
        sourceProjectSlug: 'a',
        sourceRelativePath: 'leak.md',
        targetScope: 'user',
        onConflict: 'overwrite',
        acknowledgedSecret: true,
      });
      expect(res.skipped).toBe(false);
    });
  });

  // ---- #5 -----------------------------------------------------------------

  describe('#5 agent create / copy hard-block secrets on shared files', () => {
    it('create', async () => {
      await expect(
        harnessAgentService.createAgent({
          scope: 'project',
          projectSlug: 'a',
          name: 'leaky',
          frontmatter: { name: 'leaky', description: 'leaks', model: 'sonnet', color: 'blue' },
          body: `${SECRET}\n`,
        }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_SECRET_ON_SHARED.code });
      expect(existsSync(path.join(projectRoot, '.claude', 'agents', 'leaky.md'))).toBe(false);
    });

    it('copy with acknowledgedSecret', async () => {
      await writeAgent(userRoot, 'leaky', agentMd('leaky', '', `${SECRET}\n`));
      await expect(
        harnessAgentService.copyAgent({
          sourceScope: 'user',
          sourceName: 'leaky',
          targetScope: 'project',
          targetProjectSlug: 'a',
          onConflict: 'overwrite',
          acknowledgedSecret: true,
        }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_SECRET_ON_SHARED.code });
      expect(existsSync(path.join(projectRoot, '.claude', 'agents', 'leaky.md'))).toBe(false);
    });
  });

  // ---- #6 -----------------------------------------------------------------

  it('#6 agent copy keeps every frontmatter key and comment, only renaming', async () => {
    const extra = [
      '# reviewer restrictions',
      'tools: Read, Grep',
      'permissionMode: plan',
      'disallowedTools: Bash',
      '',
    ].join('\n');
    await writeAgent(userRoot, 'reviewer', agentMd('reviewer', extra));
    await harnessAgentService.copyAgent({
      sourceScope: 'user',
      sourceName: 'reviewer',
      targetScope: 'project',
      targetProjectSlug: 'a',
      targetName: 'reviewer-copy',
      onConflict: 'overwrite',
    });
    const copied = await fs.readFile(path.join(projectRoot, '.claude', 'agents', 'reviewer-copy.md'), 'utf-8');
    expect(copied).toContain('name: reviewer-copy');
    expect(copied).toContain('# reviewer restrictions');
    expect(copied).toContain('tools: Read, Grep');
    expect(copied).toContain('permissionMode: plan');
    expect(copied).toContain('disallowedTools: Bash');
    expect(copied).toContain('You review code.');
  });

  // ---- #7 -----------------------------------------------------------------

  it('#7 skill copy refuses a `..` source name', async () => {
    await fs.writeFile(path.join(userRoot, '.credentials.json'), '{"token":"x"}');
    await expect(
      harnessSkillService.copySkill({
        sourceScope: 'user',
        sourceName: '..',
        targetScope: 'project',
        targetProjectSlug: 'a',
        targetName: 'leak',
        onConflict: 'rename',
      }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PATH_DENIED.code });
    expect(existsSync(path.join(projectRoot, '.claude', 'skills', 'leak'))).toBe(false);
  });

  // ---- #8 -----------------------------------------------------------------

  describe('#8 read-modify-write never rewrites a truncated or binary read', () => {
    const big = 'x'.repeat(1024 * 1024 + 4096);

    it('patchStructured on a >1MB YAML keeps the tail', async () => {
      const file = path.join(userRoot, 'big.yaml');
      await fs.writeFile(file, `first: 1\nfiller: ${big}\nlast: kept\n`);
      await harnessService.patchStructured(
        { scope: 'user', relativePath: 'big.yaml' },
        { format: 'yaml', ops: [{ path: ['first'], value: 2 }] },
      );
      const after = await fs.readFile(file, 'utf-8');
      expect(after).toContain('first: 2');
      expect(after).toContain('last: kept');
    });

    it('skill frontmatter update on a >1MB SKILL.md keeps the body tail', async () => {
      await writeSkill(userRoot, 'huge', `${big}\nTAIL-MARKER\n`);
      await harnessSkillService.updateSkill(
        { scope: 'user', absoluteRoot: path.join(userRoot, 'skills', 'huge') },
        { frontmatter: { description: 'changed' } },
      );
      const after = await fs.readFile(path.join(userRoot, 'skills', 'huge', 'SKILL.md'), 'utf-8');
      expect(after).toContain('description: changed');
      expect(after).toContain('TAIL-MARKER');
    });

    it('agent frontmatter update on a >1MB file keeps the body tail', async () => {
      await writeAgent(userRoot, 'huge', agentMd('huge', '', `${big}\nTAIL-MARKER\n`));
      const loc = await resolveAgentSourceLocation({ scope: 'user', name: 'huge' });
      await harnessAgentService.updateAgent(loc, {
        frontmatter: { name: 'huge', description: 'changed', model: 'sonnet', color: 'blue' },
      });
      const after = await fs.readFile(path.join(userRoot, 'agents', 'huge.md'), 'utf-8');
      expect(after).toContain('description: changed');
      expect(after).toContain('TAIL-MARKER');
    });

    it('command frontmatter update on a binary-detected file is refused, file untouched', async () => {
      const content = `---\ndescription: d\n---\nbody\u0000with nul\n`;
      await writeCommand(userRoot, 'nul.md', content);
      await expect(
        harnessCommandService.updateCommand(
          { scope: 'user', absoluteFile: path.join(userRoot, 'commands', 'nul.md'), relativePath: 'nul.md', slashName: '/nul' },
          { frontmatter: { description: 'changed' } },
        ),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code });
      expect(await fs.readFile(path.join(userRoot, 'commands', 'nul.md'), 'utf-8')).toBe(content);
    });

    it('bundled-skill toggle refuses a binary (UTF-16) settings.json instead of recreating it', async () => {
      const bundledSrc = path.join(base, 'bundled');
      process.env.HAMMOC_BUNDLED_SKILLS_DIR = bundledSrc;
      try {
        await fs.mkdir(path.join(bundledSrc, 'bskill'), { recursive: true });
        await fs.writeFile(path.join(bundledSrc, 'bskill', 'SKILL.md'), '---\nname: bskill\ndescription: b\n---\nB\n');
        const utf16 = Buffer.from('{\n  "model": "opus"\n}\n', 'utf16le');
        await fs.writeFile(path.join(userRoot, 'settings.json'), utf16);
        await expect(
          harnessSkillService.toggleBundledSkill({ name: 'bskill', disabled: true }),
        ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code });
        expect((await fs.readFile(path.join(userRoot, 'settings.json'))).equals(utf16)).toBe(true);
      } finally {
        delete process.env.HAMMOC_BUNDLED_SKILLS_DIR;
      }
    });
  });

  // ---- #9 -----------------------------------------------------------------

  describe('#9 the mtime check and the write it guards are one unit', () => {
    it('two saves holding the same mtime: exactly one wins, the other is STALE_WRITE', async () => {
      const file = path.join(userRoot, 'race.md');
      await fs.writeFile(file, 'v0');
      const past = new Date(Date.now() - 60_000);
      await fs.utimes(file, past, past);
      const mtime = (await fs.stat(file)).mtime.toISOString();

      // Slow the first write down so the second request's check runs while
      // the first is still writing.
      const realWrite = fs.writeFile.bind(fs);
      let calls = 0;
      vi.spyOn(fs, 'writeFile').mockImplementation(async (...args: Parameters<typeof fs.writeFile>) => {
        calls += 1;
        if (calls === 1) await new Promise((r) => setTimeout(r, 50));
        return realWrite(...args);
      });

      const ref = { scope: 'user' as const, relativePath: 'race.md' };
      const results = await Promise.allSettled([
        harnessService.write(ref, { content: 'first', expectedMtime: mtime }),
        harnessService.write(ref, { content: 'second', expectedMtime: mtime }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(rejected?.reason).toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    });

    it('bundled-skill toggle does not overwrite a settings.json created after it read "absent"', async () => {
      const bundledSrc = path.join(base, 'bundled');
      process.env.HAMMOC_BUNDLED_SKILLS_DIR = bundledSrc;
      try {
        await fs.mkdir(path.join(bundledSrc, 'bskill'), { recursive: true });
        await fs.writeFile(path.join(bundledSrc, 'bskill', 'SKILL.md'), '---\nname: bskill\ndescription: b\n---\nB\n');
        const cliWritten = '{\n  "model": "opus"\n}\n';
        await fs.writeFile(path.join(userRoot, 'settings.json'), cliWritten);
        // The toggle's read observes the file as absent (it is created right after).
        const realRead = harnessService.read.bind(harnessService);
        vi.spyOn(harnessService, 'read').mockImplementationOnce(async () => {
          throw Object.assign(new Error('file not found'), { code: HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code });
        }).mockImplementation(realRead);
        await expect(
          harnessSkillService.toggleBundledSkill({ name: 'bskill', disabled: true }),
        ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
        expect(await fs.readFile(path.join(userRoot, 'settings.json'), 'utf-8')).toBe(cliWritten);
      } finally {
        delete process.env.HAMMOC_BUNDLED_SKILLS_DIR;
      }
    });
  });

  // ---- #11 ----------------------------------------------------------------

  it('#11 raw skill save rejects YAML the parser only recovered from', async () => {
    const dir = await writeSkill(userRoot, 'yamlish');
    const before = await fs.readFile(path.join(dir, 'SKILL.md'), 'utf-8');
    await expect(
      harnessSkillService.updateSkill(
        { scope: 'user', absoluteRoot: dir },
        { raw: '---\nname: hi\ndescription: hello\nfoo: [broken\n---\nBody\n' },
      ),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code });
    expect(await fs.readFile(path.join(dir, 'SKILL.md'), 'utf-8')).toBe(before);
  });

  // ---- #12 ----------------------------------------------------------------

  it('#12 same-name skill copy between two different projects is allowed', async () => {
    await writeSkill(path.join(projectRoot, '.claude'), 'deploy');
    const res = await harnessSkillService.copySkill({
      sourceScope: 'project',
      sourceProjectSlug: 'a',
      sourceName: 'deploy',
      targetScope: 'project',
      targetProjectSlug: 'b',
      targetName: 'deploy',
      onConflict: 'overwrite',
    });
    expect(res.success).toBe(true);
    expect(existsSync(path.join(projectRootB, '.claude', 'skills', 'deploy', 'SKILL.md'))).toBe(true);
  });

  // ---- #13 ----------------------------------------------------------------

  it('#13 frontmatter update without tools / toolsState keeps the tools restriction', async () => {
    await writeAgent(userRoot, 'limited', agentMd('limited', 'tools: Read, Grep\n'));
    const loc = await resolveAgentSourceLocation({ scope: 'user', name: 'limited' });
    const res = await harnessAgentService.updateAgent(loc, {
      frontmatter: { name: 'limited', description: 'new description', model: 'sonnet', color: 'blue' },
    });
    const after = await fs.readFile(path.join(userRoot, 'agents', 'limited.md'), 'utf-8');
    expect(after).toContain('description: new description');
    expect(after).toContain('tools: Read, Grep');
    expect(res.toolsState).toBe('populated');
  });

  // ---- #14 ----------------------------------------------------------------

  describe('#14 plugin manifest `agents` supplements the default folder', () => {
    async function installPlugin(manifestAgents: unknown): Promise<string> {
      const installPath = path.join(base, 'plugin');
      await fs.mkdir(path.join(installPath, '.claude-plugin'), { recursive: true });
      await fs.writeFile(
        path.join(installPath, '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name: 'sample', agents: manifestAgents }),
      );
      await writeAgent(installPath, 'default-one', agentMd('default-one'));
      await fs.mkdir(path.join(installPath, 'extra-agents'), { recursive: true });
      await fs.writeFile(path.join(installPath, 'extra-agents', 'extra-one.md'), agentMd('extra-one'));
      await fs.mkdir(path.join(userRoot, 'plugins'), { recursive: true });
      await fs.writeFile(
        path.join(userRoot, 'plugins', 'installed_plugins.json'),
        JSON.stringify({ version: 2, plugins: { [PLUGIN_KEY]: [{ scope: 'user', installPath }] } }),
      );
      return installPath;
    }

    it('a directory entry lists its files alongside the default agents/ folder', async () => {
      await installPlugin(['./extra-agents/']);
      const res = await harnessAgentService.listCards();
      const names = res.cards.filter((c) => c.scope === 'plugin').map((c) => c.name).sort();
      expect(names).toEqual(['default-one', 'extra-one']);
      expect(res.malformed.filter((m) => m.scope === 'plugin')).toEqual([]);
      const loc = await resolveAgentSourceLocation({ scope: 'plugin', pluginKey: PLUGIN_KEY, name: 'extra-one' });
      expect((await harnessAgentService.readAgent(loc)).frontmatter.name).toBe('extra-one');
    });

    it('a single string value is honoured', async () => {
      await installPlugin('./extra-agents/extra-one.md');
      const res = await harnessAgentService.listCards();
      const names = res.cards.filter((c) => c.scope === 'plugin').map((c) => c.name).sort();
      expect(names).toEqual(['default-one', 'extra-one']);
    });
  });

  // ---- verify v2 (RU-10.1.1.verify.v2.md) ----------------------------------

  describe('N1 skill overwrite merges over entries of the other kind', () => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';

    function copyUserFooToProject() {
      return harnessSkillService.copySkill({
        sourceScope: 'user',
        sourceName: 'foo',
        targetScope: 'project',
        targetProjectSlug: 'a',
        targetName: 'foo',
        onConflict: 'overwrite',
      });
    }

    it('folder ↔ file entries swap kinds instead of failing halfway', async () => {
      const src = await writeSkill(userRoot, 'foo', 'new body\n');
      await fs.mkdir(path.join(src, 'scripts'), { recursive: true });
      await fs.writeFile(path.join(src, 'scripts', 'run.sh'), 'run');
      await fs.writeFile(path.join(src, 'notes'), 'notes file');
      const target = await writeSkill(path.join(projectRoot, '.claude'), 'foo', 'old body\n');
      await fs.writeFile(path.join(target, 'scripts'), 'was a file');
      await fs.mkdir(path.join(target, 'notes'), { recursive: true });
      await fs.writeFile(path.join(target, 'notes', 'old.md'), 'old');

      await copyUserFooToProject();
      expect(await fs.readFile(path.join(target, 'SKILL.md'), 'utf-8')).toContain('new body');
      expect(await fs.readFile(path.join(target, 'scripts', 'run.sh'), 'utf-8')).toBe('run');
      expect(await fs.readFile(path.join(target, 'notes'), 'utf-8')).toBe('notes file');
    });

    it('a linked sub-folder is replaced as a link; what it points at is untouched', async () => {
      const src = await writeSkill(userRoot, 'foo', 'new body\n');
      await fs.mkdir(path.join(src, 'references'), { recursive: true });
      await fs.writeFile(path.join(src, 'references', 'new.md'), 'new');
      const target = await writeSkill(path.join(projectRoot, '.claude'), 'foo', 'old body\n');
      const outside = path.join(base, 'outside-refs');
      await fs.mkdir(outside, { recursive: true });
      await fs.writeFile(path.join(outside, 'own.md'), 'own');
      await fs.symlink(outside, path.join(target, 'references'), linkType);

      await copyUserFooToProject();
      expect((await fs.lstat(path.join(target, 'references'))).isDirectory()).toBe(true);
      expect(await fs.readFile(path.join(target, 'references', 'new.md'), 'utf-8')).toBe('new');
      expect(existsSync(path.join(target, 'references', 'own.md'))).toBe(false);
      expect(await fs.readdir(outside)).toEqual(['own.md']);
    });

    it('a project target skill folder that is a link out of the project is refused without writing through it', async () => {
      await writeSkill(userRoot, 'foo', 'new body\n');
      const outside = await writeSkill(path.join(base, 'outside'), 'foo', 'outside body\n');
      await fs.mkdir(path.join(projectRoot, '.claude', 'skills'), { recursive: true });
      await fs.symlink(outside, path.join(projectRoot, '.claude', 'skills', 'foo'), linkType);

      await expect(copyUserFooToProject()).rejects.toMatchObject({
        code: HARNESS_ERRORS.HARNESS_PATH_DENIED.code,
      });
      expect(await fs.readFile(path.join(outside, 'SKILL.md'), 'utf-8')).toContain('outside body');
    });

    // verify2 N1 (a) — owner decision 2026-10-27 (link policy ③).
    it('a project target skill folder linked inside the project is still refused, not written through', async () => {
      await writeSkill(userRoot, 'foo', 'new body\n');
      const inside = await writeSkill(path.join(projectRoot, 'shared'), 'foo', 'inside body\n');
      await fs.mkdir(path.join(projectRoot, '.claude', 'skills'), { recursive: true });
      await fs.symlink(inside, path.join(projectRoot, '.claude', 'skills', 'foo'), linkType);

      await expect(copyUserFooToProject()).rejects.toMatchObject({
        code: HARNESS_ERRORS.HARNESS_WRITE_ERROR.code,
      });
      expect(await fs.readFile(path.join(inside, 'SKILL.md'), 'utf-8')).toContain('inside body');
    });

    it('a user target skill folder that is a link is overwritten through the link, the link kept', async () => {
      await writeSkill(path.join(projectRoot, '.claude'), 'foo', 'new body\n');
      const dotfiles = await writeSkill(path.join(base, 'dotfiles'), 'foo', 'old body\n');
      await fs.writeFile(path.join(dotfiles, 'stale.md'), 'stale');
      await fs.mkdir(path.join(userRoot, 'skills'), { recursive: true });
      const link = path.join(userRoot, 'skills', 'foo');
      await fs.symlink(dotfiles, link, linkType);

      await harnessSkillService.copySkill({
        sourceScope: 'project',
        sourceProjectSlug: 'a',
        sourceName: 'foo',
        targetScope: 'user',
        targetName: 'foo',
        onConflict: 'overwrite',
      });
      expect((await fs.lstat(link)).isDirectory()).toBe(false);
      expect(await fs.readFile(path.join(dotfiles, 'SKILL.md'), 'utf-8')).toContain('new body');
      expect(existsSync(path.join(dotfiles, 'stale.md'))).toBe(false);
    });
  });

  // ---- #10 (owner decision 2026-10-27 — link policy ③) --------------------

  describe('#10 project-scope links that lead outside the project are not followed', () => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    let outside: string;

    beforeEach(async () => {
      outside = path.join(base, 'outside');
      await fs.mkdir(outside, { recursive: true });
      await fs.writeFile(path.join(outside, 'foo.md'), '---\ndescription: outside\n---\nkeep\n');
    });

    async function linkProject(rel: string, target: string): Promise<string> {
      const at = path.join(projectRoot, '.claude', ...rel.split('/'));
      await fs.mkdir(path.dirname(at), { recursive: true });
      await fs.symlink(target, at, linkType);
      return at;
    }

    it('generic read / write through a linked project folder are denied', async () => {
      await linkProject('commands/shared', outside);
      const ref = { scope: 'project' as const, projectSlug: 'a', relativePath: 'commands/shared/foo.md' };
      await expect(harnessService.read(ref)).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PATH_DENIED.code });
      await expect(harnessService.write(ref, { content: 'overwritten' })).rejects.toMatchObject({
        code: HARNESS_ERRORS.HARNESS_PATH_DENIED.code,
      });
      expect(await fs.readFile(path.join(outside, 'foo.md'), 'utf-8')).toContain('keep');
    });

    it('a dangling project link is resolved to where a write would land, and denied', async () => {
      const gone = path.join(base, 'gone');
      await linkProject('commands/gone', gone);
      await expect(
        harnessService.write(
          { scope: 'project', projectSlug: 'a', relativePath: 'commands/gone/new.md' },
          { content: 'x' },
        ),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PATH_DENIED.code });
      expect(existsSync(gone)).toBe(false);
    });

    it('command read / create / delete under a linked folder are denied and the outside file survives', async () => {
      await linkProject('commands/shared', outside);
      await expect(
        resolveCommandSourceLocation({ scope: 'project', projectSlug: 'a', relativePath: 'shared/foo.md' }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PATH_DENIED.code });
      await expect(
        harnessCommandService.createCommand({ scope: 'project', projectSlug: 'a', relativePath: 'shared/new.md' }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PATH_DENIED.code });
      await expect(
        harnessCommandService.deleteCommand({ scope: 'project', projectSlug: 'a', relativePath: 'shared/foo.md' }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PATH_DENIED.code });
      expect(await fs.readdir(outside)).toEqual(['foo.md']);
    });

    it('a commands / agents folder linked out of the project is not listed', async () => {
      await linkProject('commands', outside);
      await linkProject('agents', outside);
      await fs.writeFile(path.join(outside, 'bot.md'), agentMd('bot'));
      const commands = await harnessCommandService.listCards('a');
      expect(commands.cards.filter((c) => c.scope === 'project')).toEqual([]);
      const agents = await harnessAgentService.listCards('a');
      expect(agents.cards.filter((c) => c.scope === 'project')).toEqual([]);
      await expect(
        resolveAgentSourceLocation({ scope: 'project', projectSlug: 'a', name: 'bot' }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PATH_DENIED.code });
    });

    it('a project skill folder linked out of the project is neither listed, read, nor written', async () => {
      const skill = await writeSkill(outside, 'ext');
      await linkProject('skills/ext', skill);
      const list = await harnessSkillService.listCards('a');
      expect(list.cards.find((c) => c.name === 'ext')).toBeUndefined();
      await expect(
        resolveSkillSourceLocation({ scope: 'project', projectSlug: 'a', name: 'ext' }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PATH_DENIED.code });
      await expect(
        harnessService.write(
          { scope: 'project', projectSlug: 'a', relativePath: 'skills/ext/SKILL.md' },
          { content: 'overwritten' },
        ),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PATH_DENIED.code });
      expect(await fs.readFile(path.join(skill, 'SKILL.md'), 'utf-8')).toContain('name: ext');
    });

    it('a project skill bundle folder linked out of the project is left out of the detail view', async () => {
      const skillRoot = await writeSkill(path.join(projectRoot, '.claude'), 'foo');
      await fs.symlink(outside, path.join(skillRoot, 'references'), linkType);
      const source = await resolveSkillSourceLocation({ scope: 'project', projectSlug: 'a', name: 'foo' });
      const detail = await harnessSkillService.readSkill(source);
      expect(detail.bundleCounts.references).toBe(0);
      expect(detail.bundleEntries.filter((e) => e.relativePath.startsWith('references/'))).toEqual([]);
    });

    it('copying a project skill that holds a link out of the project is denied', async () => {
      const skillRoot = await writeSkill(path.join(projectRoot, '.claude'), 'foo');
      await fs.symlink(outside, path.join(skillRoot, 'references'), linkType);
      await expect(
        harnessSkillService.copySkill({
          sourceScope: 'project',
          sourceProjectSlug: 'a',
          sourceName: 'foo',
          targetScope: 'user',
          targetName: 'foo',
          onConflict: 'overwrite',
        }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PATH_DENIED.code });
      expect(existsSync(path.join(userRoot, 'skills', 'foo'))).toBe(false);
    });

    it('a link that stays inside the project is followed', async () => {
      const inside = path.join(projectRoot, 'shared-commands');
      await fs.mkdir(inside, { recursive: true });
      await fs.writeFile(path.join(inside, 'foo.md'), 'inside\n');
      await linkProject('commands/shared', inside);
      const res = await harnessService.read({ scope: 'project', projectSlug: 'a', relativePath: 'commands/shared/foo.md' });
      expect(res.content).toBe('inside\n');
    });

    it('a user-scope link is followed wherever it points (owner-managed)', async () => {
      await fs.mkdir(userRoot, { recursive: true });
      await fs.symlink(outside, path.join(userRoot, 'commands'), linkType);
      const res = await harnessService.read({ scope: 'user', relativePath: 'commands/foo.md' });
      expect(res.content).toContain('keep');
      await harnessService.write({ scope: 'user', relativePath: 'commands/foo.md' }, { content: 'edited\n' });
      expect(await fs.readFile(path.join(outside, 'foo.md'), 'utf-8')).toBe('edited\n');
    });
  });

  it('N2 a save landing during the full re-read of a >1MB file is STALE_WRITE, not overwritten', async () => {
    const file = path.join(userRoot, 'big.yaml');
    await fs.writeFile(file, `first: 1\nfiller: ${'x'.repeat(1024 * 1024 + 4096)}\nlast: kept\n`);
    const realReadFile = fs.readFile.bind(fs);
    const spy = vi.spyOn(fs, 'readFile').mockImplementation((async (p: unknown, opts?: unknown) => {
      const content = await realReadFile(p as string, opts as BufferEncoding);
      if (p === file) {
        // Another save completes right after the full text was read.
        await fs.writeFile(file, 'other: save\n');
        const later = new Date(Date.now() + 5000);
        await fs.utimes(file, later, later);
      }
      return content;
    }) as typeof fs.readFile);

    await expect(
      harnessService.patchStructured(
        { scope: 'user', relativePath: 'big.yaml' },
        { format: 'yaml', ops: [{ path: ['first'], value: 2 }] },
      ),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    spy.mockRestore();
    expect(await fs.readFile(file, 'utf-8')).toBe('other: save\n');
  });
});
