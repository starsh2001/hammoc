/**
 * harnessTranscriptRetentionService — the user-scope `cleanupPeriodDays` key of
 * ~/.claude/settings.json (how long Claude Code keeps chat transcripts).
 *
 * User scope is redirected via HAMMOC_HARNESS_HOME_OVERRIDE; the project root
 * is a temp dir behind a mocked projectService (the output style suite's setup).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { harnessTranscriptRetentionService as service } from '../harnessTranscriptRetentionService.js';
import { projectService } from '../projectService.js';

const SLUG = 'proj';

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, 'utf-8');
}

describe('harnessTranscriptRetentionService', () => {
  let tmpHome: string;
  let tmpProject: string;
  const userFile = () => path.join(tmpHome, 'settings.json');

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'htr-user-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'htr-project-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  it('reads an absent settings file as "not set" (engine default)', async () => {
    await expect(service.get(SLUG)).resolves.toEqual({ mtime: '', version: '', userFileInvalid: false, overrides: [], engineSkipped: [] });
  });

  it('writes only its key — other settings and the layout survive — and reads it back (a commented file: RU-10.1.2 v2 #18)', async () => {
    await write(userFile(), '{\n  "hooks": {},\n  "autoUpdatesChannel": "latest"\n}\n');
    const before = await service.get(SLUG);

    const res = await service.update({ days: 3650, expectedMtime: before.mtime }, SLUG);

    expect(res.success).toBe(true);
    const text = await fs.readFile(userFile(), 'utf-8');
    expect(text).toContain('  "hooks": {},\n');
    expect(text).toContain('"autoUpdatesChannel": "latest"');
    expect(text).toContain('"cleanupPeriodDays": 3650');
    await expect(service.get(SLUG)).resolves.toMatchObject({ userDays: 3650, mtime: res.mtime, userFileInvalid: false });
  });

  it('creates the settings file when there is none', async () => {
    await fs.rm(tmpHome, { recursive: true, force: true });
    await service.update({ days: 365 }, SLUG);
    expect(JSON.parse(await fs.readFile(userFile(), 'utf-8'))).toEqual({ cleanupPeriodDays: 365 });
  });

  it('null removes the key; with no file it creates nothing', async () => {
    await service.update({ days: null }, SLUG);
    await expect(fs.access(userFile())).rejects.toBeTruthy();

    await write(userFile(), JSON.stringify({ cleanupPeriodDays: 90, autoUpdatesChannel: 'latest' }, null, 2));
    await service.update({ days: null }, SLUG);
    expect(JSON.parse(await fs.readFile(userFile(), 'utf-8'))).toEqual({ autoUpdatesChannel: 'latest' });
  });

  it('refuses a stale expectedMtime and leaves the file alone', async () => {
    await write(userFile(), JSON.stringify({ cleanupPeriodDays: 30 }));
    await expect(service.update({ days: 3650, expectedMtime: '2000-01-01T00:00:00.000Z' }, SLUG)).rejects.toMatchObject({
      code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code,
    });
    expect(JSON.parse(await fs.readFile(userFile(), 'utf-8'))).toEqual({ cleanupPeriodDays: 30 });
  });

  // RU-15.1 v2 #3: on a coarse-mtime volume (FAT32 / exFAT 2 s) an external write in the same
  // tick keeps the mtime; the mtime-only check let the save overwrite it.
  it('RU-15.1 v2 #3: refuses a same-mtime external write by the content version it read', async () => {
    await write(userFile(), JSON.stringify({ cleanupPeriodDays: 30 }));
    const read = await service.get(SLUG);
    const keptAt = new Date(read.mtime);
    await fs.writeFile(userFile(), JSON.stringify({ cleanupPeriodDays: 45 }), 'utf-8');
    await fs.utimes(userFile(), keptAt, keptAt); // the coarse clock shows the same tick
    const now = await service.get(SLUG);
    expect(now.mtime).toBe(read.mtime);
    await expect(
      service.update({ days: 3650, expectedMtime: read.mtime, expectedVersion: read.version }, SLUG),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code, currentMtime: read.mtime, currentVersion: now.version });
    expect(JSON.parse(await fs.readFile(userFile(), 'utf-8'))).toEqual({ cleanupPeriodDays: 45 });

    // Saved on the version it now reads, the change goes through and names the written version.
    const saved = await service.update({ days: 3650, expectedMtime: now.mtime, expectedVersion: now.version }, SLUG);
    expect(saved.version).toBe((await service.get(SLUG)).version);
  });

  it('flags an unparseable settings file and never rewrites it', async () => {
    await write(userFile(), '{ "hooks": ');
    await expect(service.get(SLUG)).resolves.toMatchObject({ userFileInvalid: true });
    await expect(service.update({ days: 3650 }, SLUG)).rejects.toBeTruthy();
    expect(await fs.readFile(userFile(), 'utf-8')).toBe('{ "hooks": ');
  });

  it('reads a value the engine would reject (0, a string) as not set', async () => {
    await write(userFile(), JSON.stringify({ cleanupPeriodDays: 0 }));
    expect((await service.get(SLUG)).userDays).toBeUndefined();
    await write(userFile(), JSON.stringify({ cleanupPeriodDays: '30' }));
    expect((await service.get(SLUG)).userDays).toBeUndefined();
  });

  it("reports this project's own values, which win for engines started there", async () => {
    await write(path.join(tmpProject, '.claude', 'settings.json'), JSON.stringify({ cleanupPeriodDays: 7 }));
    await write(path.join(tmpProject, '.claude', 'settings.local.json'), JSON.stringify({ cleanupPeriodDays: 14 }));
    await expect(service.get(SLUG)).resolves.toMatchObject({
      overrides: [
        { target: 'local', days: 14 },
        { target: 'project', days: 7 },
      ],
    });
  });
});
