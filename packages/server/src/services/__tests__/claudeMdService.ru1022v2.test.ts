/**
 * RU-10.2.2 v2 verdict regressions — CLAUDE.md: concurrent saves (#3) and the 1MB
 * display cut that a save wrote back (#15).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { HARNESS_ERRORS } from '@hammoc/shared';
import { claudeMdService } from '../claudeMdService.js';
import { projectService } from '../projectService.js';

describe('RU-10.2.2 v2 — claudeMdService', () => {
  let tmpHome: string;
  let tmpProject: string;
  let file: string;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'claudemd-ru1022-home-'));
    tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'claudemd-ru1022-proj-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
    file = path.join(tmpProject, 'CLAUDE.md');
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(tmpProject, { recursive: true, force: true });
  });

  it('#3 two saves holding the same mtime: the second is STALE_WRITE, not a silent overwrite', async () => {
    await fs.writeFile(file, 'base\n', 'utf-8');
    const old = new Date('2020-01-01T00:00:00.000Z');
    await fs.utimes(file, old, old);
    const mtime = (await fs.stat(file)).mtime.toISOString();

    const ref = { scope: 'project' as const, projectSlug: 'p' };
    const results = await Promise.allSettled([
      claudeMdService.write(ref, { content: 'A\n', expectedMtime: mtime }),
      claudeMdService.write(ref, { content: 'B\n', expectedMtime: mtime }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code });
  });

  it('#15 a CLAUDE.md over 1MB reads whole, so editing and saving it keeps the tail', async () => {
    const head = '# Big\n' + 'x'.repeat(1_100_000);
    const tail = '\nTAIL-MARKER 끝\n';
    await fs.writeFile(file, head + tail, 'utf-8');

    const read = await claudeMdService.read({ scope: 'project', projectSlug: 'p' });
    expect(read.isTruncated).toBe(false);
    expect(read.content).toBe(head + tail);

    await claudeMdService.write(
      { scope: 'project', projectSlug: 'p' },
      { content: read.content!.replace('# Big', '# Bigger'), expectedMtime: read.mtime },
    );
    expect((await fs.readFile(file, 'utf-8')).endsWith(tail)).toBe(true);
  });
});
