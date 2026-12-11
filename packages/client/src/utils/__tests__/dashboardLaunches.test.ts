/**
 * Which work a dashboard launch button already has going: loop runs by label,
 * and the conversations next-step buttons started — any step of the same story
 * or node while running, only the same step once ended, and an ended
 * conversation for an action with no story or node only within a day.
 */

import { describe, expect, it } from 'vitest';
import type { RunnerInstanceRow, SessionOriginEntry } from '@hammoc/shared';
import { activeLoopRuns, IDLE_UNTARGETED_WINDOW_MS, launchedSessionsFor } from '../dashboardLaunches';

const NOW = Date.parse('2026-10-22T12:00:00.000Z');
const entry = (origin: string, over: Partial<SessionOriginEntry> = {}): SessionOriginEntry => ({
  sessionId: origin,
  origin,
  startedAt: new Date(NOW - 60_000).toISOString(),
  ...over,
});

describe('launchedSessionsFor', () => {
  const ids = (list: SessionOriginEntry[] | null) => (list ?? []).map((e) => e.sessionId);

  it('a running conversation counts for every step of its story or node', () => {
    const running = [entry('bmad:start-dev:5.2', { isStreaming: true }), entry('grovespec:implement:T1', { isStreaming: true })];
    expect(ids(launchedSessionsFor(running, 'bmad:review-story:5.2', NOW))).toEqual(['bmad:start-dev:5.2']);
    expect(ids(launchedSessionsFor(running, 'grovespec:review:T1', NOW))).toEqual(['grovespec:implement:T1']);
    expect(launchedSessionsFor(running, 'bmad:review-story:5.3', NOW)).toEqual([]);
  });

  it('a running conversation for an action with no target counts only for that action', () => {
    const running = [entry('weavedoc-offer:write', { isStreaming: true })];
    expect(launchedSessionsFor(running, 'weavedoc-offer:write', NOW)).toHaveLength(1);
    expect(launchedSessionsFor(running, 'weavedoc-offer:review', NOW)).toEqual([]);
  });

  it('an ended conversation counts only for the same step, start-dev as continue-dev', () => {
    const ended = [entry('bmad:start-dev:5.2', { startedAt: '2026-01-01T00:00:00.000Z' })];
    expect(launchedSessionsFor(ended, 'bmad:continue-dev:5.2', NOW)).toHaveLength(1);
    expect(launchedSessionsFor(ended, 'bmad:review-story:5.2', NOW)).toEqual([]);
  });

  it('an ended conversation with no target counts within the window only', () => {
    const recent = entry('bmad:create-prd');
    const old = entry('bmad:brainstorm-features', { startedAt: new Date(NOW - IDLE_UNTARGETED_WINDOW_MS - 1).toISOString() });
    expect(launchedSessionsFor([recent, old], 'bmad:create-prd', NOW)).toEqual([recent]);
    expect(launchedSessionsFor([recent, old], 'bmad:brainstorm-features', NOW)).toEqual([]);
  });

  it('lists every match, running ones first and newest first within each, and an unread list matches nothing', () => {
    const list = [
      entry('grovespec:plan', { sessionId: 'newest-ended' }),
      entry('grovespec:plan', { sessionId: 'newer-running', isStreaming: true }),
      entry('grovespec:plan', { sessionId: 'older-ended' }),
      entry('grovespec:plan', { sessionId: 'older-running', isStreaming: true }),
    ];
    expect(ids(launchedSessionsFor(list, 'grovespec:plan', NOW))).toEqual(['newer-running', 'older-running', 'newest-ended', 'older-ended']);
    // RU-04.2.1 v2 #5: an unread list is unknown, never "nothing going".
    expect(launchedSessionsFor(null, 'grovespec:plan', NOW)).toBeNull();
  });
});

describe('activeLoopRuns', () => {
  const row = (instanceId: string, over: Partial<RunnerInstanceRow> = {}): RunnerInstanceRow => ({
    instanceId,
    scriptName: null,
    displayName: `${instanceId} #1`,
    label: 'bmad-auto',
    createdAt: '2026-10-22T00:00:00.000Z',
    state: 'running',
    ...over,
  });

  it('keeps top-level runs under the labels that have not ended, newest first', () => {
    const rows = [
      row('old', { createdAt: '2026-10-01T00:00:00.000Z', state: 'paused' }),
      row('new', { createdAt: '2026-10-21T00:00:00.000Z', state: 'awaiting-children' }),
      row('done', { state: 'completed' }),
      row('aborted', { state: 'aborted' }),
      row('child', { parentInstanceId: 'new' }),
      row('other', { label: 'grovespec-next' }),
    ];
    expect(activeLoopRuns(rows, ['bmad-auto'])!.map((r) => r.instanceId)).toEqual(['new', 'old']);
    expect(activeLoopRuns(null, ['bmad-auto'])).toBeNull();
  });
});
