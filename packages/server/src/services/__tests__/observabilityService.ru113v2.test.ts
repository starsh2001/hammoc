/**
 * RU-11.3 v2 #27 — the call log answer carries the (server, tool) pairs of the
 * period before the server / tool filters, so the panel's choices do not shrink
 * to the filtered result.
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
    projectSlug: 'ru113-proj',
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

async function seed(records: McpCallRecord[]) {
  const file = path.join(tmpHome, '.hammoc', 'observability', 'ru113-proj.jsonl');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

beforeEach(() => {
  tmpHome = fsSync.mkdtempSync(path.join(os.tmpdir(), 'obs-ru113-'));
  vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
});

afterEach(() => {
  vi.restoreAllMocks();
  fsSync.rmSync(tmpHome, { recursive: true, force: true });
});

describe('RU-11.3 v2 #27 — facets ignore the server / tool filters', () => {
  it('a server filter still reports every server and tool of the period', async () => {
    await seed([
      rec({ id: 'a', serverName: 'pw', toolName: 'mcp__pw__click' }),
      rec({ id: 'b', serverName: 'hammoc', toolName: 'mcp__hammoc__list' }),
      rec({ id: 'c', serverName: null, toolName: 'Bash' }),
      rec({ id: 'old', serverName: 'gone', toolName: 'mcp__gone__x', startedAt: Date.now() - 20 * DAY_MS }),
    ]);
    const res = await observabilityService.query('ru113-proj', { server: 'pw', sinceDays: 7 });
    expect(res.aggregates.map((a) => a.serverName)).toEqual(['pw']);
    expect(res.facets).toEqual(
      expect.arrayContaining([
        { serverName: 'pw', toolName: 'mcp__pw__click' },
        { serverName: 'hammoc', toolName: 'mcp__hammoc__list' },
        { serverName: null, toolName: 'Bash' },
      ]),
    );
    // Outside the period — not a choice.
    expect(res.facets).toHaveLength(3);
  });

  it('a filter that matches nothing still reports the recorded pairs', async () => {
    await seed([rec({ id: 'a', serverName: 'pw', toolName: 'mcp__pw__click' })]);
    const res = await observabilityService.query('ru113-proj', { tool: 'nope' });
    expect(res.aggregates).toEqual([]);
    expect(res.timeline).toEqual([]);
    expect(res.facets).toEqual([{ serverName: 'pw', toolName: 'mcp__pw__click' }]);
  });
});
