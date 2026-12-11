/**
 * RU-10.2.2 v2 verdict regression #13 — one failed prune must not leave the shared append
 * chain rejected (which silently skipped every later append until a restart).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { McpCallRecord } from '@hammoc/shared';
import { observabilityService } from '../observabilityService.js';

const DAY_MS = 24 * 60 * 60 * 1000;
let tmpHome: string;

function rec(over: Partial<McpCallRecord>): McpCallRecord {
  return {
    id: 'tu_1',
    projectSlug: 'ru1022-proj',
    sessionId: 'sess',
    serverName: null,
    toolName: 'Read',
    startedAt: Date.now(),
    durationMs: 10,
    argBytes: 5,
    resultBytes: 5,
    success: true,
    ...over,
  };
}

beforeEach(() => {
  tmpHome = fsSync.mkdtempSync(path.join(os.tmpdir(), 'obs-ru1022-'));
  vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
});

afterEach(() => {
  vi.restoreAllMocks();
  fsSync.rmSync(tmpHome, { recursive: true, force: true });
});

describe('RU-10.2.2 v2 #13 — prune failure', () => {
  it('a prune whose rewrite fails reports the error, and later appends still land', async () => {
    const file = path.join(tmpHome, '.hammoc', 'observability', 'ru1022-proj.jsonl');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${JSON.stringify(rec({ id: 'old', startedAt: Date.now() - 400 * DAY_MS }))}\n`, 'utf8');

    const realWriteFile = fs.writeFile;
    const spy = vi.spyOn(fs, 'writeFile').mockImplementationOnce(async () => {
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    });
    await expect(observabilityService.prune('ru1022-proj')).rejects.toThrow(/EBUSY/);
    spy.mockImplementation(realWriteFile as typeof fs.writeFile);

    await observabilityService.recordCall(rec({ id: 'after-failure' }));
    // A prune queued behind the append's own (throttled) prune — runs once both are done.
    await observabilityService.prune('ru1022-proj');
    const ids = (await fs.readFile(file, 'utf8')).trim().split('\n').map((l) => (JSON.parse(l) as McpCallRecord).id);
    expect(ids).toEqual(['after-failure']);
  });
});
