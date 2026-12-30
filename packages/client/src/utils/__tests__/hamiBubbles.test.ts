/**
 * Story 63.5 — the bubble rules: kinds, what is new (`id@at`, a newer turn end of the
 * same conversation included; an old item moving up past the cap is not), decisions
 * that grew, and the switches (absent = on).
 */

import { describe, it, expect } from 'vitest';
import type { RepresentativeNewsItem } from '@hammoc/shared';
import { decisionAlerts, filterAlerts, newNewsAlerts, newsBubbleKind, resolveHamiBubbles } from '../hamiBubbles';

const item = (id: string, at: number, extra: Partial<RepresentativeNewsItem> = {}): RepresentativeNewsItem =>
  ({ id, at, kind: 'conversation', projectSlug: 'p1', title: `title ${id}`, outcome: 'success', ...extra }) as RepresentativeNewsItem;

describe('newsBubbleKind', () => {
  it('Hami reply · errors and stops · run ended · conversation ended', () => {
    expect(newsBubbleKind(item('a', 1, { kind: 'hamiReply' }))).toBe('hamiReply');
    expect(newsBubbleKind(item('b', 1, { outcome: 'error' }))).toBe('errorStopped');
    expect(newsBubbleKind(item('c', 1, { outcome: 'timeout' }))).toBe('errorStopped');
    expect(newsBubbleKind(item('d', 1, { kind: 'runStopped' }))).toBe('errorStopped');
    expect(newsBubbleKind(item('e', 1, { kind: 'runEnded' }))).toBe('runEnded');
    expect(newsBubbleKind(item('f', 1))).toBe('conversationEnded');
    expect(newsBubbleKind(item('g', 1, { outcome: 'aborted' }))).toBe('conversationEnded');
  });
});

describe('newNewsAlerts', () => {
  it('only keys not seen yet; the same id at a newer time is news; seen keys accumulate', () => {
    const first = newNewsAlerts(new Set(), [item('a', 1), item('b', 2)]);
    expect(first.alerts).toHaveLength(2);
    const second = newNewsAlerts(first.seen, [item('a', 5), item('b', 2)]);
    expect(second.alerts).toEqual([{ kind: 'conversationEnded', projectSlug: 'p1', title: 'title a', news: { id: 'a', at: 5 } }]);
    expect([...second.seen]).toEqual(expect.arrayContaining(['a@1', 'b@2', 'a@5']));
    // A read item gone from the list does not make it new when the list shrinks
    expect(newNewsAlerts(second.seen, [item('b', 2)]).alerts).toEqual([]);
  });

  // RU-03.2.2 v2 #21: a run someone stopped is the same kind (one switch) marked held; an error stop is not.
  it('marks a stopped run someone meant as held — by its reason, or by its state from an older server', () => {
    const run = (id: string, state: string, stateReason?: string) =>
      item(id, 1, { kind: 'runStopped', outcome: undefined, state, ...(stateReason ? { stateReason } : {}) });
    const { alerts } = newNewsAlerts(new Set(), [
      run('pause', 'paused'),
      run('turn', 'error-paused', 'SCRIPT_RUNNER_TURN_STOPPED: the turn was stopped'),
      run('engine', 'error-paused', 'SCRIPT_RUNNER_ENGINE_ERROR: boom'),
      run('old', 'error-paused'),
      item('err', 1, { outcome: 'error' }),
    ]);
    expect(alerts.map((a) => [a.title, a.kind, a.held])).toEqual([
      ['title pause', 'errorStopped', true],
      ['title turn', 'errorStopped', true],
      ['title engine', 'errorStopped', undefined],
      ['title old', 'errorStopped', undefined],
      ['title err', 'errorStopped', undefined],
    ]);
  });

  // RU-03.2.2 v2 #29: the bubble names a project the list does not have by the item's name.
  it("carries a runner item's project name; none when the item has none", () => {
    const { alerts } = newNewsAlerts(new Set(), [
      item('moved', 1, { kind: 'runEnded', outcome: undefined, projectSlug: '-root-Moved-App', projectName: 'App' }),
      item('plain', 2),
    ]);
    expect(alerts[0]).toMatchObject({ projectSlug: '-root-Moved-App', projectName: 'App' });
    expect(alerts[1]).not.toHaveProperty('projectName');
  });

  // 2026-12-23: a tap goes to the conversation (a run's news: its run) and reads the item as seen.
  it("carries where its tap goes and the item as seen", () => {
    const { alerts } = newNewsAlerts(new Set(), [
      item('c', 1, { sessionId: 's/1' }),
      item('r', 2, { kind: 'runEnded', outcome: undefined, instanceId: 'i1' }),
      item('none', 3),
    ]);
    expect(alerts.map((a) => [a.path, a.news])).toEqual([
      ['/project/p1/session/s%2F1', { id: 'c', at: 1 }],
      ['/project/p1/runner/i1', { id: 'r', at: 2 }],
      [undefined, { id: 'none', at: 3 }],
    ]);
  });

  it('an old item moving up into a capped list is not news', () => {
    const seen = new Set(['a@10']);
    const result = newNewsAlerts(seen, [item('a', 10), item('old', 3), item('fresh', 20)], 15);
    expect(result.alerts.map((a) => a.title)).toEqual(['title fresh']);
    expect(result.seen.has('old@3')).toBe(true);
  });
});

