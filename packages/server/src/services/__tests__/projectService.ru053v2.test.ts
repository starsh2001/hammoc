/**
 * RU-05.3 v2 #1·#5: the values a project permission judgment reads, and a save bound to them —
 * the global setting read strictly (a transient read failure throws instead of answering the
 * defaults), and a save refused when the project's own values or the global ones it follows
 * moved after the judgment. Real temp project + temp `~/.hammoc` (projectService.guarded's).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { PERMISSION_CHANGED_MEANWHILE, projectService } from '../projectService.js';
import { preferencesService } from '../preferencesService.js';
import { encodeClaudeProjectSlug } from '../../utils/claudeProjectSlug.js';

let tmpHome: string;
let project: string;
let slug: string;
let prevHome: string | undefined;

const settingsFile = () => path.join(project, '.hammoc', 'settings.json');
const readSettings = async () => JSON.parse(await fs.readFile(settingsFile(), 'utf-8')) as Record<string, unknown>;

beforeEach(async () => {
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ru053-home-'));
  project = await fs.mkdtemp(path.join(os.tmpdir(), 'ru053-proj-'));
  prevHome = process.env.HAMMOC_HOME_OVERRIDE;
  process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
  slug = encodeClaudeProjectSlug(project);
  const projectDir = path.join(projectService.getClaudeProjectsDir(), slug);
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, 'sessions-index.json'), JSON.stringify({ originalPath: project, entries: [] }), 'utf-8');
  await preferencesService.writePreferences({ permissionMode: 'bypassPermissions' });
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = prevHome;
  await fs.rm(path.join(projectService.getClaudeProjectsDir(), slug), { recursive: true, force: true });
  await fs.rm(tmpHome, { recursive: true, force: true });
  await fs.rm(project, { recursive: true, force: true });
});

describe('getProjectPermissionValues (RU-05.3 v2 #1)', () => {
  it('reports the own and the effective values, following the global setting when the project has none', async () => {
    expect(await projectService.getProjectPermissionValues(slug)).toMatchObject({ effectivePermissionMode: 'bypassPermissions' });
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'plan' });
    expect(await projectService.getProjectPermissionValues(slug)).toMatchObject({ permissionModeOverride: 'plan', effectivePermissionMode: 'plan' });
  });

  it('a transient read failure of the global setting throws — never the defaults', async () => {
    vi.spyOn(preferencesService, 'readPreferences').mockResolvedValue({ permissionMode: 'auto' });
    vi.spyOn(preferencesService, 'readPreferencesStrict').mockRejectedValue(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }));
    await expect(projectService.getProjectPermissionValues(slug)).rejects.toThrow('EBUSY');
  });
});

describe('updateProjectSettings bound to judged permission values (RU-05.3 v2 #5)', () => {
  it('saves while the judged values still hold', async () => {
    const judged = await projectService.getProjectPermissionValues(slug);
    await projectService.updateProjectSettings(slug, { permissionModeOverride: 'acceptEdits' }, { expectPermissionValues: judged });
    expect((await readSettings()).permissionModeOverride).toBe('acceptEdits');
  });

  it("refuses when the project's own value moved after the judgment — the person's value stays", async () => {
    await projectService.writeProjectSettings(project, { permissionModeOverride: 'bypassPermissions' });
    const judged = await projectService.getProjectPermissionValues(slug);
    await projectService.updateProjectSettings(slug, { permissionModeOverride: 'plan' }); // a person, meanwhile
    await expect(
      projectService.updateProjectSettings(slug, { permissionModeOverride: 'acceptEdits' }, { expectPermissionValues: judged }),
    ).rejects.toMatchObject({ code: PERMISSION_CHANGED_MEANWHILE });
    expect((await readSettings()).permissionModeOverride).toBe('plan');
  });

  it('refuses when the global value the project follows moved after the judgment', async () => {
    const judged = await projectService.getProjectPermissionValues(slug); // follows bypassPermissions
    await preferencesService.writePreferences({ permissionMode: 'plan' }); // a person, meanwhile
    await expect(
      projectService.updateProjectSettings(slug, { permissionModeOverride: 'acceptEdits' }, { expectPermissionValues: judged }),
    ).rejects.toMatchObject({ code: PERMISSION_CHANGED_MEANWHILE });
    expect((await projectService.getProjectPermissionValues(slug)).effectivePermissionMode).toBe('plan');
  });
});
