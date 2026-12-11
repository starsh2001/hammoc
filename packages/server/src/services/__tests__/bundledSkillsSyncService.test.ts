/**
 * Story 40.6: bundledSkillsSyncService unit tests.
 *
 * Deterministic — the destination side (plugin bundle, catalog, settings.json)
 * is redirected via HAMMOC_HARNESS_HOME_OVERRIDE and the source side via
 * HAMMOC_BUNDLED_SKILLS_DIR, so neither the real ~/.claude nor the shipped
 * packages/bundled-skills/ is ever touched. Fixture skills stand in for the
 * real content that lands in Story 40.7.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import { fileURLToPath } from 'node:url';
import { HAMMOC_PLUGIN_KEY } from '@hammoc/shared';
import { bundledSkillsSyncService } from '../bundledSkillsSyncService.js';
import { hammocMcpService } from '../hammocMcpService.js';
import { harnessService } from '../harnessService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Same file the service reads (src/services/__tests__ → repo root is 5 up).
const ROOT_PKG = JSON.parse(
  readFileSync(path.resolve(__dirname, '..', '..', '..', '..', '..', 'package.json'), 'utf8'),
) as { version: string };

async function makeSkill(sourceDir: string, name: string, marker = ''): Promise<void> {
  const dir = path.join(sourceDir, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: fixture skill ${name}\n---\nBody.${marker}\n`,
    'utf8',
  );
}

describe('bundledSkillsSyncService', () => {
  let tmpHome: string;
  let tmpSource: string;

  const pluginRoot = () => path.join(tmpHome, 'plugins', 'hammoc');
  const skillsDest = () => path.join(pluginRoot(), 'skills');
  const versionFile = () => path.join(pluginRoot(), '.skills-version');
  const catalogPath = () => path.join(tmpHome, 'plugins', 'installed_plugins.json');
  const settingsPath = () => path.join(tmpHome, 'settings.json');
  const manifestPath = () => path.join(pluginRoot(), '.claude-plugin', 'plugin.json');
  const legacyMarketplaceRoot = () => path.join(tmpHome, 'plugins', 'marketplaces', 'hammoc');
  const marketplaceJsonPath = () => path.join(pluginRoot(), '.claude-plugin', 'marketplace.json');
  const knownMarketplacesPath = () => path.join(tmpHome, 'plugins', 'known_marketplaces.json');

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'bundled-skills-home-'));
    tmpSource = await fs.mkdtemp(path.join(os.tmpdir(), 'bundled-skills-src-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
    process.env.HAMMOC_BUNDLED_SKILLS_DIR = tmpSource;
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    delete process.env.HAMMOC_HOME_OVERRIDE;
    delete process.env.HAMMOC_BUNDLED_SKILLS_DIR;
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpSource, { recursive: true, force: true });
  });

  // ---- syncBundledSkills (Task 2 / AC2) ----------------------------------

  describe('syncBundledSkills', () => {
    it('deploys fixture skills on first sync and writes the version file', async () => {
      await makeSkill(tmpSource, 'beta');
      await makeSkill(tmpSource, 'alpha');

      const names = await bundledSkillsSyncService.syncBundledSkills();

      expect(names).toEqual(['alpha', 'beta']); // sorted
      expect(existsSync(path.join(skillsDest(), 'alpha', 'SKILL.md'))).toBe(true);
      expect(existsSync(path.join(skillsDest(), 'beta', 'SKILL.md'))).toBe(true);
      // Desired-state signature = <version>|off:<disabled names>
      expect((await fs.readFile(versionFile(), 'utf8')).trim()).toBe(`${ROOT_PKG.version}|off:`);
    });

    it('ignores source subdirectories without SKILL.md', async () => {
      await makeSkill(tmpSource, 'real');
      await fs.mkdir(path.join(tmpSource, 'not-a-skill'), { recursive: true });
      await fs.writeFile(path.join(tmpSource, 'README.md'), 'docs', 'utf8');

      const names = await bundledSkillsSyncService.syncBundledSkills();

      expect(names).toEqual(['real']);
      expect(existsSync(path.join(skillsDest(), 'not-a-skill'))).toBe(false);
      expect(existsSync(path.join(skillsDest(), 'README.md'))).toBe(false);
    });

    it('skips when the version matches and all skills are present', async () => {
      await makeSkill(tmpSource, 'alpha');
      await bundledSkillsSyncService.syncBundledSkills();

      // A local edit at the destination survives a skip (no recopy).
      const deployed = path.join(skillsDest(), 'alpha', 'SKILL.md');
      await fs.writeFile(deployed, 'locally-edited', 'utf8');

      const names = await bundledSkillsSyncService.syncBundledSkills();

      expect(names).toEqual(['alpha']);
      expect(await fs.readFile(deployed, 'utf8')).toBe('locally-edited');
    });

    it('resyncs when the version file is stale (destination edits restored)', async () => {
      await makeSkill(tmpSource, 'alpha');
      await bundledSkillsSyncService.syncBundledSkills();

      const deployed = path.join(skillsDest(), 'alpha', 'SKILL.md');
      await fs.writeFile(deployed, 'locally-edited', 'utf8');
      await fs.writeFile(versionFile(), '0.0.0-stale', 'utf8');

      const names = await bundledSkillsSyncService.syncBundledSkills();

      expect(names).toEqual(['alpha']);
      expect(await fs.readFile(deployed, 'utf8')).toContain('fixture skill alpha');
      expect((await fs.readFile(versionFile(), 'utf8')).trim()).toBe(`${ROOT_PKG.version}|off:`);
    });

    it('겹쳐 부른 sync 는 직렬 체인이 최신 비활성 집합으로 수렴시킨다 (RU-05 #6 — 2차 검증 재작성)', async () => {
      await makeSkill(tmpSource, 'alpha');
      await makeSkill(tmpSource, 'beta');
      // Park run 1 right AFTER its desired-state read — the exact
      // interleaving point of the original defect (a run deploying with a
      // stale set while the world changed).
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
      let runsStarted = 0;
      bundledSkillsSyncService.setSyncTestGate(() => {
        runsStarted++;
        return runsStarted === 1 ? gate : Promise.resolve();
      });
      try {
        const p1 = bundledSkillsSyncService.syncBundledSkills();
        const gateReached = await (async () => {
          const start = Date.now();
          while (runsStarted < 1 && Date.now() - start < 5000) await new Promise((r) => setTimeout(r, 10));
          return runsStarted >= 1;
        })();
        expect(gateReached).toBe(true);

        // While run 1 is parked: the user disables alpha, and a second sync fires.
        await fs.mkdir(tmpHome, { recursive: true });
        await fs.writeFile(settingsPath(), JSON.stringify({ skillOverrides: { 'hammoc:alpha': 'off' } }), 'utf8');
        const p2 = bundledSkillsSyncService.syncBundledSkills();

        // THE serialization property: run 2 must not have started while run 1
        // is parked. Unserialized, run 2 completes here (removing alpha) and
        // run 1 later re-deploys it with a stale `off:` signature.
        await new Promise((r) => setTimeout(r, 150));
        expect(runsStarted).toBe(1);

        releaseGate();
        const [first, second] = await Promise.all([p1, p2]);
        expect(first).toEqual(['alpha', 'beta']); // run 1 finished with ITS (pre-toggle) set
        expect(second).toEqual(['beta']);         // run 2 re-read the new set at ITS start
        expect(existsSync(path.join(skillsDest(), 'alpha', 'SKILL.md'))).toBe(false);
        expect((await fs.readFile(versionFile(), 'utf8')).trim()).toBe(`${ROOT_PKG.version}|off:alpha`);
      } finally {
        bundledSkillsSyncService.setSyncTestGate(null);
      }
    });

    it('원자 쓰기 실패 시 임시 파일을 남기지 않는다 (검증 라운드 신규-1)', async () => {
      // Force the rename to fail: the destination is an existing DIRECTORY
      // (EPERM on Windows / EISDIR on POSIX). The helper must remove its temp
      // file and rethrow — the CLI-owned directory stays clean.
      const target = path.join(tmpHome, 'plugins', 'installed_plugins.json');
      await fs.mkdir(target, { recursive: true });
      await expect(
        bundledSkillsSyncService.writeFileAtomic(target, '{"version":2,"plugins":{}}\n'),
      ).rejects.toBeTruthy();
      const leftovers = (await fs.readdir(path.join(tmpHome, 'plugins'))).filter((f) =>
        f.includes('.tmp'),
      );
      expect(leftovers).toEqual([]);
    });

    it('restores a deleted skill directory even when the version matches', async () => {
      await makeSkill(tmpSource, 'alpha');
      await makeSkill(tmpSource, 'beta');
      await bundledSkillsSyncService.syncBundledSkills();

      await fs.rm(path.join(skillsDest(), 'alpha'), { recursive: true, force: true });

      const names = await bundledSkillsSyncService.syncBundledSkills();

      expect(names).toEqual(['alpha', 'beta']);
      expect(existsSync(path.join(skillsDest(), 'alpha', 'SKILL.md'))).toBe(true);
    });

    it('rm scope: never touches .claude-plugin/ or other plugin-root artifacts', async () => {
      await makeSkill(tmpSource, 'alpha');
      // Pre-existing plugin-root content (40.1 manifest + a stray file) plus a
      // stale skills dir to guarantee the resync's rm actually runs.
      await fs.mkdir(path.join(pluginRoot(), '.claude-plugin'), { recursive: true });
      await fs.writeFile(path.join(pluginRoot(), '.claude-plugin', 'plugin.json'), '{"name":"hammoc"}', 'utf8');
      await fs.writeFile(path.join(pluginRoot(), 'stray.txt'), 'keep me', 'utf8');
      await fs.mkdir(path.join(skillsDest(), 'stale-skill'), { recursive: true });
      await fs.writeFile(versionFile(), '0.0.0-stale', 'utf8');

      await bundledSkillsSyncService.syncBundledSkills();

      expect(await fs.readFile(path.join(pluginRoot(), '.claude-plugin', 'plugin.json'), 'utf8'))
        .toBe('{"name":"hammoc"}');
      expect(await fs.readFile(path.join(pluginRoot(), 'stray.txt'), 'utf8')).toBe('keep me');
      expect(existsSync(path.join(skillsDest(), 'stale-skill'))).toBe(false);
      expect(existsSync(path.join(skillsDest(), 'alpha', 'SKILL.md'))).toBe(true);
    });

    it('is graceful when the source directory is absent', async () => {
      process.env.HAMMOC_BUNDLED_SKILLS_DIR = path.join(tmpSource, 'does-not-exist');

      const names = await bundledSkillsSyncService.syncBundledSkills();

      expect(names).toEqual([]);
      expect(existsSync(versionFile())).toBe(false);
      expect(existsSync(skillsDest())).toBe(false);
    });

    it('handles a zero-skill source (Story 40.6 shipped state)', async () => {
      await fs.writeFile(path.join(tmpSource, 'README.md'), 'empty plumbing', 'utf8');

      const names = await bundledSkillsSyncService.syncBundledSkills();

      expect(names).toEqual([]);
      expect((await fs.readFile(versionFile(), 'utf8')).trim()).toContain(ROOT_PKG.version);
    });

    it('excludes skills disabled via skillOverrides from deployment (AC5 deploy-exclusion)', async () => {
      await makeSkill(tmpSource, 'alpha');
      await makeSkill(tmpSource, 'beta');
      await fs.mkdir(tmpHome, { recursive: true });
      await fs.writeFile(settingsPath(), JSON.stringify({
        skillOverrides: { 'hammoc:alpha': 'off', 'hammoc:unrelated-user-skill': 'off' },
      }), 'utf8');

      const names = await bundledSkillsSyncService.syncBundledSkills();

      expect(names).toEqual(['beta']);
      expect(existsSync(path.join(skillsDest(), 'alpha'))).toBe(false);
      expect(existsSync(path.join(skillsDest(), 'beta', 'SKILL.md'))).toBe(true);
    });

    it('a toggle change alone (same package version) forces a resync', async () => {
      await makeSkill(tmpSource, 'alpha');
      await bundledSkillsSyncService.syncBundledSkills();
      expect(existsSync(path.join(skillsDest(), 'alpha', 'SKILL.md'))).toBe(true);

      // Disable → resync removes the deployed copy.
      await fs.writeFile(settingsPath(), JSON.stringify({
        skillOverrides: { 'hammoc:alpha': 'off' },
      }), 'utf8');
      expect(await bundledSkillsSyncService.syncBundledSkills()).toEqual([]);
      expect(existsSync(path.join(skillsDest(), 'alpha'))).toBe(false);

      // Re-enable (key removed) → resync restores it.
      await fs.writeFile(settingsPath(), JSON.stringify({}), 'utf8');
      expect(await bundledSkillsSyncService.syncBundledSkills()).toEqual(['alpha']);
      expect(existsSync(path.join(skillsDest(), 'alpha', 'SKILL.md'))).toBe(true);
    });

    it('non-off override values (name-only etc.) do NOT exclude from deployment', async () => {
      await makeSkill(tmpSource, 'alpha');
      await fs.writeFile(settingsPath(), JSON.stringify({
        skillOverrides: { 'hammoc:alpha': 'name-only' },
      }), 'utf8');

      const names = await bundledSkillsSyncService.syncBundledSkills();

      expect(names).toEqual(['alpha']);
    });

    it('AC6: a same-named user-scope copy is byte-identical across resyncs', async () => {
      await makeSkill(tmpSource, 'alpha');
      // The user copied the bundled skill to global scope and customized it.
      const userSkill = path.join(tmpHome, 'skills', 'alpha', 'SKILL.md');
      await fs.mkdir(path.dirname(userSkill), { recursive: true });
      const customized = '---\nname: alpha\ndescription: MY CUSTOM VERSION\n---\nCustom body.\n';
      await fs.writeFile(userSkill, customized, 'utf8');

      await bundledSkillsSyncService.syncBundledSkills();
      // Force a full resync (version change) — the destructive path.
      await fs.writeFile(versionFile(), 'stale', 'utf8');
      await bundledSkillsSyncService.syncBundledSkills();

      // Sync writes ONLY under <pluginRoot>/skills/ — the user copy is
      // structurally out of reach and stays byte-identical.
      expect(await fs.readFile(userSkill, 'utf8')).toBe(customized);
      expect(existsSync(path.join(skillsDest(), 'alpha', 'SKILL.md'))).toBe(true);
    });
  });

  // ---- registerHammocPlugin (Task 3 / AC3) --------------------------------

  describe('registerHammocPlugin', () => {
    it('creates the catalog with the loader-required shape when absent (version:2, hammoc@hammoc)', async () => {
      await bundledSkillsSyncService.registerHammocPlugin();

      const file = JSON.parse(await fs.readFile(catalogPath(), 'utf8'));
      // Probe-measured: the engine loader ignores version:1 catalogs and bare keys.
      expect(file.version).toBe(2);
      const entries = file.plugins[HAMMOC_PLUGIN_KEY];
      expect(Array.isArray(entries)).toBe(true);
      expect(entries[0]).toMatchObject({
        scope: 'user',
        installPath: pluginRoot(),
        version: ROOT_PKG.version,
        gitCommitSha: '',
      });
      expect(typeof entries[0].installedAt).toBe('string');
      expect(typeof entries[0].lastUpdated).toBe('string');
    });

    it('writes the synthetic marketplace chain (marketplace.json + known_marketplaces.json)', async () => {
      await bundledSkillsSyncService.registerHammocPlugin();

      // RU-05.1 v2 #7: the shape the CLI accepts — the plugin folder is a `directory`
      // marketplace root, and the plugin entry's source is "./" inside it.
      const market = JSON.parse(await fs.readFile(marketplaceJsonPath(), 'utf8'));
      expect(market.name).toBe('hammoc');
      expect(market.plugins).toEqual([
        expect.objectContaining({ name: 'hammoc', source: './', version: ROOT_PKG.version }),
      ]);
      const known = JSON.parse(await fs.readFile(knownMarketplacesPath(), 'utf8'));
      expect(known.hammoc).toMatchObject({
        source: { source: 'directory', path: pluginRoot() },
        installLocation: pluginRoot(),
      });
      expect(existsSync(legacyMarketplaceRoot())).toBe(false);
    });

    it('preserves other marketplaces and never rewrites a user hammoc entry the CLI accepts', async () => {
      await fs.mkdir(path.dirname(knownMarketplacesPath()), { recursive: true });
      await fs.writeFile(knownMarketplacesPath(), JSON.stringify({
        'other-market': { source: { source: 'github', repo: 'x/y' }, installLocation: '/m/o' },
        hammoc: { source: { source: 'directory', path: '/user/customized' }, installLocation: '/user/customized' },
      }, null, 2), 'utf8');
      // A folder at the 1.x root that is not Hammoc's to remove while the user entry stands.
      await fs.mkdir(legacyMarketplaceRoot(), { recursive: true });

      await bundledSkillsSyncService.registerHammocPlugin();

      const known = JSON.parse(await fs.readFile(knownMarketplacesPath(), 'utf8'));
      expect(known['other-market']).toMatchObject({ installLocation: '/m/o' });
      expect(known.hammoc).toEqual({
        source: { source: 'directory', path: '/user/customized' }, installLocation: '/user/customized',
      });
      expect(existsSync(legacyMarketplaceRoot())).toBe(true);
    });

    describe('RU-05.1 v2 #7 — a 1.x hammoc entry the CLI refuses is migrated', () => {
      async function writeKnown(hammoc: unknown): Promise<void> {
        await fs.mkdir(path.dirname(knownMarketplacesPath()), { recursive: true });
        await fs.writeFile(knownMarketplacesPath(), JSON.stringify({
          'other-market': { source: { source: 'github', repo: 'x/y' }, installLocation: '/m/o' },
          hammoc,
        }, null, 2), 'utf8');
      }

      async function expectMigrated(): Promise<void> {
        await bundledSkillsSyncService.registerHammocPlugin();
        const known = JSON.parse(await fs.readFile(knownMarketplacesPath(), 'utf8'));
        expect(known['other-market']).toEqual({ source: { source: 'github', repo: 'x/y' }, installLocation: '/m/o' });
        expect(known.hammoc).toMatchObject({
          source: { source: 'directory', path: pluginRoot() },
          installLocation: pluginRoot(),
        });
        expect(existsSync(legacyMarketplaceRoot())).toBe(false);
      }

      beforeEach(async () => {
        // The 1.x marketplace folder Hammoc wrote (removed once migrated).
        await fs.mkdir(path.join(legacyMarketplaceRoot(), '.claude-plugin'), { recursive: true });
        await fs.writeFile(path.join(legacyMarketplaceRoot(), '.claude-plugin', 'marketplace.json'), '{"name":"hammoc","plugins":[{"name":"hammoc"}]}', 'utf8');
      });

      it('`local` at the 1.x marketplace root', async () => {
        await writeKnown({ source: { source: 'local', path: legacyMarketplaceRoot() }, installLocation: legacyMarketplaceRoot(), lastUpdated: '2026-09-10T00:00:00.000Z' });
        await expectMigrated();
      });

      it('`local` under another spelling of the path (never a working user setting)', async () => {
        await writeKnown({ source: { source: 'local', path: '/user/customized' }, installLocation: '/user/customized' });
        await expectMigrated();
      });

      it('`directory` pointing at the 1.x marketplace root (the hand fix)', async () => {
        await writeKnown({ source: { source: 'directory', path: legacyMarketplaceRoot() }, installLocation: legacyMarketplaceRoot() });
        await expectMigrated();
      });

      it('a migration the CLI races keeps the CLI write', async () => {
        await writeKnown({ source: { source: 'local', path: legacyMarketplaceRoot() }, installLocation: legacyMarketplaceRoot() });
        const realRead = fs.readFile.bind(fs);
        let done = false;
        const spy = vi.spyOn(fs, 'readFile').mockImplementation((async (p: unknown, ...rest: unknown[]) => {
          const text = await (realRead as (...a: unknown[]) => Promise<string>)(p, ...rest);
          if (!done && path.resolve(String(p)) === path.resolve(knownMarketplacesPath())) {
            done = true;
            await fs.writeFile(knownMarketplacesPath(), JSON.stringify({ ...JSON.parse(text), 'cli-market': { installLocation: '/m/c' } }, null, 2), 'utf8');
          }
          return text;
        }) as typeof fs.readFile);
        try {
          await expectMigrated();
        } finally {
          spy.mockRestore();
        }
        const known = JSON.parse(await fs.readFile(knownMarketplacesPath(), 'utf8'));
        expect(Object.keys(known).sort()).toEqual(['cli-market', 'hammoc', 'other-market']);
      });

      it('a migrated entry is not rewritten on the next boot', async () => {
        await writeKnown({ source: { source: 'local', path: legacyMarketplaceRoot() }, installLocation: legacyMarketplaceRoot() });
        await bundledSkillsSyncService.registerHammocPlugin();
        const before = await fs.readFile(knownMarketplacesPath(), 'utf8');

        await bundledSkillsSyncService.registerHammocPlugin();

        expect(await fs.readFile(knownMarketplacesPath(), 'utf8')).toBe(before);
      });
    });

    it('never overwrites a malformed known_marketplaces.json', async () => {
      await fs.mkdir(path.dirname(knownMarketplacesPath()), { recursive: true });
      await fs.writeFile(knownMarketplacesPath(), '{ broken', 'utf8');

      await bundledSkillsSyncService.registerHammocPlugin();

      expect(await fs.readFile(knownMarketplacesPath(), 'utf8')).toBe('{ broken');
    });

    it('preserves other plugins (read-modify-write, add-if-absent)', async () => {
      const other = {
        version: 2,
        plugins: {
          'foo@bar': [{
            scope: 'user', installPath: '/x/foo', version: '9.9.9',
            installedAt: '2020-01-01T00:00:00.000Z', lastUpdated: '2020-01-01T00:00:00.000Z',
            gitCommitSha: 'abc1234', customField: 'kept',
          }],
        },
      };
      await fs.mkdir(path.dirname(catalogPath()), { recursive: true });
      await fs.writeFile(catalogPath(), JSON.stringify(other, null, 2), 'utf8');

      await bundledSkillsSyncService.registerHammocPlugin();

      const file = JSON.parse(await fs.readFile(catalogPath(), 'utf8'));
      expect(file.plugins['foo@bar'][0]).toMatchObject({
        installPath: '/x/foo', gitCommitSha: 'abc1234', customField: 'kept',
      });
      expect(file.plugins[HAMMOC_PLUGIN_KEY][0].scope).toBe('user');
    });

    describe('RU-05.1 v2 #4 — a CLI write between the read and the replace is kept', () => {
      /** The CLI writes `next` to `file` right after Hammoc's first read of it (Hammoc still gets the old text). */
      function cliWritesAfterFirstRead(file: () => string, next: (old: string) => string) {
        const realRead = fs.readFile.bind(fs);
        let done = false;
        return vi.spyOn(fs, 'readFile').mockImplementation((async (p: unknown, ...rest: unknown[]) => {
          const text = await (realRead as (...a: unknown[]) => Promise<string>)(p, ...rest);
          if (!done && path.resolve(String(p)) === path.resolve(file())) {
            done = true;
            await fs.writeFile(file(), next(text), 'utf8');
          }
          return text;
        }) as typeof fs.readFile);
      }

      afterEach(() => vi.restoreAllMocks());

      it('installed_plugins.json: a plugin the CLI installs meanwhile survives the registration', async () => {
        await fs.mkdir(path.dirname(catalogPath()), { recursive: true });
        await fs.writeFile(catalogPath(), JSON.stringify({ version: 2, plugins: { 'foo@bar': [{ scope: 'user', installPath: '/x/foo', version: '1.0.0' }] } }, null, 2), 'utf8');
        cliWritesAfterFirstRead(catalogPath, (old) => {
          const f = JSON.parse(old);
          f.plugins['cli@new'] = [{ scope: 'user', installPath: '/x/new', version: '2.0.0' }];
          return JSON.stringify(f, null, 2);
        });

        await bundledSkillsSyncService.registerHammocPlugin();

        const file = JSON.parse(await fs.readFile(catalogPath(), 'utf8'));
        expect(Object.keys(file.plugins).sort()).toEqual(['cli@new', 'foo@bar', HAMMOC_PLUGIN_KEY].sort());
      });

      it('known_marketplaces.json: a marketplace the CLI adds meanwhile survives the registration', async () => {
        await fs.mkdir(path.dirname(knownMarketplacesPath()), { recursive: true });
        await fs.writeFile(knownMarketplacesPath(), JSON.stringify({ 'other-market': { installLocation: '/m/o' } }, null, 2), 'utf8');
        cliWritesAfterFirstRead(knownMarketplacesPath, (old) => JSON.stringify({ ...JSON.parse(old), 'cli-market': { installLocation: '/m/c' } }, null, 2));

        await bundledSkillsSyncService.registerHammocPlugin();

        const known = JSON.parse(await fs.readFile(knownMarketplacesPath(), 'utf8'));
        expect(Object.keys(known).sort()).toEqual(['cli-market', 'hammoc', 'other-market']);
      });
    });

    it('bumps a version:1 catalog to 2 (loader requirement) without touching entries', async () => {
      const v1 = {
        version: 1,
        plugins: {
          'foo@bar': [{
            scope: 'user', installPath: '/x/foo', version: '9.9.9',
            installedAt: '2020-01-01T00:00:00.000Z', lastUpdated: '2020-01-01T00:00:00.000Z',
            gitCommitSha: 'abc1234',
          }],
        },
      };
      await fs.mkdir(path.dirname(catalogPath()), { recursive: true });
      await fs.writeFile(catalogPath(), JSON.stringify(v1, null, 2), 'utf8');

      await bundledSkillsSyncService.registerHammocPlugin();

      const file = JSON.parse(await fs.readFile(catalogPath(), 'utf8'));
      expect(file.version).toBe(2);
      expect(file.plugins['foo@bar'][0]).toMatchObject({ version: '9.9.9', gitCommitSha: 'abc1234' });
    });

    it('never downgrades a future catalog version', async () => {
      await fs.mkdir(path.dirname(catalogPath()), { recursive: true });
      await fs.writeFile(catalogPath(), JSON.stringify({ version: 3, plugins: {} }), 'utf8');

      await bundledSkillsSyncService.registerHammocPlugin();

      const file = JSON.parse(await fs.readFile(catalogPath(), 'utf8'));
      expect(file.version).toBe(3);
      expect(file.plugins[HAMMOC_PLUGIN_KEY]).toBeDefined();
    });

    it('does not rewrite the catalog when already registered at the current version', async () => {
      await bundledSkillsSyncService.registerHammocPlugin();
      const before = await fs.readFile(catalogPath(), 'utf8');

      await bundledSkillsSyncService.registerHammocPlugin();

      expect(await fs.readFile(catalogPath(), 'utf8')).toBe(before);
    });

    it('refreshes only version/lastUpdated on a version bump (installedAt kept)', async () => {
      const stale = {
        version: 2,
        plugins: {
          [HAMMOC_PLUGIN_KEY]: [{
            scope: 'user', installPath: pluginRoot(), version: '0.0.1',
            installedAt: '2020-01-01T00:00:00.000Z', lastUpdated: '2020-01-01T00:00:00.000Z',
            gitCommitSha: '',
          }],
        },
      };
      await fs.mkdir(path.dirname(catalogPath()), { recursive: true });
      await fs.writeFile(catalogPath(), JSON.stringify(stale, null, 2), 'utf8');

      await bundledSkillsSyncService.registerHammocPlugin();

      const entry = JSON.parse(await fs.readFile(catalogPath(), 'utf8')).plugins[HAMMOC_PLUGIN_KEY][0];
      expect(entry.version).toBe(ROOT_PKG.version);
      expect(entry.installedAt).toBe('2020-01-01T00:00:00.000Z');
      expect(entry.lastUpdated).not.toBe('2020-01-01T00:00:00.000Z');
    });

    it('never overwrites a malformed catalog (warn + skip)', async () => {
      await fs.mkdir(path.dirname(catalogPath()), { recursive: true });
      await fs.writeFile(catalogPath(), '{ this is not json', 'utf8');

      await bundledSkillsSyncService.registerHammocPlugin();

      expect(await fs.readFile(catalogPath(), 'utf8')).toBe('{ this is not json');
      // Malformed catalog → no registration → no enable write either.
      expect(existsSync(settingsPath())).toBe(false);
    });

    it('creates settings.json with enabledPlugins["hammoc@hammoc"]=true on first registration', async () => {
      await bundledSkillsSyncService.registerHammocPlugin();

      const settings = JSON.parse(await fs.readFile(settingsPath(), 'utf8'));
      expect(settings.enabledPlugins[HAMMOC_PLUGIN_KEY]).toBe(true);
    });

    it('adds the key into an existing object-format enabledPlugins, preserving comments', async () => {
      await fs.writeFile(
        settingsPath(),
        '{\n  // user comment survives the round-trip\n  "enabledPlugins": { "foo@bar": true },\n  "model": "opus"\n}\n',
        'utf8',
      );

      await bundledSkillsSyncService.registerHammocPlugin();

      const raw = await fs.readFile(settingsPath(), 'utf8');
      expect(raw).toContain('// user comment survives the round-trip');
      expect(raw).toContain('"model": "opus"');
      const parsed = JSON.parse(raw.replace(/^\s*\/\/.*$/m, ''));
      expect(parsed.enabledPlugins).toEqual({ 'foo@bar': true, [HAMMOC_PLUGIN_KEY]: true });
    });

    it('appends to an array-format enabledPlugins', async () => {
      await fs.writeFile(settingsPath(), '{"enabledPlugins": ["foo@bar"]}', 'utf8');

      await bundledSkillsSyncService.registerHammocPlugin();

      const parsed = JSON.parse(await fs.readFile(settingsPath(), 'utf8'));
      expect(parsed.enabledPlugins).toEqual(['foo@bar', HAMMOC_PLUGIN_KEY]);
    });

    it('respects an explicit false (user opt-out is never flipped)', async () => {
      await fs.writeFile(settingsPath(), `{"enabledPlugins": {"${HAMMOC_PLUGIN_KEY}": false}}`, 'utf8');

      await bundledSkillsSyncService.registerHammocPlugin();

      const parsed = JSON.parse(await fs.readFile(settingsPath(), 'utf8'));
      expect(parsed.enabledPlugins[HAMMOC_PLUGIN_KEY]).toBe(false);
    });

    it('does not re-enable when the catalog entry already exists (toggle-off removes the key)', async () => {
      // First registration enables...
      await bundledSkillsSyncService.registerHammocPlugin();
      // ...then the user toggles off via PluginPanel (object format deletes the key).
      await fs.writeFile(settingsPath(), '{"enabledPlugins": {}}', 'utf8');

      await bundledSkillsSyncService.registerHammocPlugin();

      const parsed = JSON.parse(await fs.readFile(settingsPath(), 'utf8'));
      expect(parsed.enabledPlugins).toEqual({});
    });

    // RU-15.1 v2 #3: on a coarse-mtime volume a write in the same tick keeps the mtime — the
    // presence check ran on the older text, so the patch must be bound to that text's version.
    it('RU-15.1 v2 #3: a same-mtime opt-out written after the presence check is not flipped back on', async () => {
      await fs.writeFile(settingsPath(), '{"enabledPlugins": {"foo@bar": true}}', 'utf8');
      const optOut = `{"enabledPlugins": {"foo@bar": true, "${HAMMOC_PLUGIN_KEY}": false}}`;
      const realPatch = harnessService.patchStructured.bind(harnessService);
      const spy = vi.spyOn(harnessService, 'patchStructured').mockImplementation(async (ref, body) => {
        // The user turns the plugin off between Hammoc's read and its patch, in the same mtime tick.
        const keptAt = (await fs.stat(settingsPath())).mtime;
        await fs.writeFile(settingsPath(), optOut, 'utf8');
        await fs.utimes(settingsPath(), keptAt, keptAt);
        return realPatch(ref, body);
      });
      try {
        await bundledSkillsSyncService.registerHammocPlugin();
        expect(spy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ expectedVersion: expect.stringMatching(/^\d+:/) }));
      } finally {
        spy.mockRestore();
      }
      expect(await fs.readFile(settingsPath(), 'utf8')).toBe(optOut);
    });

    it('never overwrites a malformed settings.json', async () => {
      await fs.writeFile(settingsPath(), '{ not json at all', 'utf8');

      await bundledSkillsSyncService.registerHammocPlugin();

      expect(await fs.readFile(settingsPath(), 'utf8')).toBe('{ not json at all');
      // Catalog registration itself still went through.
      expect(existsSync(catalogPath())).toBe(true);
    });
  });

  // ---- Story 40.7: shipping pin — the REAL bundled source ------------------

  describe('shipped bundled-skills source (Story 40.7 pin)', () => {
    // The real packages/bundled-skills/ directory that ships to npm — NOT a
    // tmp fixture. A rename, deletion or accidental addition of a first-party
    // skill must be a conscious test change here, never silent drift. This is
    // also the only deterministic guard on frontmatter validity: the sync
    // enumeration checks SKILL.md existence alone.
    const REAL_SOURCE = path.resolve(__dirname, '..', '..', '..', '..', 'bundled-skills');
    const SHIPPED_SKILLS = [
      'board-standup',
      'create-board-issue',
      'script-from-prompt', // Story 55.2 — the runner-era generation skill
      'snippet-on-the-fly',
      // Story 55.5: queue-from-prompt retired (successor: script-from-prompt).
      // The sync's remove-and-reinstall deploy propagates the deletion to the
      // deployed plugin folder on the next boot.
    ];

    it('enumerates exactly the four shipped skills (55.5: queue-from-prompt retired)', async () => {
      process.env.HAMMOC_BUNDLED_SKILLS_DIR = REAL_SOURCE;

      const names = await bundledSkillsSyncService.listBundledSourceSkillNames();

      expect(names).toEqual(SHIPPED_SKILLS); // sorted enumeration
    });

    it.each(SHIPPED_SKILLS)(
      '%s frontmatter: name matches the directory, description non-empty',
      async (skill) => {
        const raw = await fs.readFile(path.join(REAL_SOURCE, skill, 'SKILL.md'), 'utf8');
        const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
        expect(fm, `${skill}/SKILL.md must start with YAML frontmatter`).not.toBeNull();
        const name = fm![1].match(/^name:\s*(.+)$/m)?.[1]?.trim();
        const description = fm![1].match(/^description:\s*(.+)$/m)?.[1]?.trim();
        expect(name).toBe(skill);
        expect(description, `${skill} description must not be empty`).toBeTruthy();
      },
    );

    // RU-05.1 v2 #6: two conversations creating an issue at once both pick max+1 — the file is
    // taken only by an exclusive create that moves on to the next number, never a plain write.
    it('create-board-issue creates the issue file exclusively and moves on when the number is taken', async () => {
      const raw = await fs.readFile(path.join(REAL_SOURCE, 'create-board-issue', 'SKILL.md'), 'utf8');
      const step5 = raw.slice(raw.indexOf('### 5. Create Issue File'), raw.indexOf('### 6.'));
      expect(step5).toMatch(/\(\s*set -C;\s*cat "\$tmp" > "\{issuesDir\}\/ISSUE-\$n\.md"\s*\)/);
      expect(step5).toMatch(/\[ -e "\{issuesDir\}\/ISSUE-\$n\.md" \] \|\| break\s+n=\$\(\(n \+ 1\)\)/);
      expect(raw).not.toMatch(/Write the issue file to/);
    });

    // RU-05.1 v2 #16: a project's first issue — the skill makes the missing folder, as the board
    // screen does, instead of stopping at a bare "verify it exists".
    it('create-board-issue creates a missing issues directory instead of stopping', async () => {
      const raw = await fs.readFile(path.join(REAL_SOURCE, 'create-board-issue', 'SKILL.md'), 'utf8');
      const step3 = raw.slice(raw.indexOf('### 3. Resolve Issues Directory'), raw.indexOf('### 4.'));
      expect(step3).toMatch(/mkdir -p "\{issuesDir\}"/);
      expect(step3).not.toMatch(/Verify the directory exists before proceeding\.\s*$/m);
      // The folder rule matches the server's: outside the project → docs/issues/.
      expect(step3).toMatch(/outside the project folder[^.]*`docs\/issues\/`/);
    });
  });

  // ---- manifest (Task 3 / AC3) + double-MCP-registration guard ------------

  describe('syncOnBoot / plugin manifest', () => {
    it('writes the strict 40.1-shape manifest and stays idempotent', async () => {
      await makeSkill(tmpSource, 'zeta');
      await makeSkill(tmpSource, 'alpha');

      await bundledSkillsSyncService.syncOnBoot();

      const manifest = JSON.parse(await fs.readFile(manifestPath(), 'utf8'));
      expect(manifest.name).toBe('hammoc');
      expect(manifest.version).toBe(ROOT_PKG.version);

      const before = await fs.stat(manifestPath());
      await bundledSkillsSyncService.syncOnBoot();
      const after = await fs.stat(manifestPath());
      expect(after.mtimeMs).toBe(before.mtimeMs); // content-equal → no rewrite
    });

    it('PERMANENT GUARDS: no mcpServers / no bundle .mcp.json / no unknown manifest fields', async () => {
      await makeSkill(tmpSource, 'alpha');

      await bundledSkillsSyncService.syncOnBoot();

      const manifest = JSON.parse(await fs.readFile(manifestPath(), 'utf8'));
      // Double-MCP-registration guard: a static MCP declaration in the bundle
      // would collide with the per-session runtime injection.
      expect(manifest).not.toHaveProperty('mcpServers');
      expect(existsSync(path.join(pluginRoot(), '.mcp.json'))).toBe(false);
      // Strict-manifest guard (probe-measured): ANY unknown field — `skills`
      // included — makes the engine silently reject the whole plugin. The
      // manifest must stay at exactly the known-field shape.
      expect(Object.keys(manifest).sort()).toEqual(['description', 'name', 'version']);
    });

    it('ensurePluginManifest keeps the 40.1 shape (back-compat)', async () => {
      await hammocMcpService.ensurePluginManifest();

      const manifest = JSON.parse(await fs.readFile(manifestPath(), 'utf8'));
      expect(manifest.name).toBe('hammoc');
      expect(manifest).not.toHaveProperty('skills');
      expect(manifest).not.toHaveProperty('mcpServers');
    });

    it('completes without throwing when the source is absent (empty plumbing boot)', async () => {
      process.env.HAMMOC_BUNDLED_SKILLS_DIR = path.join(tmpSource, 'missing');

      await expect(bundledSkillsSyncService.syncOnBoot()).resolves.toBeUndefined();

      const manifest = JSON.parse(await fs.readFile(manifestPath(), 'utf8'));
      expect(manifest.name).toBe('hammoc');
      // Registration still ran — catalog + first-boot enable.
      expect(existsSync(catalogPath())).toBe(true);
    });
  });
  // ---- BS-38: Hammoc-owned Codex copy ---------------------------------------

  describe('Codex skill target (BS-38)', () => {
    const codexRoot = () => path.join(tmpHome, '.hammoc', 'codex-skills');

    it('deploys the same skills to the Hammoc-owned Codex folder and lists one folder per skill', async () => {
      await makeSkill(tmpSource, 'beta');
      await makeSkill(tmpSource, 'alpha');

      await bundledSkillsSyncService.syncBundledSkills();

      for (const name of ['alpha', 'beta']) {
        expect(await fs.readFile(path.join(codexRoot(), 'skills', name, 'SKILL.md'), 'utf8'))
          .toBe(await fs.readFile(path.join(skillsDest(), name, 'SKILL.md'), 'utf8'));
      }
      expect((await fs.readFile(path.join(codexRoot(), '.skills-version'), 'utf8')).trim()).toBe(`${ROOT_PKG.version}|off:`);
      expect(await bundledSkillsSyncService.listCodexSkillDirs()).toEqual([
        path.join(codexRoot(), 'skills', 'alpha'),
        path.join(codexRoot(), 'skills', 'beta'),
      ]);
    });

    it('a skill turned off is removed from the Codex copy too', async () => {
      await makeSkill(tmpSource, 'alpha');
      await makeSkill(tmpSource, 'beta');
      await bundledSkillsSyncService.syncBundledSkills();

      await fs.writeFile(settingsPath(), JSON.stringify({ skillOverrides: { 'hammoc:alpha': 'off' } }), 'utf8');
      await bundledSkillsSyncService.syncBundledSkills();

      expect(existsSync(path.join(codexRoot(), 'skills', 'alpha'))).toBe(false);
      expect(existsSync(path.join(codexRoot(), 'skills', 'beta', 'SKILL.md'))).toBe(true);
      expect(await bundledSkillsSyncService.listCodexSkillDirs()).toEqual([path.join(codexRoot(), 'skills', 'beta')]);
    });

    it('restores a partially deleted Codex copy even when the Claude target is current', async () => {
      await makeSkill(tmpSource, 'alpha');
      await bundledSkillsSyncService.syncBundledSkills();
      await fs.rm(path.join(codexRoot(), 'skills', 'alpha'), { recursive: true, force: true });

      await bundledSkillsSyncService.syncBundledSkills();

      expect(existsSync(path.join(codexRoot(), 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    });

    it('lists nothing before any deploy', async () => {
      expect(await bundledSkillsSyncService.listCodexSkillDirs()).toEqual([]);
    });
  });
});
