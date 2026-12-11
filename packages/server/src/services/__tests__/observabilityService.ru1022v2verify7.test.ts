/**
 * RU-10.2.2 v2 verify7 regression new-A — a query never reaches past the retention window, so
 * the same filter answers the same before and after a prune (records past the window used to
 * show until the next append's prune deleted them).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { OBSERVABILITY_RETENTION_DAYS, type McpCallRecord } from '@hammoc/shared';
import { observabilityService } from '../observabilityService.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SLUG = 'ru1022v7-proj';
let tmpHome: string;

function rec(id: string, ageDays: number): McpCallRecord {
  return {
    id,
    projectSlug: SLUG,
    sessionId: 'sess',
    serverName: null,
    toolName: 'Read',
    startedAt: Date.now() - ageDays * DAY_MS,
    durationMs: 10,
    argBytes: 5,
    resultBytes: 5,
    success: true,
  };
}

const ids = async (sinceDays?: number) =>
  (await observabilityService.query(SLUG, sinceDays === undefined ? {} : { sinceDays })).timeline.map((r) => r.id).sort();

beforeEach(() => {
  tmpHome = fsSync.mkdtempSync(path.join(os.tmpdir(), 'obs-ru1022v7-'));
  vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
});

afterEach(() => {
  vi.restoreAllMocks();
  fsSync.rmSync(tmpHome, { recursive: true, force: true });
});

describe('RU-10.2.2 v2 verify7 new-A — query clamps to the retention window', () => {
  it('a not-yet-pruned file: a window wider than retention shows only records inside it, before and after a prune', async () => {
    const file = path.join(tmpHome, '.hammoc', 'observability', `${SLUG}.jsonl`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const beyond = OBSERVABILITY_RETENTION_DAYS + 10;
    const far = OBSERVABILITY_RETENTION_DAYS + 30;
    await fs.writeFile(
      file,
      [rec('d1', 1), rec('beyond', beyond), rec('far', far)].map((r) => `${JSON.stringify(r)}\n`).join(''),
      'utf8',
    );

    const before = { wide: await ids(OBSERVABILITY_RETENTION_DAYS + 60), huge: await ids(9999), dflt: await ids() };
    expect(before.wide).toEqual(['d1']);
    expect(before.huge).toEqual(['d1']);
    expect(before.dflt).toEqual(['d1']);

    await observabilityService.prune(SLUG);
    expect(await ids(OBSERVABILITY_RETENTION_DAYS + 60)).toEqual(before.wide);
    expect(await ids(9999)).toEqual(before.huge);
  });

  it('a window inside retention still cuts at that window', async () => {
    const file = path.join(tmpHome, '.hammoc', 'observability', `${SLUG}.jsonl`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, [rec('d1', 1), rec('d10', 10)].map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8');
    expect(await ids(7)).toEqual(['d1']);
    expect(await ids(OBSERVABILITY_RETENTION_DAYS)).toEqual(['d1', 'd10']);
  });
});
