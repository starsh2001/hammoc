/**
 * Story 65.6 — RU-10.1.1 v2 verify6 regression tests (#15–#20, new-17b,
 * new-19b). Each block fails on the pre-fix code.
 *
 * User scope is redirected via HAMMOC_HARNESS_HOME_OVERRIDE and project roots
 * via a `projectService.resolveOriginalPath` spy, so nothing touches the real
 * home directory. Folder links are junctions (no privilege needed on Windows);
 * a file link is simulated by reporting a regular file as a link entry, the
 * way `readdir({ withFileTypes: true })` reports one (lstat-based).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import type { Dirent } from 'fs';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { harnessCommandService, resolveCommandSourceLocation } from '../harnessCommandService.js';
import { harnessAgentService, resolveAgentSourceLocation } from '../harnessAgentService.js';
import { projectService } from '../projectService.js';
import { applyYamlFrontmatterPatch } from '../utils/applyYamlFrontmatterPatch.js';
import { applyJsoncPatch, applyYamlPatch } from '../../utils/structuredEditor.js';

const LONG = 'Reviews pull requests for correctness, style and missing tests, then writes a short summary for the author';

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

describe('RU-10.1.1 v2 verify6 regressions', () => {
  let base: string;
  let userRoot: string;
  let projectRoot: string;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1011v6-'));
    userRoot = path.join(base, 'home', '.claude');
    projectRoot = path.join(base, 'proj');
    await fs.mkdir(userRoot, { recursive: true });
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    process.env.HAMMOC_HOME_OVERRIDE = path.join(base, 'home');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_HOME_OVERRIDE;
    vi.restoreAllMocks();
    // Junctions first, so removing the tree never follows one out of it.
    for (const link of [
      path.join(userRoot, 'commands', 'jdir'),
      path.join(userRoot, 'commands', 'loop'),
      path.join(projectRoot, '.claude', 'commands', 'out-dir'),
      path.join(projectRoot, '.claude', 'commands', 'in-dir'),
    ]) {
      await fs.unlink(link).catch(() => undefined);
    }
    await fs.rm(base, { recursive: true, force: true });
  });

  // ---- #15 ----------------------------------------------------------------

  describe('#15 a command save that leaves a broken frontmatter is refused', () => {
    const userCmd = (rel: string) => resolveCommandSourceLocation({ scope: 'user', relativePath: rel });

    it('raw with unterminated YAML → HARNESS_PARSE_ERROR, file untouched', async () => {
      const file = path.join(userRoot, 'commands', 'c15.md');
      await write(file, '---\ndescription: ok\n---\nbody\n');
      await expect(
        harnessCommandService.updateCommand(await userCmd('c15.md'), {
          raw: '---\ndescription: "unterminated\nfoo: [a, b\n---\nbody text',
        }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code });
      expect(await fs.readFile(file, 'utf-8')).toBe('---\ndescription: ok\n---\nbody\n');
    });

    it('raw with a non-mapping frontmatter → HARNESS_PARSE_ERROR', async () => {
      await write(path.join(userRoot, 'commands', 'c15m.md'), '---\ndescription: ok\n---\nbody\n');
      await expect(
        harnessCommandService.updateCommand(await userCmd('c15m.md'), { raw: '---\njust text\n---\nbody' }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code });
    });

    it('a body saved into a file with no frontmatter cannot open a broken block', async () => {
      const file = path.join(userRoot, 'commands', 'c15b.md');
      await write(file, 'plain body\n');
      await expect(
        harnessCommandService.updateCommand(await userCmd('c15b.md'), { body: '---\nfoo: [a\n---\nrest' }),
      ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code });
      expect(await fs.readFile(file, 'utf-8')).toBe('plain body\n');
    });

    it('valid raw and plain bodies still save', async () => {
      await write(path.join(userRoot, 'commands', 'ok.md'), 'plain\n');
      await harnessCommandService.updateCommand(await userCmd('ok.md'), { raw: '---\ndescription: fine\n---\nbody' });
      await harnessCommandService.updateCommand(await userCmd('ok.md'), { raw: 'no frontmatter at all' });
      const list = await harnessCommandService.listCards();
      expect(list.cards.map((c) => c.relativePath)).toContain('ok.md');
    });
  });

  // ---- #16 ----------------------------------------------------------------

  describe('#16 linked commands and agents are listed', () => {
    it('a folder link under ~/.claude/commands lists its commands', async () => {
      const outside = path.join(base, 'dotfiles', 'cmds');
      await write(path.join(outside, 'indir.md'), '---\ndescription: linked\n---\nbody\n');
      await fs.mkdir(path.join(userRoot, 'commands'), { recursive: true });
      await fs.symlink(outside, path.join(userRoot, 'commands', 'jdir'), 'junction');
      const list = await harnessCommandService.listCards();
      expect(list.cards.map((c) => c.relativePath)).toContain('jdir/indir.md');
    });

    it('a folder link back to an ancestor ends the walk without duplicates', async () => {
      await write(path.join(userRoot, 'commands', 'top.md'), 'top\n');
      await fs.symlink(path.join(userRoot, 'commands'), path.join(userRoot, 'commands', 'loop'), 'junction');
      const list = await harnessCommandService.listCards();
      expect(list.cards.filter((c) => c.scope === 'user').map((c) => c.relativePath)).toEqual(['top.md']);
    });

    it('project: a link inside the project is listed, one leading out of it is not', async () => {
      const inside = path.join(projectRoot, 'shared-cmds');
      await write(path.join(inside, 'in.md'), 'in\n');
      const outside = path.join(base, 'elsewhere');
      await write(path.join(outside, 'out.md'), 'out\n');
      const cmds = path.join(projectRoot, '.claude', 'commands');
      await fs.mkdir(cmds, { recursive: true });
      await fs.symlink(inside, path.join(cmds, 'in-dir'), 'junction');
      await fs.symlink(outside, path.join(cmds, 'out-dir'), 'junction');
      const list = await harnessCommandService.listCards('p');
      const rels = list.cards.filter((c) => c.scope === 'project').map((c) => c.relativePath);
      expect(rels).toContain('in-dir/in.md');
      expect(rels).not.toContain('out-dir/out.md');
    });

    it('a linked agent file (a link entry leading to a file) gets a card', async () => {
      const agentsDir = path.join(userRoot, 'agents');
      await write(
        path.join(agentsDir, 'linked.md'),
        '---\nname: linked\ndescription: d\nmodel: sonnet\ncolor: blue\n---\nbody\n',
      );
      const realReaddir = fs.readdir.bind(fs);
      vi.spyOn(fs, 'readdir').mockImplementation((async (p: string, opts?: unknown) => {
        const entries = (await realReaddir(p, opts as never)) as unknown as Dirent[];
        if (path.resolve(String(p)) !== path.resolve(agentsDir)) return entries;
        return entries.map((e) =>
          e.name === 'linked.md'
            ? Object.assign(Object.create(Object.getPrototypeOf(e)), e, {
                isFile: () => false,
                isDirectory: () => false,
                isSymbolicLink: () => true,
              })
            : e,
        );
      }) as never);
      const list = await harnessAgentService.listCards();
      expect(list.cards.map((c) => c.name)).toContain('linked');
    });
  });

  // ---- #17 ----------------------------------------------------------------

  describe('#17 a key edit keeps every other pair byte-for-byte', () => {
    const src = [
      '---',
      'name: a',
      '# keep',
      'tools: [Read, Grep]',
      'other: [ x, y ]',
      `description: "${LONG}"`,
      `plain: ${LONG}`,
      'm: {a: 1}',
      '---',
      'body',
      '',
    ].join('\n');

    it('frontmatter patch (agent copy, command Form, bundle rename): only the edited line changes', () => {
      const out = applyYamlFrontmatterPatch(src, { name: 'b' });
      expect(changedLines(src, out)).toEqual(['name: b']);
    });

    it('structured YAML patch (BMad core-config): only the edited line changes, nested too', () => {
      const yaml = `a: 1\nlist: [p, q]\nlong: "${LONG}"\nnest:\n  x: 1\n  ys: [ 1, 2 ]\n`;
      expect(changedLines(yaml, applyYamlPatch(yaml, [{ path: ['a'], value: 2 }]))).toEqual(['a: 2']);
      expect(changedLines(yaml, applyYamlPatch(yaml, [{ path: ['nest', 'x'], value: 3 }]))).toEqual(['  x: 3']);
    });

    it('inserting and deleting keys leaves the other lines alone (CRLF kept)', () => {
      const crlf = `a: 1\r\nlist: [p, q]\r\nnest:\r\n  x: 1\r\n`;
      const added = applyYamlPatch(crlf, [{ path: ['nest', 'y'], value: [1, 2] }]);
      expect(added).toBe(`a: 1\r\nlist: [p, q]\r\nnest:\r\n  x: 1\r\n  y:\r\n    - 1\r\n    - 2\r\n`);
      const removed = applyYamlPatch(crlf, [{ path: ['a'], value: undefined }]);
      expect(removed).toBe(`list: [p, q]\r\nnest:\r\n  x: 1\r\n`);
      const fresh = applyYamlPatch('', [{ path: ['k'], value: 'v' }]);
      expect(fresh).toBe('k: v\n');
    });

    it('an agent copy differs from its source only in the name line', async () => {
      const agent = [
        '---',
        'name: reviewer',
        `description: "${LONG}"`,
        'model: sonnet',
        'color: blue',
        'tools: [Read, Grep]',
        '---',
        'body',
        '',
      ].join('\n');
      await write(path.join(userRoot, 'agents', 'reviewer.md'), agent);
      await harnessAgentService.copyAgent({
        sourceScope: 'user',
        sourceName: 'reviewer',
        targetScope: 'user',
        targetName: 'reviewer-two',
        onConflict: 'overwrite',
      });
      const copied = await fs.readFile(path.join(userRoot, 'agents', 'reviewer-two.md'), 'utf-8');
      expect(changedLines(agent, copied)).toEqual(['name: reviewer-two']);
    });
  });

  // ---- new-17b ------------------------------------------------------------

  describe('new-17b an agent Form save keeps a same-value flow `tools` list', () => {
    it('changing only the model leaves `tools: [Read, Grep]` and the long description as written', async () => {
      const agent = [
        '---',
        'name: rev',
        `description: "${LONG}"`,
        'model: sonnet',
        'color: blue',
        'tools: [Read, Grep]',
        '---',
        'body',
        '',
      ].join('\n');
      await write(path.join(userRoot, 'agents', 'rev.md'), agent);
      const loc = await resolveAgentSourceLocation({ scope: 'user', name: 'rev' });
      await harnessAgentService.updateAgent(loc, {
        frontmatter: { name: 'rev', description: LONG, model: 'opus', color: 'blue', tools: ['Read', 'Grep'] },
        toolsState: 'populated',
      });
      const after = await fs.readFile(path.join(userRoot, 'agents', 'rev.md'), 'utf-8');
      expect(changedLines(agent, after)).toEqual(['model: opus']);
    });

    it('a changed flow `tools` list stays a flow list', async () => {
      const agent = '---\nname: rev\ndescription: d\nmodel: sonnet\ncolor: blue\ntools: [Read, Grep]\n---\nbody\n';
      await write(path.join(userRoot, 'agents', 'rev.md'), agent);
      const loc = await resolveAgentSourceLocation({ scope: 'user', name: 'rev' });
      await harnessAgentService.updateAgent(loc, {
        frontmatter: { name: 'rev', description: 'd', model: 'sonnet', color: 'blue', tools: ['Read', 'Grep', 'Bash'] },
        toolsState: 'populated',
      });
      const after = await fs.readFile(path.join(userRoot, 'agents', 'rev.md'), 'utf-8');
      expect(changedLines(agent, after)).toEqual(['tools: [Read, Grep, Bash]']);
    });
  });

  // ---- #18 ----------------------------------------------------------------

  describe('#18 the palette count leaves out commands of a plugin that is off', () => {
    it('two commands of an off plugin + one of an on plugin → three cards, count 1', async () => {
      const off = path.join(base, 'plugins', 'off');
      const on = path.join(base, 'plugins', 'on');
      await write(path.join(off, 'commands', 'o1.md'), 'o1\n');
      await write(path.join(off, 'commands', 'o2.md'), 'o2\n');
      await write(path.join(on, 'commands', 'n1.md'), 'n1\n');
      await write(
        path.join(userRoot, 'plugins', 'installed_plugins.json'),
        JSON.stringify({ version: 2, plugins: { 'off@m': [{ scope: 'user', installPath: off }], 'on@m': [{ scope: 'user', installPath: on }] } }),
      );
      await write(path.join(userRoot, 'settings.json'), JSON.stringify({ enabledPlugins: { 'off@m': false, 'on@m': true } }));
      const list = await harnessCommandService.listCards();
      expect(list.cards.filter((c) => c.scope === 'plugin')).toHaveLength(3);
      expect(list.paletteVisibleCount).toBe(1);
    });
  });

  // ---- #19 ----------------------------------------------------------------

  describe('#19 agent files the engine takes get cards', () => {
    it('no model/color, `model: fable`, a full model ID and a free color all list as cards', async () => {
      const dir = path.join(userRoot, 'agents');
      await write(path.join(dir, 'nomodel.md'), '---\nname: nomodel\ndescription: d\n---\nbody\n');
      await write(path.join(dir, 'fable.md'), '---\nname: fable\ndescription: d\nmodel: fable\ncolor: blue\n---\nbody\n');
      await write(path.join(dir, 'fullid.md'), '---\nname: fullid\ndescription: d\nmodel: claude-opus-5-5\ncolor: orange\n---\nbody\n');
      await write(path.join(dir, 'badmodel.md'), '---\nname: badmodel\ndescription: d\nmodel: 123\n---\nbody\n');
      const list = await harnessAgentService.listCards();
      const byName = new Map(list.cards.map((c) => [c.name, c]));
      expect(byName.get('nomodel')?.model).toBeUndefined();
      expect(byName.get('nomodel')?.color).toBeUndefined();
      expect(byName.get('fable')?.model).toBe('fable');
      expect(byName.get('fullid')).toMatchObject({ model: 'claude-opus-5-5', color: 'orange' });
      expect(list.malformed.map((m) => m.reason)).toEqual(['invalid-model']);
    });

    it('a description-only save of such a file writes no model/color lines', async () => {
      const agent = '---\nname: nomodel\ndescription: old\n---\nbody\n';
      await write(path.join(userRoot, 'agents', 'nomodel.md'), agent);
      const loc = await resolveAgentSourceLocation({ scope: 'user', name: 'nomodel' });
      await harnessAgentService.updateAgent(loc, { frontmatter: { name: 'nomodel', description: 'new' } });
      expect(await fs.readFile(path.join(userRoot, 'agents', 'nomodel.md'), 'utf-8')).toBe(
        '---\nname: nomodel\ndescription: new\n---\nbody\n',
      );
    });
  });

  // ---- new-19b ------------------------------------------------------------

  describe('new-19b a command Form save keeps a model outside the four aliases and a listed allowed-tools', () => {
    it('description-only Form save → `model` and `allowed-tools` lines stay as written', async () => {
      const cmd = '---\ndescription: old\nmodel: claude-opus-5-5\nallowed-tools: [Bash(git status:*), Read]\n---\nbody\n';
      await write(path.join(userRoot, 'commands', 'c.md'), cmd);
      const loc = await resolveCommandSourceLocation({ scope: 'user', relativePath: 'c.md' });
      const read = await harnessCommandService.readCommand(loc);
      expect(read.frontmatter).toEqual({
        description: 'old',
        model: 'claude-opus-5-5',
        'allowed-tools': 'Bash(git status:*), Read',
      });
      await harnessCommandService.updateCommand(loc, {
        frontmatter: { ...read.frontmatter, description: 'new' },
        body: read.body,
      });
      const after = await fs.readFile(path.join(userRoot, 'commands', 'c.md'), 'utf-8');
      expect(changedLines(cmd, after)).toEqual(['description: new']);
    });

    it('`model: fable` round-trips through a Form save', async () => {
      const cmd = '---\ndescription: old\nmodel: fable\n---\nbody\n';
      await write(path.join(userRoot, 'commands', 'f.md'), cmd);
      const loc = await resolveCommandSourceLocation({ scope: 'user', relativePath: 'f.md' });
      const read = await harnessCommandService.readCommand(loc);
      await harnessCommandService.updateCommand(loc, { frontmatter: { ...read.frontmatter, description: 'new' } });
      expect(await fs.readFile(path.join(userRoot, 'commands', 'f.md'), 'utf-8')).toBe(
        '---\ndescription: new\nmodel: fable\n---\nbody\n',
      );
    });
  });

  // ---- #20 ----------------------------------------------------------------

  describe('#20 a JSONC edit does not re-format its neighbours', () => {
    const settings = [
      '{',
      '  // keep me',
      '  "permissions": { "allow": ["Bash(ls)"] },',
      '  "outputStyle": "Concise",',
      '  "hooks": { "SessionStart": [ { "hooks": [ { "type": "command", "command": "a" } ] } ] }',
      '}',
      '',
    ].join('\n');

    it('deleting a key keeps the one-line neighbours', () => {
      const out = applyJsoncPatch(settings, [{ path: ['outputStyle'], value: undefined }]);
      expect(out).toBe(settings.replace('  "outputStyle": "Concise",\n', ''));
    });

    it('appending a hook group keeps the existing group as written', () => {
      const out = applyJsoncPatch(settings, [
        { path: ['hooks', 'SessionStart', -1], value: { hooks: [{ type: 'command', command: 'b' }] } },
      ]);
      expect(out).toContain('"hooks": { "SessionStart": [ { "hooks": [ { "type": "command", "command": "a" } ] },');
      expect(out).toContain('  "permissions": { "allow": ["Bash(ls)"] },\n');
      expect(JSON.parse(out.replace('// keep me', '')).hooks.SessionStart).toHaveLength(2);
    });

    it('removing the last element of a one-line array leaves valid JSON', () => {
      // Kept on one line now, a compact file meets `jsonc-parser`'s last-element removal.
      expect(applyJsoncPatch('[1, 2, 3]', [{ path: [2], value: undefined }])).toBe('[1, 2]');
      const compact = '{"hooks":{"SessionStart":[{"hooks":[{"command":"a"}]},{"hooks":[{"command":"b"}]}]}}';
      const out = applyJsoncPatch(compact, [{ path: ['hooks', 'SessionStart', 1], value: undefined }]);
      expect(JSON.parse(out)).toEqual({ hooks: { SessionStart: [{ hooks: [{ command: 'a' }] }] } });
      expect(applyJsoncPatch('{\n  "a": [\n    1,\n    2\n  ]\n}', [{ path: ['a', 1], value: undefined }])).toBe(
        '{\n  "a": [\n    1\n  ]\n}',
      );
    });

    it('adding a new key keeps the lines before it; an empty object is filled readably; CRLF stays', () => {
      const out = applyJsoncPatch(settings, [{ path: ['newKey'], value: { a: 1 } }]);
      expect(out.split('\n').slice(0, 5)).toEqual(settings.split('\n').slice(0, 5).map((l, i) => (i === 4 ? `${l},` : l)));
      expect(applyJsoncPatch('{}', [{ path: ['k'], value: { a: 1 } }])).toBe('{\n  "k": {\n    "a": 1\n  }\n}');
      const crlf = settings.replace(/\n/g, '\r\n');
      const crlfOut = applyJsoncPatch(crlf, [{ path: ['outputStyle'], value: undefined }]);
      expect(crlfOut).toBe(crlf.replace('  "outputStyle": "Concise",\r\n', ''));
    });
  });
});
