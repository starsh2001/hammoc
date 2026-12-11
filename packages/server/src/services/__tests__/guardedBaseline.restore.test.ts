/**
 * Story 62.2 (AC 8, AC 10 ⑹): what an in-place restore leaves behind, judged by the real
 * services. A restore writes snapshot files back in place (restic — simulated here by
 * copying the snapshot's files); it never accepts anything itself:
 *   - restored together with the baseline (the same snapshot) → values match, no notice;
 *   - project files restored alone → what differs from the live baseline waits for a person;
 *   - no baseline on disk after the restore → silent adoption, like any existing project.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { guardedBaselineService } from '../guardedBaselineService.js';
import { projectService } from '../projectService.js';

let tmpHome: string;
let project: string;
let snapshot: string;
let prevHome: string | undefined;

const settingsFile = () => path.join(project, '.hammoc', 'settings.json');

async function copyDir(src: string, dst: string): Promise<void> {
  await fs.rm(dst, { recursive: true, force: true });
  await fs.cp(src, dst, { recursive: true });
}

beforeEach(async () => {
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'guarded-restore-home-'));
  project = await fs.mkdtemp(path.join(os.tmpdir(), 'guarded-restore-proj-'));
  snapshot = await fs.mkdtemp(path.join(os.tmpdir(), 'guarded-restore-snap-'));
  prevHome = process.env.HAMMOC_HOME_OVERRIDE;
  process.env.HAMMOC_HOME_OVERRIDE = tmpHome;

  // State at backup time: accepted "plan".
  await projectService.writeProjectSettings(project, { permissionModeOverride: 'plan' });
  await fs.cp(path.join(project, '.hammoc'), path.join(snapshot, 'project-hammoc'), { recursive: true });
  await fs.cp(guardedBaselineService.dirFor(project), path.join(snapshot, 'guarded'), { recursive: true });

  // Later, a person changes it through Hammoc: accepted "acceptEdits".
  await projectService.writeProjectSettings(project, { permissionModeOverride: 'acceptEdits' });
});

afterEach(async () => {
  if (prevHome === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = prevHome;
  for (const dir of [tmpHome, project, snapshot]) await fs.rm(dir, { recursive: true, force: true });
});

describe('restore × guarded baseline', () => {
  it('restored together from the same snapshot: the values match their baseline', async () => {
    await copyDir(path.join(snapshot, 'project-hammoc'), path.join(project, '.hammoc'));
    await copyDir(path.join(snapshot, 'guarded'), guardedBaselineService.dirFor(project));
    expect(await projectService.getEffectivePermissionMode(project)).toBe('plan');
    expect((await guardedBaselineService.read(project, 'settings'))?.pending).toEqual({});
  });

  it('project files restored alone: the restored value waits for a person, the live accepted value stands', async () => {
    await copyDir(path.join(snapshot, 'project-hammoc'), path.join(project, '.hammoc'));
    expect(JSON.parse(await fs.readFile(settingsFile(), 'utf-8')).permissionModeOverride).toBe('plan');
    expect(await projectService.getEffectivePermissionMode(project)).toBe('acceptEdits');
    expect((await guardedBaselineService.read(project, 'settings'))?.pending.permissionModeOverride?.value).toBe('plan');
  });

  it('no baseline after the restore (a wiped home, an old snapshot without one): silent adoption', async () => {
    await guardedBaselineService.remove(project);
    await copyDir(path.join(snapshot, 'project-hammoc'), path.join(project, '.hammoc'));
    expect(await projectService.getEffectivePermissionMode(project)).toBe('plan');
    expect((await guardedBaselineService.read(project, 'settings'))?.pending).toEqual({});
  });
});
