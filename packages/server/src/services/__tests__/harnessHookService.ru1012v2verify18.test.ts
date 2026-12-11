/**
 * RU-10.1.2 v2 verify18 regressions for the hook service (Story 65.7 G-3 items):
 * - #26: taking a hook out (delete, turn off, turn on, move to local) drops its group when the
 *   group empties and the event key when the event empties — no `"Stop": []` is left behind. A
 *   remaining group (one the panel cannot show included) keeps the key.
 * - #27: the shared-file secret gate scans what a write lands — the hook entry and matcher — not
 *   the whole file, so a secret another hook of a git-tracked settings file already holds does not
 *   block writing a clean hook there; landing a secret is still refused, at its field path.
 * Real files under temp dirs; the project via a mocked `projectService.resolveOriginalPath`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { harnessHookService } from '../harnessHookService.js';
import { projectService } from '../projectService.js';
import { harnessShareScopeService } from '../harnessShareScopeService.js';

const TOKEN = 'sk-abcdefghijklmnopqrstuvwxyz0123';

describe('harnessHookService — RU-10.1.2 v2 verify18', () => {
  let userRoot: string;
  let projectRoot: string;
  const claudeFile = (name: string) => path.join(projectRoot, '.claude', name);
  const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));
  const writeJson = (file: string, value: unknown) => fs.writeFile(file, JSON.stringify(value, null, 2));
  const stopCards = async () => (await harnessHookService.listCards('slug')).cardsByEvent.Stop;

  beforeEach(async () => {
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hookv18-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hookv18-project-'));
    await fs.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(projectRoot);
    // The project's own files are tracked by git; the local sibling is ignored.
    vi.spyOn(harnessShareScopeService, 'evaluate').mockImplementation(async (req) => ({
      mode: 'A',
      cards: Object.fromEntries(
        req.relativePaths.map((p) => [p, p.includes('.local.') ? 'local' : 'shared'] as const),
      ),
    }));
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  describe('#26 the event key goes with its last group', () => {
    const only = { type: 'command', command: 'echo only' };
    const other = { type: 'command', command: 'echo other' };

    it('deleting the only hook of an event removes the event key', async () => {
      await writeJson(claudeFile('settings.json'), { hooks: { Stop: [{ hooks: [only] }], PreToolUse: [{ hooks: [other] }] } });
      const card = (await stopCards())[0];
      await harnessHookService.deleteHook({
        scope: 'project', projectSlug: 'slug', event: 'Stop', groupIndex: 0, hookIndex: 0,
        expectedMtime: card.mtime, expectedVersion: card.version,
      });
      expect((await readJson(claudeFile('settings.json'))).hooks).toEqual({ PreToolUse: [{ hooks: [other] }] });
    });

    it('turning the only hook off and on again leaves no empty event in either file', async () => {
      await writeJson(claudeFile('settings.json'), { hooks: { Stop: [{ hooks: [only] }] } });
      let list = await harnessHookService.listCards('slug');
      let card = list.cardsByEvent.Stop[0];
      await harnessHookService.updateHook(card, { enabled: false, expectedMtime: card.mtime, expectedVersion: card.version });
      expect((await readJson(claudeFile('settings.json'))).hooks).toEqual({});
      expect((await readJson(claudeFile('hooks.disabled.json'))).hooks).toEqual({ Stop: [{ hooks: [only] }] });

      list = await harnessHookService.listCards('slug');
      card = list.cardsByEvent.Stop[0];
      await harnessHookService.updateHook(card, {
        enabled: true,
        expectedMtime: card.mtime,
        expectedVersion: card.version,
        expectedBackupMtime: list.backupMtimeByScope.project,
        expectedBackupVersion: list.backupVersionByScope?.project,
      });
      expect((await readJson(claudeFile('hooks.disabled.json'))).hooks).toEqual({});
      expect((await readJson(claudeFile('settings.json'))).hooks).toEqual({ Stop: [{ hooks: [only] }] });
    });

    it('moving the only hook to local removes the event key from the shared file', async () => {
      await writeJson(claudeFile('settings.json'), { hooks: { Stop: [{ hooks: [only] }] } });
      const card = (await stopCards())[0];
      await harnessHookService.moveToLocal({
        source: card, expectedMtime: card.mtime, expectedVersion: card.version, config: { type: 'command', command: 'echo only' },
      });
      expect((await readJson(claudeFile('settings.json'))).hooks).toEqual({});
      expect((await readJson(claudeFile('settings.local.json'))).hooks.Stop).toEqual([{ hooks: [only] }]);
    });

    it('keeps the key while another group — even one the panel cannot show — remains', async () => {
      const http = { type: 'http', url: 'https://example.invalid' };
      await writeJson(claudeFile('settings.json'), { hooks: { Stop: [{ hooks: [only] }, { hooks: [http] }, { hooks: [other] }] } });
      let card = (await stopCards())[0];
      await harnessHookService.deleteHook({
        scope: 'project', projectSlug: 'slug', event: 'Stop', groupIndex: 0, hookIndex: 0,
        expectedMtime: card.mtime, expectedVersion: card.version,
      });
      expect((await readJson(claudeFile('settings.json'))).hooks.Stop).toEqual([{ hooks: [http] }, { hooks: [other] }]);
      card = (await stopCards())[0];
      expect(card.groupIndex).toBe(1);
      await harnessHookService.deleteHook({
        scope: 'project', projectSlug: 'slug', event: 'Stop', groupIndex: 1, hookIndex: 0,
        expectedMtime: card.mtime, expectedVersion: card.version,
      });
      expect((await readJson(claudeFile('settings.json'))).hooks.Stop).toEqual([{ hooks: [http] }]);
    });
  });

  describe('#27 the secret gate scans what the write lands', () => {
    const secretHook = { type: 'prompt', prompt: `use ${TOKEN}` };
    const clean = { type: 'command', command: 'echo clean' };

    beforeEach(() => writeJson(claudeFile('settings.json'), { hooks: { Stop: [{ hooks: [secretHook] }] } }));

    it('copies a clean user hook into a shared file another hook\'s secret is already in', async () => {
      await writeJson(path.join(userRoot, 'settings.json'), { hooks: { Stop: [{ hooks: [clean] }] } });
      await harnessHookService.copyHook({
        sourceScope: 'user', sourceEvent: 'Stop', sourceGroupIndex: 0, sourceHookIndex: 0,
        targetScope: 'project', targetProjectSlug: 'slug', onConflict: 'duplicate', acknowledgedWarning: true,
      });
      expect((await readJson(claudeFile('settings.json'))).hooks.Stop).toEqual([{ hooks: [secretHook] }, { hooks: [clean] }]);
    });

    it('creates and edits a clean hook there', async () => {
      const file = await fs.stat(claudeFile('settings.json'));
      const created = await harnessHookService.createHook({
        scope: 'project', projectSlug: 'slug', event: 'Stop', config: clean, expectedMtime: file.mtime.toISOString(),
      });
      const card = (await stopCards()).find((c) => c.groupIndex === created.newGroupIndex)!;
      await harnessHookService.updateHook(card, {
        config: { type: 'command', command: 'echo edited' }, expectedMtime: card.mtime, expectedVersion: card.version,
      });
      expect((await readJson(claudeFile('settings.json'))).hooks.Stop[1]).toEqual({ hooks: [{ type: 'command', command: 'echo edited' }] });
    });

    it('still refuses a hook that lands a secret, naming its field', async () => {
      const list = await harnessHookService.listCards('slug');
      await expect(
        harnessHookService.createHook({
          scope: 'project', projectSlug: 'slug', event: 'Stop', config: { type: 'command', command: `curl ${TOKEN}` },
          expectedMtime: list.cardsByEvent.Stop[0].mtime,
        }),
      ).rejects.toMatchObject({ code: 'HARNESS_SECRET_ON_SHARED', paths: ['hooks.Stop.1.hooks.0.command'] });
    });

    it('still refuses turning a secret hook back on into the shared file', async () => {
      await writeJson(claudeFile('settings.json'), { hooks: {} });
      await writeJson(claudeFile('hooks.disabled.json'), { hooks: { Stop: [{ hooks: [secretHook] }] } });
      const list = await harnessHookService.listCards('slug');
      const card = list.cardsByEvent.Stop[0];
      expect(card.disabledByBackup).toBe(true);
      await expect(
        harnessHookService.updateHook(card, {
          enabled: true, expectedMtime: card.mtime, expectedVersion: card.version,
          expectedBackupMtime: list.backupMtimeByScope.project, expectedBackupVersion: list.backupVersionByScope?.project,
        }),
      ).rejects.toMatchObject({ code: 'HARNESS_SECRET_ON_SHARED', paths: ['hooks.Stop.0.hooks.0.prompt'] });
      expect((await readJson(claudeFile('settings.json'))).hooks).toEqual({});
    });
  });
});
