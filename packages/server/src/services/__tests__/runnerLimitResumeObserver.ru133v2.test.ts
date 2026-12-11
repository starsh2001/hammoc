/**
 * RU-13.3 v2 verdict findings (Story 65.4) in the runner-instance observer — numbered as in
 * docs/code-review/RU-13.3.verdict.v2.md:
 *  #5 the stream handler's `API error: <code>` fallback for a non-healing code (billing,
 *     authentication) is not a transient outage — no 5-minute auto-retry loop;
 *  #6 a run's end and its error-pause (one no auto-resume will lift) are told, once per run;
 *  #32 a one-step conversation run's notices link the one conversation it holds;
 *  verify13 #32·#32-a a machine query (`hammoc_project_ask`) sends no run notice and books
 *     no auto-resume — the tool ends it and its caller gets the result.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { RunnerInstanceState } from '@hammoc/shared';
import {
  classifyRunnerErrorPause,
  RunnerLimitResumeObserver,
  soleHeldConversation,
} from '../runnerLimitResumeObserver.js';
import { SessionOwnershipLedger } from '../scriptRunner/sessionOwnership.js';
import type { LimitAutoResumeSignal } from '../limitAutoResumeService.js';
import type { RunnerErrorPauseNotificationInput, RunnerFinishedNotificationInput } from '../notificationService.js';

const NOW = Date.UTC(2026, 9, 27, 3, 0, 0);
const claudeReason = (notice: string) => `SCRIPT_RUNNER_ENGINE_ERROR: engine turn ended in an API error: ${notice}`;

describe('RU-13.3 v2 #5 — API error fallback codes', () => {
  it('a billing or authentication code is not transient', () => {
    expect(classifyRunnerErrorPause(claudeReason('API error: billing_error'), NOW).kind).toBe('unknown');
    expect(classifyRunnerErrorPause(claudeReason('API error: authentication_failed'), NOW).kind).toBe('unknown');
    expect(classifyRunnerErrorPause(claudeReason('API error: invalid_request'), NOW).kind).toBe('unknown');
  });

  it('rate_limit / overloaded and the CLI framing keep their kinds', () => {
    expect(classifyRunnerErrorPause(claudeReason('API error: rate_limit'), NOW).kind).toBe('usage-limit');
    expect(classifyRunnerErrorPause(claudeReason('API error: overloaded'), NOW).kind).toBe('transient');
    expect(classifyRunnerErrorPause(claudeReason('API Error: 529 Overloaded'), NOW).kind).toBe('transient');
    expect(classifyRunnerErrorPause(claudeReason('API Error: Overloaded'), NOW).kind).toBe('transient');
  });
});

describe('RU-13.3 v2 #6 — run notices', () => {
  let rows: Array<{ instanceId: string; state: RunnerInstanceState; stateReason?: string; displayName?: string; parentInstanceId?: string }>;
  let finished: RunnerFinishedNotificationInput[];
  let errorPaused: RunnerErrorPauseNotificationInput[];
  let triggers: LimitAutoResumeSignal[];
  let observer: RunnerLimitResumeObserver;
  const flush = () => new Promise((r) => setTimeout(r, 0));

  beforeEach(() => {
    rows = [];
    finished = [];
    errorPaused = [];
    triggers = [];
    observer = new RunnerLimitResumeObserver({
      listInstances: () => rows,
      resolveProject: async () => ({ originalPath: 'D:/proj' }),
      trigger: async (signal) => {
        triggers.push(signal);
        return { outcome: 'scheduled' };
      },
      noteSuccess: () => {},
      notify: {
        runFinished: async (input) => { finished.push(input); },
        runErrorPaused: async (input) => { errorPaused.push(input); },
      },
      now: () => NOW,
    });
  });

  it('a run that ends is told once, by name, linked by project and instance', async () => {
    rows = [{ instanceId: 'i1', state: 'running', displayName: 'nightly' }];
    observer.evaluateProject('p');
    rows = [{ instanceId: 'i1', state: 'completed', displayName: 'nightly' }];
    observer.evaluateProject('p');
    observer.evaluateProject('p');
    await flush();
    expect(finished).toEqual([{ projectSlug: 'p', instanceId: 'i1', runName: 'nightly' }]);
  });

  it('a tree\'s child ending is not a run ending', async () => {
    rows = [{ instanceId: 'c1', state: 'running', parentInstanceId: 'i1' }];
    observer.evaluateProject('p');
    rows = [{ instanceId: 'c1', state: 'completed', parentInstanceId: 'i1' }];
    observer.evaluateProject('p');
    await flush();
    expect(finished).toEqual([]);
  });

  it('an ending first seen after a restart is old news', async () => {
    rows = [{ instanceId: 'i1', state: 'completed', displayName: 'nightly' }];
    observer.evaluateProject('p');
    await flush();
    expect(finished).toEqual([]);
  });

  it('a script error stop is told with its reason', async () => {
    rows = [{ instanceId: 'i1', state: 'running', displayName: 'nightly' }];
    observer.evaluateProject('p');
    rows = [{ instanceId: 'i1', state: 'error-paused', displayName: 'nightly', stateReason: 'script threw: TypeError' }];
    observer.evaluateProject('p');
    await flush();
    expect(errorPaused).toEqual([{ projectSlug: 'p', instanceId: 'i1', runName: 'nightly', reason: 'script threw: TypeError' }]);
    expect(triggers).toEqual([]);
  });

  it('a Claude usage-limit stop gets the auto-resume\'s notice instead, not this one', async () => {
    rows = [{ instanceId: 'i1', state: 'running', displayName: 'nightly' }];
    observer.evaluateProject('p');
    rows = [{ instanceId: 'i1', state: 'error-paused', displayName: 'nightly', stateReason: claudeReason('API error: rate_limit') }];
    observer.evaluateProject('p');
    await flush();
    expect(errorPaused).toEqual([]);
    expect(triggers).toHaveLength(1);
  });

  it('a Codex API error stop (never auto-resumed) is told', async () => {
    rows = [{ instanceId: 'i1', state: 'running', displayName: 'nightly' }];
    observer.evaluateProject('p');
    rows = [{ instanceId: 'i1', state: 'error-paused', displayName: 'nightly', stateReason: 'SCRIPT_RUNNER_ENGINE_ERROR: codex turn ended in an API error: quota' }];
    observer.evaluateProject('p');
    await flush();
    expect(errorPaused).toHaveLength(1);
  });

  it('a turn its conversation stopped is no error — not told, nor auto-resumed (RU-15.2 v2 #14)', async () => {
    rows = [{ instanceId: 'i1', state: 'running', displayName: 'nightly' }];
    observer.evaluateProject('p');
    rows = [{
      instanceId: 'i1',
      state: 'error-paused',
      displayName: 'nightly',
      stateReason: 'SCRIPT_RUNNER_TURN_STOPPED: the turn on session s1 was stopped from its conversation before it answered',
    }];
    observer.evaluateProject('p');
    await flush();
    expect(errorPaused).toEqual([]);
    expect(triggers).toEqual([]);
  });

  it('a run the server exit cut short, seen by this process, is not told (RU-02 v2 verify12 신규-B)', async () => {
    // The shutdown's engine close ended the run's turn before the exit — the person restarted
    // the server; the restart's restore of the same stop sends nothing either.
    rows = [{ instanceId: 'i1', state: 'running', displayName: 'nightly' }];
    observer.evaluateProject('p');
    rows = [{ instanceId: 'i1', state: 'error-paused', displayName: 'nightly', stateReason: 'interrupted by process exit' }];
    observer.evaluateProject('p');
    await flush();
    expect(errorPaused).toEqual([]);
    expect(triggers).toEqual([]);
  });
});

describe('RU-13.3 v2 #32 — a conversation run\'s notices link its conversation', () => {
  type Row = { instanceId: string; state: RunnerInstanceState; stateReason?: string; displayName?: string; parentInstanceId?: string; conversationRun?: true };
  let rows: Row[];
  let ledger: SessionOwnershipLedger;
  let finished: RunnerFinishedNotificationInput[];
  let errorPaused: RunnerErrorPauseNotificationInput[];
  let observer: RunnerLimitResumeObserver;
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const hooks = { pendingRequestId: () => undefined };
  /** A tree member takes a conversation as the runner does: filed under the root, tagged with the taker. */
  const take = (sessionId: string, root: string, member = root) =>
    ledger.own(sessionId, { instanceId: root, memberInstanceId: member, projectSlug: 'p', hooks });

  beforeEach(() => {
    rows = [];
    finished = [];
    errorPaused = [];
    ledger = new SessionOwnershipLedger();
    observer = new RunnerLimitResumeObserver({
      listInstances: () => rows,
      heldConversation: (instanceId) => soleHeldConversation(ledger, instanceId),
      resolveProject: async () => ({ originalPath: 'D:/proj' }),
      trigger: async () => ({ outcome: 'scheduled' }),
      noteSuccess: () => {},
      notify: {
        runFinished: async (input) => { finished.push(input); },
        runErrorPaused: async (input) => { errorPaused.push(input); },
      },
      now: () => NOW,
    });
  });

  // A Claude session id and a Codex thread id — the run notices are engine-blind.
  for (const [engine, sessionId] of [
    ['Claude', '6f1c2d3e-0000-4000-8000-000000000001'],
    ['Codex', '019a3b4c-5d6e-7f80-9a1b-2c3d4e5f6a7b'],
  ] as const) {
    it(`${engine}: the end links the conversation, read before the end releases it`, async () => {
      rows = [{ instanceId: 'i1', state: 'running', displayName: 'session', conversationRun: true }];
      observer.evaluateProject('p');
      take(sessionId, 'i1');
      rows = [{ instanceId: 'i1', state: 'completed', displayName: 'session', conversationRun: true }];
      observer.evaluateProject('p');
      ledger.releaseAllOwnedBy('i1'); // the run's end, right after its state write
      await flush();
      expect(finished).toEqual([{ projectSlug: 'p', instanceId: 'i1', runName: 'session', sessionId }]);
    });

    it(`${engine}: an error stop links the conversation`, async () => {
      rows = [{ instanceId: 'i1', state: 'running', displayName: 'session', conversationRun: true }];
      observer.evaluateProject('p');
      take(sessionId, 'i1');
      rows = [{ instanceId: 'i1', state: 'error-paused', displayName: 'session', conversationRun: true, stateReason: 'script threw: TypeError' }];
      observer.evaluateProject('p');
      await flush();
      expect(errorPaused).toEqual([{ projectSlug: 'p', instanceId: 'i1', runName: 'session', reason: 'script threw: TypeError', sessionId }]);
    });
  }

  it('a fork run that let go of its source links the fork', async () => {
    rows = [{ instanceId: 'i1', state: 'running', conversationRun: true }];
    observer.evaluateProject('p');
    take('source', 'i1');
    ledger.release('source');
    take('fork', 'i1');
    rows = [{ instanceId: 'i1', state: 'completed', conversationRun: true }];
    observer.evaluateProject('p');
    await flush();
    expect(finished[0].sessionId).toBe('fork');
  });

  it('a conversation run that stopped before it got its conversation keeps the runner link', async () => {
    rows = [{ instanceId: 'i1', state: 'running', conversationRun: true }];
    observer.evaluateProject('p');
    rows = [{ instanceId: 'i1', state: 'error-paused', conversationRun: true, stateReason: 'script threw: x' }];
    observer.evaluateProject('p');
    await flush();
    expect(errorPaused).toHaveLength(1);
    expect(errorPaused[0]).not.toHaveProperty('sessionId');
  });

  it('a conversation a script started in the run holds is not the run\'s own', async () => {
    rows = [{ instanceId: 'i1', state: 'running', conversationRun: true }];
    observer.evaluateProject('p');
    take('own', 'i1');
    take('child-held', 'i1', 'c1');
    rows = [{ instanceId: 'i1', state: 'completed', conversationRun: true }];
    observer.evaluateProject('p');
    await flush();
    expect(finished[0].sessionId).toBe('own');
  });

  it('a script run — even one holding a single conversation — keeps the runner link', async () => {
    rows = [{ instanceId: 'i1', state: 'running' }];
    observer.evaluateProject('p');
    take('s1', 'i1');
    rows = [{ instanceId: 'i1', state: 'completed' }];
    observer.evaluateProject('p');
    await flush();
    expect(finished).toHaveLength(1);
    expect(finished[0]).not.toHaveProperty('sessionId');
  });

  it('a run holding several conversations of its own keeps the runner link', async () => {
    rows = [{ instanceId: 'i1', state: 'running', conversationRun: true }];
    observer.evaluateProject('p');
    take('a', 'i1');
    take('b', 'i1');
    rows = [{ instanceId: 'i1', state: 'completed', conversationRun: true }];
    observer.evaluateProject('p');
    await flush();
    expect(finished).toHaveLength(1);
    expect(finished[0]).not.toHaveProperty('sessionId');
  });
});

