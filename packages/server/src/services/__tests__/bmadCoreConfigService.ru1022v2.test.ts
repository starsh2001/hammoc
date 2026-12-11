/**
 * RU-10.2.2 v2 verdict regression — BMad core-config: the mtime check and the write it
 * guards are one unit (#3).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { bmadCoreConfigService } from '../bmadCoreConfigService.js';
import { projectService } from '../projectService.js';

describe('RU-10.2.2 v2 — bmadCoreConfigService', () => {
  let tmpProject: string;
  let configPath: string;

  beforeEach(async () => {
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'bmadcfg-ru1022-'));
    await fs.mkdir(path.join(tmpProject, '.bmad-core'), { recursive: true });
    configPath = path.join(tmpProject, '.bmad-core', 'core-config.yaml');
    await fs.writeFile(configPath, 'devStoryLocation: docs/stories\n', 'utf-8');
    const old = new Date('2020-01-01T00:00:00.000Z');
    await fs.utimes(configPath, old, old);
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  it('#3 two raw saves holding the same mtime: the second is STALE_WRITE, not a silent overwrite', async () => {
    const mtime = (await fs.stat(configPath)).mtime.toISOString();
    const results = await Promise.allSettled([
      bmadCoreConfigService.writeRaw('p', 'devStoryLocation: a\n', mtime),
      bmadCoreConfigService.writeRaw('p', 'devStoryLocation: b\n', mtime),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
  });
});
