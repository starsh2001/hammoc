/**
 * Story BS-27: harnessOutputStyleService unit tests.
 *
 * User scope is redirected via HAMMOC_HARNESS_HOME_OVERRIDE; the project root
 * is a temp dir behind a mocked projectService. The SDK `query` is mocked so
 * the engine initialize response (success / failure / timeout) is fixed.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { HARNESS_ERRORS } from '@hammoc/shared';

const engine = vi.hoisted(() => ({
  mode: 'ok' as 'ok' | 'fail' | 'hang',
  outputStyle: 'default',
  available: ['default', 'Proactive', 'Concise', 'Explanatory', 'Learning'] as string[],
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(() => ({
    initializationResult: () => {
      if (engine.mode === 'fail') return Promise.reject(new Error('spawn failed'));
      if (engine.mode === 'hang') return new Promise(() => {});
      return Promise.resolve({ output_style: engine.outputStyle, available_output_styles: engine.available });
    },
    return: async () => undefined,
  })),
}));

// RU-02 v2 #7: every SDK query() names the bundled engine — a fixed path makes that observable.
vi.mock('../../utils/bundledBinaryModelSupport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/bundledBinaryModelSupport.js')>()),
  resolveBundledBinaryPath: () => '/bundled/claude',
}));

import { query } from '@anthropic-ai/claude-agent-sdk';
import { harnessOutputStyleService } from '../harnessOutputStyleService.js';
import { projectService } from '../projectService.js';

const SLUG = 'proj';
const MARKET = 'mkt';

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, 'utf-8');
}

function styleMd(fm: Record<string, unknown> | null, body = 'Style body'): string {
  if (!fm) return body;
  const lines = Object.entries(fm).map(([k, v]) => `${k}: ${String(v)}`);
  return `---\n${lines.join('\n')}\n---\n${body}\n`;
}

describe('harnessOutputStyleService', () => {
  let tmpHome: string;
  let tmpProject: string;

  async function installPlugin(name: string, files: Record<string, string>, opts: {
    manifest?: Record<string, unknown>;
    enabled?: boolean;
  } = {}): Promise<string> {
    const installPath = path.join(tmpHome, 'plugins', 'cache', MARKET, name, 'v1');
    await write(path.join(installPath, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, ...opts.manifest }));
    for (const [rel, content] of Object.entries(files)) {
      await write(path.join(installPath, rel), content);
    }
    const installedFile = path.join(tmpHome, 'plugins', 'installed_plugins.json');
    let installed: { version: number; plugins: Record<string, unknown[]> } = { version: 2, plugins: {} };
    try {
      installed = JSON.parse(await fs.readFile(installedFile, 'utf-8'));
    } catch { /* first plugin */ }
    installed.plugins[`${name}@${MARKET}`] = [{
      scope: 'user', installPath, version: 'v1', gitCommitSha: 'abc1234',
      installedAt: '2026-10-01T00:00:00Z', lastUpdated: '2026-10-01T00:00:00Z',
    }];
    await write(installedFile, JSON.stringify(installed));
    if (opts.enabled) {
      const settingsFile = path.join(tmpHome, 'settings.json');
      let settings: { enabledPlugins?: Record<string, boolean> } = {};
      try {
        settings = JSON.parse(await fs.readFile(settingsFile, 'utf-8'));
      } catch { /* none yet */ }
      settings.enabledPlugins = { ...settings.enabledPlugins, [`${name}@${MARKET}`]: true };
      await write(settingsFile, JSON.stringify(settings));
    }
    return installPath;
  }

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hos-user-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'hos-project-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
    engine.mode = 'ok';
    engine.outputStyle = 'default';
    engine.available = ['default', 'Proactive', 'Concise', 'Explanatory', 'Learning'];
    vi.mocked(query).mockClear();
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    vi.useRealTimers();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  // ---- enumeration (AC 2, 3, 4, 5) ----------------------------------------

  describe('list — card enumeration', () => {
    it('joins engine names with the four file sources and badges each card', async () => {
      await write(path.join(tmpHome, 'output-styles', 'terse.md'),
        styleMd({ name: 'Terse', description: 'short answers', 'keep-coding-instructions': true }));
      await write(path.join(tmpProject, '.claude', 'output-styles', 'review.md'), styleMd({ description: 'review mode' }));
      await installPlugin('teacher', { 'output-styles/socratic.md': styleMd({ name: 'Socratic' }) }, { enabled: true });
      engine.available = ['default', 'Proactive', 'Concise', 'teacher:Socratic', 'Terse', 'review', 'PolicyStyle'];

      const res = await harnessOutputStyleService.list(SLUG);

      const byName = new Map(res.cards.map((c) => [c.name, c]));
      // Built-in / other = engine names not matched by any scanned file (policy dir lands here too).
      expect(res.cards.filter((c) => c.source === 'builtin').map((c) => c.name))
        .toEqual(['default', 'Proactive', 'Concise', 'PolicyStyle']);
      expect(byName.get('Terse')).toMatchObject({ source: 'user', description: 'short answers', keepCodingInstructions: true });
      // No frontmatter name → file stem.
      expect(byName.get('review')).toMatchObject({ source: 'project', description: 'review mode', keepCodingInstructions: false });
      // Plugin styles are namespaced by the plugin name.
      expect(byName.get('teacher:Socratic')).toMatchObject({
        source: 'plugin', pluginName: 'teacher', pluginKey: `teacher@${MARKET}`, pluginEnabled: true,
      });
      expect(res.engine).toEqual({ ok: true, outputStyle: 'default', availableOutputStyles: engine.available });
    });

    it('falls back to the file name with a parse-failure flag on broken frontmatter', async () => {
      await write(path.join(tmpHome, 'output-styles', 'broken.md'), '---\nname: [unclosed\n---\nbody');
      await write(path.join(tmpHome, 'output-styles', 'plain.md'), 'no frontmatter at all');

      const res = await harnessOutputStyleService.list(SLUG);

      const broken = res.cards.find((c) => c.name === 'broken');
      expect(broken).toMatchObject({ source: 'user', parseFailed: true });
      expect(broken?.description).toBeUndefined();
      expect(res.cards.find((c) => c.name === 'plain')).toMatchObject({ parseFailed: false });
    });

    it('marks styles of a disabled plugin as pluginEnabled=false', async () => {
      await installPlugin('quiet', { 'output-styles/hush.md': styleMd({ name: 'Hush' }) }, { enabled: false });
      const res = await harnessOutputStyleService.list(SLUG);
      expect(res.cards.find((c) => c.name === 'quiet:Hush')).toMatchObject({ pluginEnabled: false });
    });

    it('lets a manifest outputStyles field replace the default dir (string file / array dir) and ignores escaping paths', async () => {
      await installPlugin('one', {
        'output-styles/ignored.md': styleMd({ name: 'Ignored' }),
        'styles/picked.md': styleMd({ name: 'Picked' }),
      }, { manifest: { outputStyles: './styles/picked.md' }, enabled: true });
      await installPlugin('two', {
        'extra/a.md': styleMd({ name: 'A' }),
        'extra/b.md': styleMd({ name: 'B' }),
      }, { manifest: { outputStyles: ['./extra/', '../../../../../escape'] }, enabled: true });
      await write(path.join(tmpHome, 'plugins', 'cache', 'escape', 'x.md'), styleMd({ name: 'Escaped' }));

      const res = await harnessOutputStyleService.list(SLUG);
      const pluginNames = res.cards.filter((c) => c.source === 'plugin').map((c) => c.name).sort();
      expect(pluginNames).toEqual(['one:Picked', 'two:A', 'two:B']);
    });

    it('marks a user style shadowed when a project style has the same name', async () => {
      await write(path.join(tmpHome, 'output-styles', 'dup.md'), styleMd({ name: 'Dup' }));
      await write(path.join(tmpProject, '.claude', 'output-styles', 'dup.md'), styleMd({ name: 'Dup' }));
      const res = await harnessOutputStyleService.list(SLUG);
      const dups = res.cards.filter((c) => c.name === 'Dup');
      expect(dups.find((c) => c.source === 'user')?.shadowed).toBe(true);
      expect(dups.find((c) => c.source === 'project')?.shadowed).toBe(false);
    });
  });

  // ---- configured / effective (AC 7, 12, 13) -------------------------------

  describe('list — configured and effective style', () => {
    it('reports the engine value and the highest-priority file that set it', async () => {
      await write(path.join(tmpHome, 'settings.json'), JSON.stringify({ outputStyle: 'Concise' }));
      await write(path.join(tmpProject, '.claude', 'settings.json'), JSON.stringify({ outputStyle: 'Learning' }));
      engine.outputStyle = 'Learning';

      const res = await harnessOutputStyleService.list(SLUG);

      expect(res.configured).toEqual({ value: 'Learning', target: 'project' });
      expect(res.effective).toBe('Learning');
      expect(res.unknownConfigured).toBe(false);
      expect(res.settings.map((s) => [s.target, s.value])).toEqual([
        ['local', undefined], ['project', 'Learning'], ['user', 'Concise'],
      ]);
      expect(res.settings[0].mtime).toBe('');
    });

    it('flags a value the engine does not know (case mismatch) and runs default', async () => {
      await write(path.join(tmpHome, 'settings.json'), JSON.stringify({ outputStyle: 'explanatory' }));
      engine.outputStyle = 'explanatory';
      const res = await harnessOutputStyleService.list(SLUG);
      expect(res.unknownConfigured).toBe(true);
      expect(res.effective).toBe('default');
    });

    it('lets an enabled force-for-plugin style override the configured value', async () => {
      await installPlugin('brand', { 'output-styles/voice.md': styleMd({ name: 'Voice', 'force-for-plugin': true }) }, { enabled: true });
      await installPlugin('off', { 'output-styles/loud.md': styleMd({ name: 'Loud', 'force-for-plugin': true }) }, { enabled: false });
      engine.outputStyle = 'Concise';
      engine.available = ['default', 'Concise', 'brand:Voice'];

      const res = await harnessOutputStyleService.list(SLUG);

      expect(res.forced).toEqual({ name: 'brand:Voice', pluginName: 'brand', pluginKey: `brand@${MARKET}` });
      expect(res.effective).toBe('brand:Voice');
      expect(res.configured.value).toBe('Concise');
    });

    it('falls back to settings-file priority and only the default built-in card when the engine fails', async () => {
      engine.mode = 'fail';
      await write(path.join(tmpHome, 'settings.json'), JSON.stringify({ outputStyle: 'Terse' }));
      await write(path.join(tmpProject, '.claude', 'settings.local.json'), '{\n "outputStyle": "Ghost" }');
      await write(path.join(tmpHome, 'output-styles', 'terse.md'), styleMd({ name: 'Terse' }));

      const res = await harnessOutputStyleService.list(SLUG);

      expect(res.engine).toEqual({ ok: false });
      expect(res.cards.filter((c) => c.source === 'builtin').map((c) => c.name)).toEqual(['default']);
      expect(res.configured).toEqual({ value: 'Ghost', target: 'local' });
      // Without the engine a value no card accounts for is unconfirmed, not unknown —
      // it may be a built-in style (RU-10.1.2 v2 #21).
      expect(res.unknownConfigured).toBe(false);
      expect(res.effective).toBe('Ghost');
    });

    it('RU-10.1.2 v2 #21: a built-in style value stands when the engine fails — not "unknown"', async () => {
      engine.mode = 'fail';
      await write(path.join(tmpProject, '.claude', 'settings.local.json'), JSON.stringify({ outputStyle: 'Concise' }));
      const res = await harnessOutputStyleService.list(SLUG);
      expect(res.engine).toEqual({ ok: false });
      expect(res.unknownConfigured).toBe(false);
      expect(res.effective).toBe('Concise');
      expect(res.configured).toEqual({ value: 'Concise', target: 'local' });
    });

    it('RU-10.1.2 v2 #21: the engine still judges a value it does not list as unknown; no setting is the default', async () => {
      await write(path.join(tmpProject, '.claude', 'settings.local.json'), JSON.stringify({ outputStyle: 'Ghost' }));
      engine.outputStyle = 'Ghost';
      const known = await harnessOutputStyleService.list(SLUG);
      expect(known.unknownConfigured).toBe(true);
      expect(known.effective).toBe('default');

      engine.mode = 'fail';
      await fs.rm(path.join(tmpProject, '.claude', 'settings.local.json'));
      const none = await harnessOutputStyleService.list(SLUG);
      expect(none).toMatchObject({ unknownConfigured: false, effective: 'default', configured: { value: 'default', target: null } });
    });

    it('treats an engine timeout as unavailable without failing the list', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      engine.mode = 'hang';
      const pending = harnessOutputStyleService.list(SLUG);
      while (vi.mocked(query).mock.calls.length === 0) {
        await new Promise((r) => setImmediate(r));
      }
      await vi.advanceTimersByTimeAsync(10_001);
      const res = await pending;
      expect(res.engine).toEqual({ ok: false });
      expect(res.configured).toEqual({ value: 'default', target: null });
    });

    it('shares one engine bootstrap between concurrent list calls (single-flight)', async () => {
      await Promise.all([harnessOutputStyleService.list(SLUG), harnessOutputStyleService.list(SLUG)]);
      expect(vi.mocked(query)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(query).mock.calls[0][0].options).toMatchObject({
        cwd: tmpProject,
        settingSources: ['user', 'project', 'local'],
        pathToClaudeCodeExecutable: '/bundled/claude',
      });
    });

    it("Story 62.2: readies the project's context-builder entry before the bootstrap engine loads it", async () => {
      const { contextBuilderService } = await import('../contextBuilderService.js');
      const prepare = vi.spyOn(contextBuilderService, 'prepareProject').mockResolvedValue();
      await harnessOutputStyleService.list(SLUG);
      expect(prepare).toHaveBeenCalledWith(tmpProject);
      expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(query).mock.invocationCallOrder[0]);
      prepare.mockRestore();
    });

    it('rejects an unknown project with ROOT_MISSING', async () => {
      vi.mocked(projectService.resolveOriginalPath).mockRejectedValueOnce(new Error('nope'));
      await expect(harnessOutputStyleService.list('ghost')).rejects.toMatchObject({
        code: HARNESS_ERRORS.HARNESS_ROOT_MISSING.code,
      });
    });
  });

  // ---- apply / clear (AC 8, 9, 10, 15, 17) --------------------------------

  describe('apply', () => {
    it('creates settings.local.json (and .claude/) when missing', async () => {
      const res = await harnessOutputStyleService.apply({ target: 'local', style: 'Concise', expectedMtime: '' }, SLUG);
      const written = JSON.parse(await fs.readFile(path.join(tmpProject, '.claude', 'settings.local.json'), 'utf-8'));
      expect(written).toEqual({ outputStyle: 'Concise' });
      expect(res.mtime).not.toBe('');
    });

    it('patches only outputStyle and preserves layout, key order and enabledPlugins (a commented file: v2 #18)', async () => {
      const file = path.join(tmpProject, '.claude', 'settings.json');
      await write(file, [
        '{',
        '  "enabledPlugins": { "a@m": true },',
        '  "hooks": { "Stop": [] }',
        '}',
        '',
      ].join('\n'));
      const { mtime } = await fs.stat(file).then((s) => ({ mtime: s.mtime.toISOString() }));

      await harnessOutputStyleService.apply({ target: 'project', style: 'teacher:Socratic', expectedMtime: mtime }, SLUG);

      const text = await fs.readFile(file, 'utf-8');
      expect(text).toContain('  "enabledPlugins": { "a@m": true },');
      expect(text.indexOf('enabledPlugins')).toBeLessThan(text.indexOf('hooks'));
      expect(text).toContain('"outputStyle": "teacher:Socratic"');
      expect(text).toContain('"a@m": true');
    });

    it('removes the key on clear and on applying the default style', async () => {
      const file = path.join(tmpHome, 'settings.json');
      await write(file, '{\n  "model": "opus",\n  "outputStyle": "Concise"\n}\n');
      await harnessOutputStyleService.apply({ target: 'user', style: null }, SLUG);
      expect(JSON.parse(await fs.readFile(file, 'utf-8'))).toEqual({ model: 'opus' });

      await write(file, '{\n  "outputStyle": "Concise"\n}\n');
      await harnessOutputStyleService.apply({ target: 'user', style: 'default' }, SLUG);
      expect(JSON.parse(await fs.readFile(file, 'utf-8'))).toEqual({});
    });

    it('does not create a file just to clear it', async () => {
      const res = await harnessOutputStyleService.apply({ target: 'local', style: null }, SLUG);
      expect(res.mtime).toBe('');
      await expect(fs.access(path.join(tmpProject, '.claude', 'settings.local.json'))).rejects.toBeTruthy();
    });

    it('rejects a stale expectedMtime with STALE_WRITE and leaves the file alone', async () => {
      const file = path.join(tmpHome, 'settings.json');
      await write(file, '{ "outputStyle": "Concise" }');
      await expect(harnessOutputStyleService.apply(
        { target: 'user', style: 'Learning', expectedMtime: '2000-01-01T00:00:00.000Z' }, SLUG,
      )).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
      expect(JSON.parse(await fs.readFile(file, 'utf-8'))).toEqual({ outputStyle: 'Concise' });
    });

    // RU-15.1 v2 #3: a same-tick external write on a coarse-mtime volume keeps the mtime.
    it('RU-15.1 v2 #3: refuses a same-mtime external write by the listed content version', async () => {
      const file = path.join(tmpHome, 'settings.json');
      await write(file, '{ "outputStyle": "Concise" }');
      const read = (await harnessOutputStyleService.list(SLUG)).settings.find((s) => s.target === 'user')!;
      expect(read.version).toMatch(/^\d+:[0-9a-f]{32}$/);
      const keptAt = new Date(read.mtime);
      await fs.writeFile(file, '{ "outputStyle": "Explanatory" }', 'utf-8');
      await fs.utimes(file, keptAt, keptAt); // the coarse clock shows the same tick
      expect((await fs.stat(file)).mtime.toISOString()).toBe(read.mtime);
      await expect(harnessOutputStyleService.apply(
        { target: 'user', style: 'Learning', expectedMtime: read.mtime, expectedVersion: read.version }, SLUG,
      )).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code, currentMtime: read.mtime, currentVersion: expect.any(String) });
      expect(JSON.parse(await fs.readFile(file, 'utf-8'))).toEqual({ outputStyle: 'Explanatory' });
    });

    it('treats a file created since the read (expected empty mtime) as stale', async () => {
      await write(path.join(tmpProject, '.claude', 'settings.local.json'), '{}');
      await expect(harnessOutputStyleService.apply({ target: 'local', style: 'Concise', expectedMtime: '' }, SLUG))
        .rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    });
  });
});