describe('RU-13.3 v2 verify13 #32·#32-a — a machine query is its caller\'s, not a person\'s run', () => {
  type Row = { instanceId: string; state: RunnerInstanceState; stateReason?: string; displayName?: string; parentInstanceId?: string; conversationRun?: true; unattended?: true };
  let rows: Row[];
  let finished: RunnerFinishedNotificationInput[];
  let errorPaused: RunnerErrorPauseNotificationInput[];
  let triggers: LimitAutoResumeSignal[];
  let observer: RunnerLimitResumeObserver;
  const flush = () => new Promise((r) => setTimeout(r, 0));
  /** As `hammoc_project_ask` starts it: label `project-ask`, the machine-query flag on. */
  const query = (state: RunnerInstanceState, stateReason?: string): Row => ({
    instanceId: 'q1', state, displayName: 'project-ask', unattended: true, ...(stateReason ? { stateReason } : {}),
  });
  const runThenStop = async (stopped: Row) => {
    rows = [{ ...stopped, state: 'running', stateReason: undefined }];
    observer.evaluateProject('p');
    rows = [stopped];
    observer.evaluateProject('p');
    await flush();
  };

  beforeEach(() => {
    rows = [];
    finished = [];
    errorPaused = [];
    triggers = [];
    observer = new RunnerLimitResumeObserver({
      listInstances: () => rows,
      resolveProject: async () => ({ originalPath: 'D:/proj' }),
      trigger: async (signal) => {
        triggers.push(signal);
        return { outcome: 'scheduled' };
      },
      noteSuccess: () => {},
      notify: {
        runFinished: async (input) => { finished.push(input); },
        runErrorPaused: async (input) => { errorPaused.push(input); },
      },
      now: () => NOW,
    });
  });

  it('#32: a machine query that ends sends no run-end notice', async () => {
    await runThenStop(query('completed'));
    expect(finished).toEqual([]);
  });

  it('#32: a machine query stopped by a script error sends no error-stop notice', async () => {
    await runThenStop(query('error-paused', 'script threw: TypeError'));
    expect(errorPaused).toEqual([]);
    expect(triggers).toEqual([]);
  });

  it('#32: a machine query stopped by a Codex API error sends no error-stop notice', async () => {
    await runThenStop(query('error-paused', 'SCRIPT_RUNNER_ENGINE_ERROR: codex turn ended in an API error: quota'));
    expect(errorPaused).toEqual([]);
    expect(triggers).toEqual([]);
  });

  it('#32-a: a machine query stopped by a Claude usage limit books no auto-resume', async () => {
    const reason = "SCRIPT_RUNNER_ENGINE_ERROR: spawned turn ended in an API error: You've hit your session limit · resets 3pm";
    expect(classifyRunnerErrorPause(reason, NOW).kind).toBe('usage-limit');
    await runThenStop(query('error-paused', reason));
    expect(triggers).toEqual([]);
    expect(errorPaused).toEqual([]);
  });

  it('#32-a: a machine query stopped by a transient error books no auto-resume', async () => {
    await runThenStop(query('error-paused', claudeReason('API error: overloaded')));
    expect(triggers).toEqual([]);
  });

  it('an ordinary run\'s same stops keep their notice and their judgment', async () => {
    await runThenStop({ instanceId: 'i1', state: 'error-paused', displayName: 'nightly', stateReason: claudeReason('API error: overloaded') });
    expect(triggers).toHaveLength(1);
    await runThenStop({ instanceId: 'i2', state: 'error-paused', displayName: 'nightly', stateReason: 'script threw: TypeError' });
    expect(errorPaused).toHaveLength(1);
    await runThenStop({ instanceId: 'i3', state: 'completed', displayName: 'nightly' });
    expect(finished).toEqual([{ projectSlug: 'p', instanceId: 'i3', runName: 'nightly' }]);
  });

  it('a one-step conversation run is not a machine query — its end is still told', async () => {
    await runThenStop({ instanceId: 'c1', state: 'completed', displayName: 'session', conversationRun: true });
    expect(finished).toHaveLength(1);
  });
});
