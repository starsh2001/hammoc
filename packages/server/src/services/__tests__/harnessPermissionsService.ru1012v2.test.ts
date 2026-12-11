/**
 * RU-10.1.2 v2 verdict regressions for the permission-rule writer (#11 #16 #17).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { HARNESS_ERRORS } from '@hammoc/shared';

vi.mock('../projectService.js', () => ({
  projectService: { resolveOriginalPath: vi.fn() },
}));
vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
}));

import { projectService } from '../projectService.js';
import { harnessService } from '../harnessService.js';
import { patchPermissionSettings, readPermissionSettings } from '../harnessPermissionsService.js';

describe('harnessPermissionsService — RU-10.1.2 v2', () => {
  let tmpProject: string;
  let tmpHome: string;
  const userSettings = () => path.join(tmpHome, 'settings.json');

  beforeEach(async () => {
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'perm1012-proj-'));
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'perm1012-home-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.mocked(projectService.resolveOriginalPath).mockResolvedValue(tmpProject);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpProject, { recursive: true, force: true });
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('#17: an unreadable (UTF-16) settings file reads as unreadable and is never rewritten', async () => {
    const utf16 = Buffer.from('\uFEFF{ "model": "opus", "env": { "A": "1" } }', 'utf16le');
    await fs.writeFile(userSettings(), utf16);
    expect(await readPermissionSettings('user')).toMatchObject({ exists: true, unreadable: true });
    await expect(
      patchPermissionSettings({ scope: 'user', permissions: { defaultMode: 'plan' } }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_PARSE_ERROR.code });
    expect(Buffer.compare(await fs.readFile(userSettings()), utf16)).toBe(0);
  });

  it('#16: a settings file another writer creates after the read is not overwritten', async () => {
    const realWrite = harnessService.write.bind(harnessService);
    vi.spyOn(harnessService, 'write').mockImplementation(async (ref, body, options) => {
      await fs.writeFile(userSettings(), '{ "model": "opus" }');
      return realWrite(ref, body, options);
    });
    await expect(
      patchPermissionSettings({ scope: 'user', permissions: { defaultMode: 'plan' } }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
    expect(await fs.readFile(userSettings(), 'utf-8')).toBe('{ "model": "opus" }');
  });

  it('#11: a settings file with a BOM is read and patched like any other', async () => {
    await fs.writeFile(userSettings(), '\uFEFF{ "permissions": { "allow": ["Read"] } }');
    expect(await readPermissionSettings('user')).toMatchObject({ permissions: { allow: ['Read'] } });
    await patchPermissionSettings({ scope: 'user', permissions: { defaultMode: 'plan' } });
    const text = await fs.readFile(userSettings(), 'utf-8');
    expect(text.startsWith('\uFEFF')).toBe(true);
    expect(JSON.parse(text.slice(1)).permissions).toEqual({ allow: ['Read'], defaultMode: 'plan' });
  });
});
