/**
 * RU-11.3 v2 #30 — session filters on the MCP call log (Story 31.3 AC-A2.a
 * "최근 N 세션 / 특정 세션"). The answer lists the period's sessions before the
 * session / server / tool filters, newest call first, and `recentSessions: N`
 * keeps only the N sessions whose latest call is newest.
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
    projectSlug: 'ru113v8-proj',
    sessionId: 'sess',
    serverName: 'pw',
    toolName: 'mcp__pw__click',
    startedAt: Date.now(),
    durationMs: 10,
    argBytes: 5,
    resultBytes: 5,
    success: true,
    ...over,
  };
}

async function seed(records: McpCallRecord[]) {
  const file = path.join(tmpHome, '.hammoc', 'observability', 'ru113v8-proj.jsonl');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

beforeEach(() => {
  tmpHome = fsSync.mkdtempSync(path.join(os.tmpdir(), 'obs-ru113v8-'));
  vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
});

afterEach(() => {
  vi.restoreAllMocks();
  fsSync.rmSync(tmpHome, { recursive: true, force: true });
});

describe('RU-11.3 v2 #30 — session filters', () => {
  const now = Date.now();
  const records = [
    // a: oldest latest-call; b: newest; c: middle. `old` is outside a 7-day period.
    rec({ id: 'a1', sessionId: 'a', startedAt: now - 5000 }),
    rec({ id: 'a2', sessionId: 'a', startedAt: now - 4000 }),
    rec({ id: 'b1', sessionId: 'b', startedAt: now - 1000, serverName: null, toolName: 'Bash' }),
    rec({ id: 'c1', sessionId: 'c', startedAt: now - 2000 }),
    rec({ id: 'old', sessionId: 'old', startedAt: now - 20 * DAY_MS }),
  ];

  it('lists the period sessions newest first, with call counts', async () => {
    await seed(records);
    const res = await observabilityService.query('ru113v8-proj', { sinceDays: 7 });
    expect(res.sessions.map((s) => [s.sessionId, s.callCount, s.lastCallAt])).toEqual([
      ['b', 1, now - 1000],
      ['c', 1, now - 2000],
      ['a', 2, now - 4000],
    ]);
  });

  it('the session list ignores the session, server and tool filters', async () => {
    await seed(records);
    const res = await observabilityService.query('ru113v8-proj', { sinceDays: 7, sessionId: 'a', server: 'pw' });
    expect(res.timeline.map((r) => r.id)).toEqual(['a2', 'a1']);
    expect(res.sessions.map((s) => s.sessionId)).toEqual(['b', 'c', 'a']);
  });

  it('recentSessions keeps only the N sessions with the newest calls', async () => {
    await seed(records);
    const res = await observabilityService.query('ru113v8-proj', { sinceDays: 7, recentSessions: 2 });
    expect(res.timeline.map((r) => r.sessionId).sort()).toEqual(['b', 'c']);
    expect(res.aggregates.reduce((n, a) => n + a.count, 0)).toBe(2);
    // The choices still name every session of the period.
    expect(res.sessions).toHaveLength(3);
  });

  it('a session older than the N newest drops out', async () => {
    await seed(records);
    const res = await observabilityService.query('ru113v8-proj', { sinceDays: 90, recentSessions: 3 });
    expect(new Set(res.timeline.map((r) => r.sessionId))).toEqual(new Set(['a', 'b', 'c']));
  });
});
