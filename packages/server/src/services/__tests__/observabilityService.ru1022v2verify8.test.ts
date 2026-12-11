/**
 * RU-10.2.2 v2 #27 regression (owner answer ⓐ, 2026-11-06) — the log keeps every period the panel
 * offers (7 / 30 / 90 days): a record 89 days old survives the prune an append runs and answers the
 * 90-day window. A query naming no window still covers the panel's default 30 days, so the first
 * read the panel makes shows what its period select says.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { McpCallRecord } from '@hammoc/shared';
import { observabilityService } from '../observabilityService.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SLUG = 'ru1022v8-proj';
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

async function seed(records: McpCallRecord[]): Promise<void> {
  const file = path.join(tmpHome, '.hammoc', 'observability', `${SLUG}.jsonl`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, records.map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8');
}

beforeEach(() => {
  tmpHome = fsSync.mkdtempSync(path.join(os.tmpdir(), 'obs-ru1022v8-'));
  vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
});

afterEach(() => {
  vi.restoreAllMocks();
  fsSync.rmSync(tmpHome, { recursive: true, force: true });
});

describe('RU-10.2.2 v2 #27 — retention covers the 90-day period', () => {
  it('an 89-day-old record survives a prune and answers the 90-day window', async () => {
    await seed([rec('d1', 1), rec('d40', 40), rec('d89', 89), rec('d100', 100)]);

    expect(await ids(90)).toEqual(['d1', 'd40', 'd89']);
    await observabilityService.prune(SLUG);
    expect(await ids(90)).toEqual(['d1', 'd40', 'd89']);
    expect(await ids(9999)).toEqual(['d1', 'd40', 'd89']);
  });

  it("an append's prune keeps records inside 90 days", async () => {
    await seed([rec('d60', 60), rec('d120', 120)]);
    await observabilityService.recordCall(rec('new', 0));
    await observabilityService.prune(SLUG);
    expect(await ids(90)).toEqual(['d60', 'new']);
  });

  it('a query naming no window covers the default 30 days, not the whole retention window', async () => {
    await seed([rec('d1', 1), rec('d29', 29), rec('d40', 40)]);
    expect(await ids()).toEqual(['d1', 'd29']);
    expect(await ids(30)).toEqual(['d1', 'd29']);
  });
});
