/**
 * RU-10.2.2 v2 #29 (verify13 신규-B) — the aggregate keeps the calls that started and
 * never returned apart (`orphanCount`), so a group of only such calls is not read as a
 * 0ms average; a mixed group still averages the answered calls only.
 */

import { describe, it, expect } from 'vitest';
import type { McpCallRecord } from '@hammoc/shared';
import { aggregate } from '../observabilityService.js';

const rec = (id: string, durationMs: number | null): McpCallRecord => ({
  id, projectSlug: 'p', sessionId: 's', serverName: 'pw', toolName: 'mcp__pw__click', startedAt: 1,
  durationMs, argBytes: 1, resultBytes: durationMs == null ? null : 1, success: durationMs == null ? null : true,
});

describe('RU-10.2.2 v2 #29 — orphan calls are counted apart from the average', () => {
  it('a group of only orphans: orphanCount === count', () => {
    const [agg] = aggregate([rec('a', null)]);
    expect(agg).toMatchObject({ count: 1, orphanCount: 1 });
  });

  it('a mixed group: average of answered calls only, orphans counted', () => {
    const [agg] = aggregate([rec('a', 100), rec('b', 300), rec('c', null)]);
    expect(agg).toMatchObject({ count: 3, avgDurationMs: 200, orphanCount: 1 });
  });

  it('no orphans: orphanCount 0', () => {
    const [agg] = aggregate([rec('a', 5)]);
    expect(agg).toMatchObject({ count: 1, avgDurationMs: 5, orphanCount: 0 });
  });
});
