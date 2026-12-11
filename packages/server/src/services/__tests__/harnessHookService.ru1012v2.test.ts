/**
 * RU-10.1.2 v2 verdict regressions for the hook panel service (#1 #4 #5 #9 #10 #11 #16 #17).
 * Real files under temp dirs: the user scope via HAMMOC_HARNESS_HOME_OVERRIDE, the project via a
 * mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { harnessHookService } from '../harnessHookService.js';
import { harnessService } from '../harnessService.js';
import { projectService } from '../projectService.js';
import { contentVersion } from '../../utils/contentVersion.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('harnessHookService — RU-10.1.2 v2', () => {
  let userRoot: string;
  let projectRoot: string;
  let pluginRoot: string;
  const projectSettings = () => path.join(projectRoot, '.claude', 'settings.json');
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hook1012-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hook1012-project-'));
    pluginRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hook1012-plugin-'));
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
    await fs.rm(pluginRoot, { recursive: true, force: true });
  });

  it('#1: a turned-off hook turns back on with the guards its card carries', async () => {
    await fs.writeFile(projectSettings(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] } }));
    let list = await harnessHookService.listCards('slug');
    const on = list.cardsByEvent.Stop[0];
    await harnessHookService.updateHook(on, { enabled: false, expectedMtime: on.mtime, expectedBackupMtime: list.backupMtimeByScope.project });
    // settings.json changes later, so its mtime differs from the backup's.
    await sleep(20);
    const settings = await readJson(projectSettings());
    await fs.writeFile(projectSettings(), JSON.stringify({ ...settings, model: 'opus' }));

    list = await harnessHookService.listCards('slug');
    const off = list.cardsByEvent.Stop[0];
    expect(off.disabledByBackup).toBe(true);
    // The screen store sends the card's own mtime (the backup's) and the backup mtime.
    await harnessHookService.updateHook(off, { enabled: true, expectedMtime: off.mtime, expectedBackupMtime: list.backupMtimeByScope.project });

    list = await harnessHookService.listCards('slug');
    expect(list.cardsByEvent.Stop).toHaveLength(1);
    expect(list.cardsByEvent.Stop[0]).toMatchObject({ disabledByBackup: false, enabled: true, config: { command: 'x' } });
  });

  it('#1: turning on still refuses a backup changed since its card was read', async () => {
    await fs.writeFile(path.join(projectRoot, '.claude', 'hooks.disabled.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] } }));
    const off = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
    await expect(
      harnessHookService.updateHook(off, { enabled: true, expectedMtime: '2000-01-01T00:00:00.000Z' }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code, staleFile: 'backup' });
  });

  it('#4: cards keep the file positions — a hook the panel cannot show is neither touched nor counted', async () => {
    await fs.writeFile(projectSettings(), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'broken' },
          { hooks: [{ type: 'http', url: 'https://example.test/hook' }, { type: 'command', command: 'a' }] },
        ],
      },
    }, null, 2));
    const list = await harnessHookService.listCards('slug');
    expect(list.cardsByEvent.PreToolUse).toHaveLength(1);
    const card = list.cardsByEvent.PreToolUse[0];
    expect(card).toMatchObject({ groupIndex: 1, hookIndex: 1, config: { command: 'a' } });

    await harnessHookService.deleteHook({ scope: 'project', projectSlug: 'slug', event: 'PreToolUse', groupIndex: card.groupIndex, hookIndex: card.hookIndex, expectedMtime: card.mtime });
    const after = await readJson(projectSettings());
    expect(after.hooks.PreToolUse).toEqual([
      { matcher: 'broken' },
      { hooks: [{ type: 'http', url: 'https://example.test/hook' }] },
    ]);
  });

  it('#4: a new hook is appended after every group in the file, not over one', async () => {
    await fs.writeFile(projectSettings(), JSON.stringify({ hooks: { Stop: [{ matcher: 'no-hooks' }, { hooks: [{ type: 'command', command: 'a' }] }] } }));
    const res = await harnessHookService.createHook({ scope: 'project', projectSlug: 'slug', event: 'Stop', config: { type: 'command', command: 'b' } });
    expect(res.newGroupIndex).toBe(2);
    const after = await readJson(projectSettings());
    expect(after.hooks.Stop).toEqual([
      { matcher: 'no-hooks' },
      { hooks: [{ type: 'command', command: 'a' }] },
      { hooks: [{ type: 'command', command: 'b' }] },
    ]);
  });

  it('#5: turning off and on, a form save and the raw view keep the fields the panel does not edit', async () => {
    const entry = { type: 'command', command: 'b', async: true, onFailure: 'block', statusMessage: 'checking' };
    await fs.writeFile(projectSettings(), JSON.stringify({ hooks: { Stop: [{ hooks: [entry] }] } }));
    let list = await harnessHookService.listCards('slug');
    await harnessHookService.updateHook(list.cardsByEvent.Stop[0], { enabled: false });
    list = await harnessHookService.listCards('slug');
    await harnessHookService.updateHook(list.cardsByEvent.Stop[0], { enabled: true });
    expect((await readJson(projectSettings())).hooks.Stop[0].hooks[0]).toEqual(entry);

    list = await harnessHookService.listCards('slug');
    const card = list.cardsByEvent.Stop[0];
    expect(JSON.parse((await harnessHookService.readHook(card)).raw).hooks[0]).toEqual(entry);
    await harnessHookService.updateHook(card, { config: { type: 'command', command: 'c', timeout: 5 } });
    expect((await readJson(projectSettings())).hooks.Stop[0].hooks[0]).toEqual({ ...entry, command: 'c', timeout: 5 });
  });

  it('#5: a copy writes the entry as written', async () => {
    const entry = { type: 'command', command: 'b', async: true };
    await fs.writeFile(projectSettings(), JSON.stringify({ hooks: { Stop: [{ hooks: [entry] }] } }));
    await harnessHookService.copyHook({
      sourceScope: 'project', sourceProjectSlug: 'slug', sourceEvent: 'Stop', sourceGroupIndex: 0, sourceHookIndex: 0,
      targetScope: 'user', onConflict: 'duplicate', acknowledgedWarning: true,
    });
    expect((await readJson(path.join(userRoot, 'settings.json'))).hooks.Stop[0].hooks[0]).toEqual(entry);
  });

  it('#5: moving a save to .claude/settings.local.json keeps the edited hook\'s other fields (form and raw)', async () => {
    const entry = { type: 'command', command: 'b', async: true, onFailure: 'block' };
    await fs.writeFile(projectSettings(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a' }, entry] }] } }));
    const card = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[1];
    const localFile = path.join(projectRoot, '.claude', 'settings.local.json');

    await harnessHookService.writeLocalSibling({ projectSlug: 'slug', event: 'Stop', config: { type: 'command', command: 'c' }, source: card });
    expect((await readJson(localFile)).hooks.Stop[0]).toEqual({ hooks: [{ ...entry, command: 'c' }] });

    const raw = JSON.stringify({ matcher: 'Bash', hooks: [{ ...entry, command: 'd', statusMessage: 'checking' }] });
    await harnessHookService.writeLocalSibling({ projectSlug: 'slug', event: 'Stop', raw });
    expect((await readJson(localFile)).hooks.Stop[1]).toEqual({ matcher: 'Bash', hooks: [{ ...entry, command: 'd', statusMessage: 'checking' }] });
  });

  it('verify2 new-A: moving a form save to local refuses a card file changed since the card was read', async () => {
    const other = { type: 'command', command: 'b', async: true, onFailure: 'block', if: 'Bash(git *)' };
    await fs.writeFile(projectSettings(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'a' }, other] }] } }));
    const card = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
    const localFile = path.join(projectRoot, '.claude', 'settings.local.json');
    // Another writer removes hook a while the secret dialog is open — hook b moves into 0/0.
    await sleep(20);
    await fs.writeFile(projectSettings(), JSON.stringify({ hooks: { Stop: [{ hooks: [other] }] } }));

    await expect(
      harnessHookService.writeLocalSibling({ projectSlug: 'slug', event: 'Stop', config: { type: 'command', command: 'c' }, source: card, expectedMtime: card.mtime }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code, staleFile: 'main' });
    await expect(fs.access(localFile)).rejects.toThrow();

    // With the current mtime the save goes through and merges into the entry now at 0/0.
    const fresh = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
    await harnessHookService.writeLocalSibling({ projectSlug: 'slug', event: 'Stop', config: { type: 'command', command: 'c' }, source: fresh, expectedMtime: fresh.mtime });
    expect((await readJson(localFile)).hooks.Stop[0]).toEqual({ hooks: [{ ...other, command: 'c' }] });
  });

  it('#9: hooks in .claude/settings.local.json count as project hooks', async () => {
    expect(await harnessHookService.hasProjectLocalHooks('slug')).toBe(false);
    await harnessHookService.writeLocalSibling({ projectSlug: 'slug', event: 'Stop', config: { type: 'command', command: 'x' } });
    expect(await harnessHookService.hasProjectLocalHooks('slug')).toBe(true);
  });

  it('#10: a plugin that is off shows its hooks as off', async () => {
    await fs.mkdir(path.join(pluginRoot, 'hooks'), { recursive: true });
    await fs.writeFile(path.join(pluginRoot, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'p' }] }] } }));
    await fs.mkdir(path.join(userRoot, 'plugins'), { recursive: true });
    await fs.writeFile(path.join(userRoot, 'plugins', 'installed_plugins.json'), JSON.stringify({
      version: 2, plugins: { 'p@m': [{ scope: 'user', installPath: pluginRoot }] },
    }));
    await fs.writeFile(path.join(userRoot, 'settings.json'), JSON.stringify({ enabledPlugins: {} }));
    expect((await harnessHookService.listCards('slug')).cardsByEvent.Stop[0]).toMatchObject({ scope: 'plugin', enabled: false });
    await fs.writeFile(path.join(userRoot, 'settings.json'), JSON.stringify({ enabledPlugins: { 'p@m': true } }));
    expect((await harnessHookService.listCards('slug')).cardsByEvent.Stop[0]).toMatchObject({ scope: 'plugin', enabled: true });
  });

  it('#11: a settings file with a BOM is read and edited, not reported malformed (comments: v2 #18 \u2014 the engine skips the file)', async () => {
    await fs.writeFile(projectSettings(), '\uFEFF{\n  "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "x" } ] } ] }\n}\n');
    const list = await harnessHookService.listCards('slug');
    expect(list.malformed).toEqual([]);
    expect(list.cardsByEvent.Stop[0]).toMatchObject({ config: { command: 'x' } });
    await harnessHookService.createHook({ scope: 'project', projectSlug: 'slug', event: 'Stop', config: { type: 'command', command: 'y' } });
    const text = await fs.readFile(projectSettings(), 'utf-8');
    expect(text.startsWith('\uFEFF')).toBe(true);
    expect(text).toContain('"command": "y"');
  });

  it('#16: a settings file another writer creates after the read is not overwritten', async () => {
    const realWrite = harnessService.write.bind(harnessService);
    vi.spyOn(harnessService, 'write').mockImplementation(async (ref, body, options) => {
      await fs.writeFile(projectSettings(), '{ "model": "opus" }');
      return realWrite(ref, body, options);
    });
    await expect(
      harnessHookService.createHook({ scope: 'project', projectSlug: 'slug', event: 'Stop', config: { type: 'command', command: 'x' } }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(projectSettings(), 'utf-8')).toBe('{ "model": "opus" }');
  });

  it('#17: an unreadable (UTF-16) settings file is reported malformed and never rewritten', async () => {
    const utf16 = Buffer.from('\uFEFF{ "model": "opus", "hooks": {} }', 'utf16le');
    await fs.writeFile(projectSettings(), utf16);
    const list = await harnessHookService.listCards('slug');
    expect(list.malformed).toEqual([expect.objectContaining({ scope: 'project', absoluteFile: projectSettings() })]);
    await expect(
      harnessHookService.createHook({ scope: 'project', projectSlug: 'slug', event: 'Stop', config: { type: 'command', command: 'x' } }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code });
    expect(Buffer.compare(await fs.readFile(projectSettings()), utf16)).toBe(0);
  });
});

/**
 * RU-15.1 v2 #3 — hook saves carry the content version beside the mtime. An outside write that
 * kept the mtime (coarse-mtime volume: FAT32 / exFAT 2 s, some SMB) is simulated by restoring
 * the file's previous mtime right after the write.
 */