describe('decisionAlerts', () => {
  it('projects whose count grew, by how much (no per-conversation split — an older server)', () => {
    expect(decisionAlerts({ byProject: { p1: 1, p2: 2 } }, { byProject: { p1: 3, p2: 1, p3: 1 } })).toEqual([
      { kind: 'decision', projectSlug: 'p1', count: 2 },
      { kind: 'decision', projectSlug: 'p3', count: 1 },
    ]);
    expect(decisionAlerts({ byProject: { p1: 1 } }, { byProject: {} })).toEqual([]);
  });

  // RU-03.2.2 v2 #16: the conversation on screen is left out; growth is measured per conversation,
  // and each alert goes to its conversation (2026-12-23).
  it('per conversation, leaving out the one on screen', () => {
    const at = (entries: Record<string, [string, number]>) => ({
      byProject: {},
      bySession: Object.fromEntries(Object.entries(entries).map(([sid, [projectSlug, count]]) => [sid, { projectSlug, count }])),
    });
    const viewing = { projectSlug: 'p1', sessionId: 's1' };
    expect(decisionAlerts(at({}), at({ s1: ['p1', 1] }), viewing)).toEqual([]);
    expect(decisionAlerts(at({}), at({ s1: ['p1', 1], s2: ['p1', 2], s3: ['p1', 1] }), viewing)).toEqual([
      { kind: 'decision', projectSlug: 'p1', count: 2, path: '/project/p1/session/s2' },
      { kind: 'decision', projectSlug: 'p1', count: 1, path: '/project/p1/session/s3' },
    ]);
    expect(decisionAlerts(at({}), at({ s1: ['p1', 1] }))).toEqual([{ kind: 'decision', projectSlug: 'p1', count: 1, path: '/project/p1/session/s1' }]);
    // One conversation's card closed while another's opened: the project count stays, the news is real.
    expect(decisionAlerts(at({ s2: ['p1', 1] }), at({ s3: ['p1', 1] }))).toEqual([{ kind: 'decision', projectSlug: 'p1', count: 1, path: '/project/p1/session/s3' }]);
    // The same session id in another project is not the one on screen.
    expect(decisionAlerts(at({}), at({ s1: ['p2', 1] }), viewing)).toEqual([{ kind: 'decision', projectSlug: 'p2', count: 1, path: '/project/p2/session/s1' }]);
  });
});

describe('resolveHamiBubbles / filterAlerts', () => {
  it('absent or left out = on; a switched-off kind drops out', () => {
    expect(Object.values(resolveHamiBubbles({}))).toEqual([true, true, true, true, true]);
    const switches = resolveHamiBubbles({ hamiBubbles: { conversationEnded: false } });
    expect(switches).toMatchObject({ conversationEnded: false, decision: true, hamiReply: true });
    expect(filterAlerts([
      { kind: 'conversationEnded', projectSlug: 'p1' },
      { kind: 'hamiReply', projectSlug: 'res' },
    ], switches)).toEqual([{ kind: 'hamiReply', projectSlug: 'res' }]);
  });
});
