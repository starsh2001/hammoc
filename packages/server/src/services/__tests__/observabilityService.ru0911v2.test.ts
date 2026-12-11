/**
 * RU-09.1.1 v2 #31 (MCP-call log branch) — a deleted project's log is removed, and an append or
 * prune queued before the removal does not bring the file back (a prune that rewrites outside
 * the shared chain would read before the removal and write after it).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { McpCallRecord } from '@hammoc/shared';
import { observabilityService } from '../observabilityService.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SLUG = 'ru0911-obs';
let tmpHome: string;

function rec(over: Partial<McpCallRecord>): McpCallRecord {
  return {
    id: 'tu_1',
    projectSlug: SLUG,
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

const file = () => path.join(tmpHome, '.hammoc', 'observability', `${SLUG}.jsonl`);
const exists = (p: string) => fs.access(p).then(() => true, () => false);

beforeEach(() => {
  tmpHome = fsSync.mkdtempSync(path.join(os.tmpdir(), 'obs-ru0911-'));
  vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
});

afterEach(() => {
  vi.restoreAllMocks();
  fsSync.rmSync(tmpHome, { recursive: true, force: true });
});

describe('RU-09.1.1 v2 #31 — forgetProject', () => {
  it('removes the log; appends and prunes queued before it do not recreate it', async () => {
    await fs.mkdir(path.dirname(file()), { recursive: true });
    // An expired record makes the prune rewrite the file — the shape that could resurrect it.
    await fs.writeFile(file(), [rec({ id: 'old', startedAt: Date.now() - 400 * DAY_MS }), rec({ id: 'kept' })]
      .map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8');

    const queued = [observabilityService.prune(SLUG), observabilityService.recordCall(rec({ id: 'late' }))];
    const forgot = observabilityService.forgetProject(SLUG);
    const after = observabilityService.prune(SLUG);
    await Promise.all([...queued, forgot, after]);

    expect(await exists(file())).toBe(false);
    expect((await observabilityService.query(SLUG)).timeline).toEqual([]);
  });

  it('a project with no log is a success, and later appends still land', async () => {
    await expect(observabilityService.forgetProject(SLUG)).resolves.toBeUndefined();
    await observabilityService.recordCall(rec({ id: 'next' }));
    expect((await observabilityService.query(SLUG)).timeline.map((r) => r.id)).toEqual(['next']);
  });

  it('a failed removal is reported to the caller and does not block later appends', async () => {
    await observabilityService.recordCall(rec({ id: 'first' }));
    const spy = vi.spyOn(fs, 'rm').mockRejectedValueOnce(Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }));
    await expect(observabilityService.forgetProject(SLUG)).rejects.toThrow(/EBUSY/);
    spy.mockRestore();
    await observabilityService.recordCall(rec({ id: 'second' }));
    expect((await observabilityService.query(SLUG)).timeline.map((r) => r.id).sort()).toEqual(['first', 'second']);
  });
});