describe('harnessHookService — RU-15.1 v2 #3 (content version)', () => {
  let userRoot: string;
  let projectRoot: string;
  const projectSettings = () => path.join(projectRoot, '.claude', 'settings.json');
  const projectBackup = () => path.join(projectRoot, '.claude', 'hooks.disabled.json');
  const hooksFile = (command: string) => JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }, null, 2);

  /** An outside write that keeps the file's mtime exactly. */
  async function writeKeepingMtime(file: string, text: string): Promise<void> {
    const before = await fs.stat(file);
    await fs.writeFile(file, text);
    await fs.utimes(file, before.atime, before.mtime);
    expect((await fs.stat(file)).mtime.toISOString()).toBe(before.mtime.toISOString());
  }

  /** Run `race` once, right after the first full-text read of `file` (its handle closes). */
  function raceAfterFirstRead(file: string, race: () => Promise<void>): void {
    const realOpen = fs.open;
    let raced = false;
    vi.spyOn(fs, 'open').mockImplementation((async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      if (path.resolve(String(args[0])) !== path.resolve(file)) return handle;
      let readWhole = false;
      const realReadFile = handle.readFile.bind(handle);
      handle.readFile = ((...a: Parameters<typeof handle.readFile>) => {
        readWhole = true;
        return realReadFile(...a);
      }) as typeof handle.readFile;
      const realClose = handle.close.bind(handle);
      handle.close = async () => {
        await realClose();
        if (readWhole && !raced) {
          raced = true;
          await race();
        }
      };
      return handle;
    }) as typeof fs.open);
  }

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hook1513-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hook1513-project-'));
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  it('RU-15.1 v2 #3: cards, reads and writes carry the version of the text; a save on it passes', async () => {
    await fs.writeFile(projectSettings(), hooksFile('a'));
    const list = await harnessHookService.listCards('slug');
    const card = list.cardsByEvent.Stop[0];
    expect(card.version).toBe(contentVersion(await fs.readFile(projectSettings(), 'utf-8')));
    expect((await harnessHookService.readHook(card)).version).toBe(card.version);
    const res = await harnessHookService.updateHook(card, { config: { type: 'command', command: 'b' }, expectedMtime: card.mtime, expectedVersion: card.version });
    expect(res.version).toBe(contentVersion(await fs.readFile(projectSettings(), 'utf-8')));
    // The write's mtime + version are the next save's guard — no false conflict.
    await harnessHookService.updateHook(card, { config: { type: 'command', command: 'c' }, expectedMtime: res.mtime, expectedVersion: res.version });
    expect(await fs.readFile(projectSettings(), 'utf-8')).toContain('"c"');
  });

  it('RU-15.1 v2 #3: an edit is refused when the file changed at the same mtime', async () => {
    await fs.writeFile(projectSettings(), hooksFile('a'));
    const card = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
    const outside = hooksFile('outside');
    await writeKeepingMtime(projectSettings(), outside);
    await expect(
      harnessHookService.updateHook(card, { config: { type: 'command', command: 'mine' }, expectedMtime: card.mtime, expectedVersion: card.version }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code, staleFile: 'main', currentMtime: card.mtime, currentVersion: contentVersion(outside) });
    await expect(
      harnessHookService.updateHook(card, { matcher: 'Bash', expectedMtime: card.mtime, expectedVersion: card.version }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    await expect(
      harnessHookService.updateHook(card, { raw: JSON.stringify({ hooks: [{ type: 'command', command: 'mine' }] }), expectedMtime: card.mtime, expectedVersion: card.version }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(projectSettings(), 'utf-8')).toBe(outside);
  });

  it('RU-15.1 v2 #3: delete and create are refused when the file changed at the same mtime', async () => {
    await fs.writeFile(projectSettings(), hooksFile('a'));
    const card = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
    const outside = hooksFile('outside');
    await writeKeepingMtime(projectSettings(), outside);
    await expect(
      harnessHookService.deleteHook({ scope: 'project', projectSlug: 'slug', event: 'Stop', groupIndex: 0, hookIndex: 0, expectedMtime: card.mtime, expectedVersion: card.version }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    await expect(
      harnessHookService.createHook({ scope: 'project', projectSlug: 'slug', event: 'Stop', config: { type: 'command', command: 'new' }, expectedMtime: card.mtime, expectedVersion: card.version }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(projectSettings(), 'utf-8')).toBe(outside);
  });

  it('RU-15.1 v2 #3: turning off is refused when settings.json or the backup changed at the same mtime', async () => {
    await fs.writeFile(projectSettings(), hooksFile('a'));
    await fs.writeFile(projectBackup(), hooksFile('off-before'));
    const list = await harnessHookService.listCards('slug');
    const card = list.cardsByEvent.Stop.find((c) => !c.disabledByBackup)!;
    expect(list.backupVersionByScope?.project).toBe(contentVersion(hooksFile('off-before')));

    await writeKeepingMtime(projectSettings(), hooksFile('outside'));
    await expect(
      harnessHookService.updateHook(card, { enabled: false, expectedMtime: card.mtime, expectedVersion: card.version }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code, staleFile: 'main' });

    await fs.writeFile(projectSettings(), hooksFile('a'));
    const fresh = await harnessHookService.listCards('slug');
    const freshCard = fresh.cardsByEvent.Stop.find((c) => !c.disabledByBackup)!;
    const outsideBackup = hooksFile('off-outside');
    await writeKeepingMtime(projectBackup(), outsideBackup);
    await expect(
      harnessHookService.updateHook(freshCard, {
        enabled: false,
        expectedMtime: freshCard.mtime,
        expectedVersion: freshCard.version,
        expectedBackupMtime: fresh.backupMtimeByScope.project,
        expectedBackupVersion: fresh.backupVersionByScope?.project,
      }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code, staleFile: 'backup', currentVersion: contentVersion(outsideBackup) });
    expect(await fs.readFile(projectBackup(), 'utf-8')).toBe(outsideBackup);
  });

  it('RU-15.1 v2 #3: turning on is refused when the backup the card lives in changed at the same mtime', async () => {
    await fs.writeFile(projectBackup(), hooksFile('off'));
    const list = await harnessHookService.listCards('slug');
    const off = list.cardsByEvent.Stop[0];
    expect(off.disabledByBackup).toBe(true);
    const outside = hooksFile('off-outside');
    await writeKeepingMtime(projectBackup(), outside);
    await expect(
      harnessHookService.updateHook(off, { enabled: true, expectedMtime: off.mtime, expectedVersion: off.version }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code, staleFile: 'backup' });
    expect(await fs.readFile(projectBackup(), 'utf-8')).toBe(outside);
    await expect(fs.access(projectSettings())).rejects.toThrow();
  });

  it('RU-15.1 v2 #3: a "Move to local" form save is refused when the card file changed at the same mtime', async () => {
    await fs.writeFile(projectSettings(), hooksFile('a'));
    const card = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
    await writeKeepingMtime(projectSettings(), hooksFile('outside'));
    await expect(
      harnessHookService.writeLocalSibling({
        projectSlug: 'slug',
        event: 'Stop',
        config: { type: 'command', command: 'mine' },
        source: card,
        expectedMtime: card.mtime,
        expectedVersion: card.version,
      }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    await expect(fs.access(path.join(projectRoot, '.claude', 'settings.local.json'))).rejects.toThrow();
  });

  it("RU-15.1 v2 #3: the service's own read-modify-write refuses a same-mtime write landing between its read and write", async () => {
    await fs.writeFile(projectSettings(), hooksFile('a'));
    const card = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
    const outside = hooksFile('outside');
    raceAfterFirstRead(projectSettings(), () => writeKeepingMtime(projectSettings(), outside));
    // No caller guard at all (an older caller) — the patch is still built on one text and
    // written only over that text.
    await expect(
      harnessHookService.updateHook(card, { config: { type: 'command', command: 'mine' } }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(projectSettings(), 'utf-8')).toBe(outside);
  });

  it('RU-15.1 v2 #3: a caller without a version keeps the mtime comparison', async () => {
    await fs.writeFile(projectSettings(), hooksFile('a'));
    const card = (await harnessHookService.listCards('slug')).cardsByEvent.Stop[0];
    await writeKeepingMtime(projectSettings(), hooksFile('outside'));
    // Same mtime, no version: passes as before (the hole the version closes).
    await expect(
      harnessHookService.updateHook(card, { config: { type: 'command', command: 'mine' }, expectedMtime: card.mtime }),
    ).resolves.toMatchObject({ success: true });
  });
});
