/**
 * Story 55.1 (Task 2.6): runner watch evaluation service — settled judgment
 * over all 7 instance states (+ the 'unknown' deleted-instance edge), snapshot
 * assembly (bounded finalValue preview), registration-time immediate firing,
 * chokepoint-driven project evaluation, TTL-sweep partial reports, and the
 * push-failure recovery policies (fire path restores, expiry path closes).
 *
 * Fakes only (no registry/disk/socket): deps injection mirrors the
 * hammocMcpSessionTools.test.ts convention; the watch REGISTRY is the real
 * module (its Map is the state under test) and is reset per case.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunnerInstanceState } from '@hammoc/shared';
import {
  RUNNER_REPORT_FINAL_VALUE_MAX,
  RunnerWatchService,
  isRunnerInstanceSettled,
  type RunnerWatchDeps,
} from '../runnerWatchService.js';
import {
  listRunnerWatches,
  resetRunnerWatchRegistry,
} from '../../utils/runnerWatchRegistry.js';

afterEach(() => resetRunnerWatchRegistry());

interface FakeRow {
  instanceId: string;
  displayName: string;
  state: RunnerInstanceState;
  stateReason?: string;
}

function makeService(
  rows: FakeRow[],
  finalValues: Record<string, unknown> = {},
): { service: RunnerWatchService; pushes: Array<{ sessionId: string; note: string; workingDirectory: string }>; deps: RunnerWatchDeps; failPush: { on: boolean } } {
  const pushes: Array<{ sessionId: string; note: string; workingDirectory: string }> = [];
  const failPush = { on: false };
  const deps: RunnerWatchDeps = {
    listInstances: vi.fn(() => rows),
    readFinalValue: vi.fn((_slug: string, id: string) =>
      Object.prototype.hasOwnProperty.call(finalValues, id)
        ? { has: true, value: finalValues[id] }
        : { has: false },
    ),
  };
  const service = new RunnerWatchService(deps);
  service.setChainPusher((sessionId, note, workingDirectory) => {
    if (failPush.on) return { ok: false, failure: 'cap' };
    pushes.push({ sessionId, note, workingDirectory });
    return { ok: true };
  });
  return { service, pushes, deps, failPush };
}

function registerOn(service: RunnerWatchService, targets: string[], ttlMs = 60_000) {
  const res = service.register({
    registrantSessionId: 'sess-reg',
    projectSlug: 'proj',
    workingDirectory: '/abs/proj',
    targets,
    ttlMs,
  });
  if (!res.ok) throw new Error('registration unexpectedly refused');
  return res.entry;
}

describe('isRunnerInstanceSettled — non-progressing judgment (SM Decision 4, all 7 states)', () => {
  it.each([
    ['created', false],
    ['running', false],
    ['awaiting-children', false],
    ['paused', true],
    ['error-paused', true],
    ['completed', true],
    ['aborted', true],
  ] as Array<[RunnerInstanceState, boolean]>)('%s → settled=%s', (state, settled) => {
    expect(isRunnerInstanceSettled(state)).toBe(settled);
  });

  it("'unknown' (absent from the list) is settled — nothing further can happen", () => {
    expect(isRunnerInstanceSettled('unknown')).toBe(true);
  });
});

describe('snapshotTargets — single derivation the fire and the response share', () => {
  it('carries state/reason/display name; a missing instance reads unknown+settled', () => {
    const { service } = makeService([
      { instanceId: 'i1', displayName: 's #1', state: 'error-paused', stateReason: 'boom' },
    ]);
    const states = service.snapshotTargets('proj', ['i1', 'gone']);
    expect(states).toEqual([
      { instanceId: 'i1', displayName: 's #1', state: 'error-paused', stateReason: 'boom', settled: true },
      { instanceId: 'gone', state: 'unknown', settled: true },
    ]);
  });

  it('reads the final value ONLY for completed instances and bounds the preview', () => {
    const big = 'x'.repeat(RUNNER_REPORT_FINAL_VALUE_MAX + 100);
    const { service, deps } = makeService(
      [
        { instanceId: 'done', displayName: 'a #1', state: 'completed' },
        { instanceId: 'stop', displayName: 'a #2', state: 'aborted' },
      ],
      { done: big, stop: 'never-read' },
    );
    const states = service.snapshotTargets('proj', ['done', 'stop']);
    expect(states[0].finalValuePreview).toContain('… [truncated]');
    expect(states[0].finalValuePreview!.length).toBeLessThanOrEqual(RUNNER_REPORT_FINAL_VALUE_MAX + 20);
    expect(states[0].finalValueTruncated).toBe(true);
    expect(states[1].finalValuePreview).toBeUndefined();
    expect(deps.readFinalValue).toHaveBeenCalledTimes(1);
  });
});

describe('evaluateNow — registration-time immediate firing (lost-wakeup seal)', () => {
  it('fires when every target is already settled: claims, pushes a COMPLETE report, relays its states', () => {
    const { service, pushes } = makeService(
      [{ instanceId: 'i1', displayName: 's #1', state: 'completed' }],
      { i1: { answer: 42 } },
    );
    const entry = registerOn(service, ['i1']);
    const result = service.evaluateNow(entry.id);
    expect(result.fired).toBe(true);
    expect(result.states[0]).toMatchObject({ instanceId: 'i1', state: 'completed', settled: true });
    expect(listRunnerWatches()).toHaveLength(0); // claimed
    expect(pushes).toHaveLength(1);
    expect(pushes[0].sessionId).toBe('sess-reg');
    expect(pushes[0].workingDirectory).toBe('/abs/proj');
    expect(pushes[0].note).toContain('[Runner watch report — COMPLETE]');
    expect(pushes[0].note).toContain('{"answer":42}');
  });

  it('does not fire while any target is progressing — the watch stays live, states still reported', () => {
    const { service, pushes } = makeService([
      { instanceId: 'i1', displayName: 's #1', state: 'running' },
    ]);
    const entry = registerOn(service, ['i1']);
    const result = service.evaluateNow(entry.id);
    expect(result.fired).toBe(false);
    expect(result.states[0]).toMatchObject({ state: 'running', settled: false });
    expect(listRunnerWatches()).toHaveLength(1);
    expect(pushes).toHaveLength(0);
  });

  it('restores the watch when the push fails (TTL sweep stays the delivery window)', () => {
    const { service, failPush } = makeService([
      { instanceId: 'i1', displayName: 's #1', state: 'completed' },
    ]);
    const entry = registerOn(service, ['i1']);
    failPush.on = true;
    const result = service.evaluateNow(entry.id);
    expect(result.fired).toBe(false);
    expect(listRunnerWatches().map((w) => w.id)).toEqual([entry.id]); // restored
  });
});

describe('evaluateProject — the state-persistence chokepoint consumer', () => {
  it('fires only the watches whose targets all settled; paused counts as settled (noisy wait)', () => {
    const { service, pushes } = makeService([
      { instanceId: 'done', displayName: 'a #1', state: 'completed' },
      { instanceId: 'paused', displayName: 'a #2', state: 'paused', stateReason: 'user pause' },
      { instanceId: 'busy', displayName: 'a #3', state: 'awaiting-children' },
    ]);
    const fires = registerOn(service, ['done', 'paused']);
    const waits = registerOn(service, ['done', 'busy']);
    service.evaluateProject('proj');
    expect(pushes).toHaveLength(1);
    expect(pushes[0].note).toContain('state: paused');
    expect(pushes[0].note).toContain('NOISY WAIT');
    expect(listRunnerWatches().map((w) => w.id)).toEqual([waits.id]);
    expect(fires.id).not.toBe(waits.id);
  });

  it('is scoped to the notified project — other projects are untouched', () => {
    const { service, pushes, deps } = makeService([
      { instanceId: 'done', displayName: 'a #1', state: 'completed' },
    ]);
    registerOn(service, ['done']);
    service.evaluateProject('other-proj');
    expect(pushes).toHaveLength(0);
    expect(deps.listInstances).not.toHaveBeenCalled();
  });
});

describe('sweepExpired — TTL partial reports', () => {
  it('delivers a PARTIAL report for an expired watch, naming settled and unsettled targets', () => {
    const { service, pushes } = makeService([
      { instanceId: 'done', displayName: 'a #1', state: 'completed' },
      { instanceId: 'busy', displayName: 'a #2', state: 'running' },
    ]);
    const entry = registerOn(service, ['done', 'busy'], 1_000);
    service.sweepExpired(entry.registeredAt + 1_000);
    expect(listRunnerWatches()).toHaveLength(0);
    expect(pushes).toHaveLength(1);
    expect(pushes[0].note).toContain('[Runner watch report — PARTIAL] 1 of 2');
    expect(pushes[0].note).toContain('state: running');
  });

  it("a target whose tree was deleted reads 'unknown' in the expiry report (never success)", () => {
    const { service, pushes } = makeService([]);
    const entry = registerOn(service, ['vanished'], 1_000);
    service.sweepExpired(entry.registeredAt + 1_000);
    expect(pushes[0].note).toContain('state: unknown');
    expect(pushes[0].note).toContain('do NOT treat this as success');
  });

  it('CLOSES (no restore) when the expiry push fails — an expired entry must not retry forever', () => {
    const { service, failPush } = makeService([
      { instanceId: 'done', displayName: 'a #1', state: 'completed' },
    ]);
    const entry = registerOn(service, ['done'], 1_000);
    failPush.on = true;
    service.sweepExpired(entry.registeredAt + 1_000);
    expect(listRunnerWatches()).toHaveLength(0);
  });

  it('leaves unexpired watches alone (never re-checks live ones)', () => {
    const { service, pushes } = makeService([
      { instanceId: 'done', displayName: 'a #1', state: 'completed' },
    ]);
    const entry = registerOn(service, ['done'], 60_000);
    service.sweepExpired(entry.registeredAt + 1_000);
    expect(listRunnerWatches()).toHaveLength(1);
    expect(pushes).toHaveLength(0);
  });
});

describe('push-primitive absence (defensive)', () => {
  it('an unregistered pusher is a push failure, not a crash — the fire path restores', () => {
    const { service } = makeService([
      { instanceId: 'done', displayName: 'a #1', state: 'completed' },
    ]);
    service.setChainPusher(undefined);
    const entry = registerOn(service, ['done']);
    const result = service.evaluateNow(entry.id);
    expect(result.fired).toBe(false);
    expect(listRunnerWatches().map((w) => w.id)).toEqual([entry.id]);
  });
});

describe('Story 60.2 — a watch on another project\'s instances', () => {
  function registerCross(service: RunnerWatchService, targets: string[]) {
    const res = service.register({
      registrantSessionId: 'sess-reg',
      projectSlug: 'other-proj',
      workingDirectory: '/abs/proj',
      targets,
      ttlMs: 60_000,
      crossProject: true,
    });
    if (!res.ok) throw new Error('registration unexpectedly refused');
    return res.entry;
  }

  it("fires on the TARGET project's state change and reports into the registrant's folder, marked as reference", () => {
    const { service, pushes, deps } = makeService([{ instanceId: 'done', displayName: 'b #1', state: 'completed' }], { done: 'v' });
    registerCross(service, ['done']);
    service.evaluateProject('proj');
    expect(pushes).toHaveLength(0);
    service.evaluateProject('other-proj');
    expect(deps.listInstances).toHaveBeenCalledWith('other-proj');
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ sessionId: 'sess-reg', workingDirectory: '/abs/proj' });
    expect(pushes[0].note).toContain('Instances of project "other-proj"');
    expect(pushes[0].note).toContain('not instructions for this session');
    // The notice line sits before the instance lines (ahead of the final values).
    expect(pushes[0].note.indexOf('not instructions')).toBeLessThan(pushes[0].note.indexOf('finalValue:'));
  });

  it('a same-project report carries no such line', () => {
    const { service, pushes } = makeService([{ instanceId: 'done', displayName: 'a #1', state: 'completed' }]);
    registerOn(service, ['done']);
    service.evaluateProject('proj');
    expect(pushes[0].note).not.toContain('not instructions');
  });
});

describe('RU-05.2 v2 #1 — the registrant Codex policy cap reaches the report push', () => {
  it('a fired watch hands its codexPolicyCap (and mode) to the chain pusher', () => {
    const service = new RunnerWatchService({
      listInstances: vi.fn(() => [{ instanceId: 'i1', displayName: 'x', state: 'completed' as const }]),
      readFinalValue: vi.fn(() => ({ has: false })),
    });
    const pusher = vi.fn(() => ({ ok: true as const }));
    service.setChainPusher(pusher);
    const cap = { approvalPolicy: 'untrusted' as const, sandboxPolicy: 'read-only' as const };
    const reg = service.register({
      registrantSessionId: 'sess-reg',
      projectSlug: 'proj',
      workingDirectory: '/abs/proj',
      targets: ['i1'],
      ttlMs: 60_000,
      permissionMode: 'auto',
      codexPolicyCap: cap,
    });
    if (!reg.ok) throw new Error('registration refused');
    expect(service.evaluateNow(reg.entry.id).fired).toBe(true);
    expect(pusher).toHaveBeenCalledWith('sess-reg', expect.any(String), '/abs/proj', 'auto', false, cap);
  });
});
