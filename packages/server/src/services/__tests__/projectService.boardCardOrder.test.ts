/**
 * RU-09.2.2 v2 #6: the board saves only the dragged column, so the settings write merges
 * `boardCardOrder` per column — another device's arrangement of the other columns survives.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { projectService } from '../projectService.js';
import { encodeClaudeProjectSlug } from '../../utils/claudeProjectSlug.js';

let tmpHome: string;
let project: string;
let slug: string;
let prevHome: string | undefined;

const readOrder = async () =>
  (JSON.parse(await fs.readFile(path.join(project, '.hammoc', 'settings.json'), 'utf-8')) as {
    boardCardOrder?: Record<string, string[]>;
  }).boardCardOrder;

beforeEach(async () => {
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'card-order-home-'));
  project = await fs.mkdtemp(path.join(os.tmpdir(), 'card-order-proj-'));
  prevHome = process.env.HAMMOC_HOME_OVERRIDE;
  process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
  slug = encodeClaudeProjectSlug(project);
  const projectDir = path.join(projectService.getClaudeProjectsDir(), slug);
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, 'sessions-index.json'), JSON.stringify({ originalPath: project, entries: [] }), 'utf-8');
});

afterEach(async () => {
  if (prevHome === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = prevHome;
  await fs.rm(path.join(projectService.getClaudeProjectsDir(), slug), { recursive: true, force: true });
  await fs.rm(tmpHome, { recursive: true, force: true });
  await fs.rm(project, { recursive: true, force: true });
});

describe('boardCardOrder settings write', () => {
  it('merges a one-column save into the stored map instead of replacing it', async () => {
    await projectService.updateProjectSettings(slug, { boardCardOrder: { Open: ['a', 'b'] } });
    // Another device, whose screen still has an older Open order, drags only Done.
    await projectService.updateProjectSettings(slug, { boardCardOrder: { Done: ['x'] } });

    expect(await readOrder()).toEqual({ Open: ['a', 'b'], Done: ['x'] });
  });

  it('replaces the saved column, clears one column with [], and the whole map with null', async () => {
    await projectService.updateProjectSettings(slug, { boardCardOrder: { Open: ['a', 'b'], Done: ['x'] } });
    await projectService.updateProjectSettings(slug, { boardCardOrder: { Open: ['b', 'a'], Done: [] } });
    expect(await readOrder()).toEqual({ Open: ['b', 'a'], Done: [] });

    await projectService.updateProjectSettings(slug, { boardCardOrder: null });
    expect(await readOrder()).toBeUndefined();
  });
});
