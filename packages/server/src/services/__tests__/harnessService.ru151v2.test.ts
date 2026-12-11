/**
 * Story 65.4 — RU-15.1 v2 #3 (hole 2, coarse mtime) regression tests for the
 * harness write primitive every harness editor goes through. A write that
 * kept the mtime (FAT32 / exFAT 2 s tick, some SMB shares) is simulated by
 * restoring the previous mtime with `utimes` after the external write. Each
 * case fails on the pre-fix code (mtime-only comparison).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { HARNESS_ERRORS, type HarnessPathRef } from '@hammoc/shared';
import { harnessService } from '../harnessService.js';
import { contentVersion } from '../../utils/contentVersion.js';

const REF: HarnessPathRef = { scope: 'user', relativePath: 'settings.json' };

/** Rewrite the file as an external editor would, keeping its mtime. */
async function externalWriteKeepingMtime(file: string, content: string): Promise<void> {
  const before = await fs.stat(file);
  await fs.writeFile(file, content, 'utf-8');
  await fs.utimes(file, before.atime, before.mtime);
}

describe('RU-15.1 v2 #3 — harness writes check the content version', () => {
  let base: string;
  let file: string;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'ru151v2-harness-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = base;
    file = path.join(base, 'settings.json');
    await fs.writeFile(file, '{\n  "a": 1\n}\n', 'utf-8');
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    await fs.rm(base, { recursive: true, force: true });
  });

  it('read names the content version; a write that kept the mtime is refused by it', async () => {
    const read = await harnessService.read(REF);
    expect(read.version).toBe(contentVersion('{\n  "a": 1\n}\n'));

    await externalWriteKeepingMtime(file, '{\n  "a": 2\n}\n');
    expect((await fs.stat(file)).mtime.toISOString()).toBe(read.mtime);

    await expect(
      harnessService.write(REF, { content: '{\n  "a": 3\n}\n', expectedMtime: read.mtime, expectedVersion: read.version }),
    ).rejects.toMatchObject({
      code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code,
      currentMtime: read.mtime,
      currentVersion: contentVersion('{\n  "a": 2\n}\n'),
    });
    expect(await fs.readFile(file, 'utf-8')).toBe('{\n  "a": 2\n}\n');
  });

  it('a write returns the version of what it wrote — the next write guards with it', async () => {
    const read = await harnessService.read(REF);
    const written = await harnessService.write(REF, { content: 'x', expectedMtime: read.mtime, expectedVersion: read.version });
    expect(written.version).toBe(contentVersion('x'));
    const again = await harnessService.write(REF, { content: 'y', expectedMtime: written.mtime, expectedVersion: written.version });
    expect(again.version).toBe(contentVersion('y'));
  });

  it('a structured patch is refused when the caller read an older content at the same mtime', async () => {
    const read = await harnessService.read(REF);
    await externalWriteKeepingMtime(file, '{\n  "a": 2\n}\n');

    await expect(
      harnessService.patchStructured(REF, {
        format: 'jsonc',
        ops: [{ path: ['b'], value: true }],
        expectedMtime: read.mtime,
        expectedVersion: read.version,
      }),
    ).rejects.toMatchObject({ code: HARNESS_ERRORS.HARNESS_STALE_WRITE.code, currentVersion: contentVersion('{\n  "a": 2\n}\n') });
    expect(await fs.readFile(file, 'utf-8')).toBe('{\n  "a": 2\n}\n');
  });

  it('an mtime-only caller (older client) keeps the mtime comparison', async () => {
    const read = await harnessService.read(REF);
    const written = await harnessService.write(REF, { content: 'z', expectedMtime: read.mtime });
    expect(written.version).toBe(contentVersion('z'));
  });
});
