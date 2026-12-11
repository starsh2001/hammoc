/**
 * Story 61.10: the permission-rules service on real files — reads the three settings files'
 * `permissions` objects, writes only `['permissions', <sub-key>]` paths (JSONC comments and the
 * file's other keys kept, null removes a sub-key), and creates a missing file and its folder.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';

vi.mock('../projectService.js', () => ({
  projectService: { resolveOriginalPath: vi.fn() },
}));
vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
}));

import { projectService } from '../projectService.js';
import { patchPermissionSettings, readAllPermissionSettings, readPermissionSettings } from '../harnessPermissionsService.js';

describe('harnessPermissionsService (Story 61.10 AC 6)', () => {
  let tmpProject: string;
  let tmpHome: string;

  beforeEach(async () => {
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'perm-proj-'));
    tmpHome = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'perm-home-')), 'claude-root');
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.mocked(projectService.resolveOriginalPath).mockResolvedValue(tmpProject);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    await fs.rm(tmpProject, { recursive: true, force: true });
    await fs.rm(path.dirname(tmpHome), { recursive: true, force: true });
  });

  it('reads the three files, a missing one as exists: false', async () => {
    await fs.mkdir(path.join(tmpProject, '.claude'), { recursive: true });
    await fs.writeFile(path.join(tmpProject, '.claude', 'settings.json'), '{ "permissions": { "defaultMode": "plan", "allow": ["Bash(ls)"] } }');
    const files = await readAllPermissionSettings('proj');
    expect(files.map((f) => [f.scope, f.exists])).toEqual([['user', false], ['project', true], ['local', false]]);
    expect(files[1]).toMatchObject({ path: '.claude/settings.json', permissions: { defaultMode: 'plan', allow: ['Bash(ls)'] } });
  });

  it('writes only the permissions.defaultMode path — the layout, the other sub-keys and the other keys stay (a commented file: RU-10.1.2 v2 #18)', async () => {
    await fs.mkdir(tmpHome, { recursive: true });
    const before = '{\n  "model": "opus",\n  "permissions": { "allow": ["Read"], "defaultMode": "acceptEdits" }\n}\n';
    await fs.writeFile(path.join(tmpHome, 'settings.json'), before);
    const res = await patchPermissionSettings({ scope: 'user', permissions: { defaultMode: 'plan' } });
    const after = await fs.readFile(path.join(tmpHome, 'settings.json'), 'utf-8');
    expect(after).toContain('  "model": "opus",\n');
    expect(after).toContain('"allow": ["Read"]');
    expect(after).toMatch(/"defaultMode": "plan"/);
    expect(JSON.parse(after)).not.toHaveProperty('defaultMode'); // never a top-level key
    expect(res).toMatchObject({ scope: 'user', created: false, permissions: { defaultMode: 'plan', allow: ['Read'] } });
  });

  it('null removes that sub-key only', async () => {
    await fs.mkdir(tmpHome, { recursive: true });
    await fs.writeFile(path.join(tmpHome, 'settings.json'), '{ "permissions": { "allow": ["Read"], "deny": ["Bash(rm:*)"] } }');
    await patchPermissionSettings({ scope: 'user', permissions: { deny: null } });
    expect((await readPermissionSettings('user')).permissions).toEqual({ allow: ['Read'] });
  });

  it('a missing file is created with its folder; removals alone never create one', async () => {
    const none = await patchPermissionSettings({ scope: 'user', permissions: { allow: null } });
    expect(none).toMatchObject({ created: false, mtime: '' });
    await expect(fs.stat(tmpHome)).rejects.toThrow();

    const res = await patchPermissionSettings({ scope: 'local', projectSlug: 'proj', permissions: { allow: ['Read'] } });
    expect(res.created).toBe(true);
    const text = await fs.readFile(path.join(tmpProject, '.claude', 'settings.local.json'), 'utf-8');
    expect(JSON.parse(text)).toEqual({ permissions: { allow: ['Read'] } });
  });

  it('a stale expectedMtime is refused before anything is written', async () => {
    await fs.mkdir(tmpHome, { recursive: true });
    await fs.writeFile(path.join(tmpHome, 'settings.json'), '{}');
    await expect(patchPermissionSettings({ scope: 'user', permissions: { allow: ['Read'] }, expectedMtime: '2000-01-01T00:00:00.000Z' })).rejects.toMatchObject({
      code: 'HARNESS_STALE_WRITE',
    });
    expect(await fs.readFile(path.join(tmpHome, 'settings.json'), 'utf-8')).toBe('{}');
  });

  // RU-15.1 v2 #3: on a coarse-mtime volume an external write in the same tick keeps the mtime.
  it('RU-15.1 v2 #3: a same-mtime external write is refused by the content version the caller read', async () => {
    await fs.mkdir(tmpHome, { recursive: true });
    const file = path.join(tmpHome, 'settings.json');
    await fs.writeFile(file, '{ "permissions": { "allow": ["Read"] } }');
    const read = await readPermissionSettings('user');
    expect(read.version).toMatch(/^\d+:[0-9a-f]{32}$/);
    const keptAt = new Date(read.mtime);
    await fs.writeFile(file, '{ "permissions": { "allow": ["Read", "Edit"] } }');
    await fs.utimes(file, keptAt, keptAt); // the coarse clock shows the same tick
    const now = await readPermissionSettings('user');
    expect(now.mtime).toBe(read.mtime);
    await expect(
      patchPermissionSettings({ scope: 'user', permissions: { deny: ['Bash'] }, expectedMtime: read.mtime, expectedVersion: read.version }),
    ).rejects.toMatchObject({ code: 'HARNESS_STALE_WRITE', currentMtime: read.mtime, currentVersion: now.version });
    expect(await fs.readFile(file, 'utf-8')).toBe('{ "permissions": { "allow": ["Read", "Edit"] } }');

    const saved = await patchPermissionSettings({ scope: 'user', permissions: { deny: ['Bash'] }, expectedMtime: now.mtime, expectedVersion: now.version });
    expect(saved.version).toBe((await readPermissionSettings('user')).version);
  });
});
