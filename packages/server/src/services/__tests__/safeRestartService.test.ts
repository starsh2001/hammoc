/**
 * Story BS-53: the safe-restart planner — hold, wait, ask to stop, build, record, restart,
 * give back, and the next server's resume — against fake collaborators.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SafeRestartJobKind } from '@hammoc/shared';
import type { RestartChainItem, RestartTurnView } from '../../handlers/websocket.js';
import { NOW_WAIT_CAP_MS, SafeRestartError, SafeRestartPlanner, type RestartRunnerView, type SafeRestartDeps, type SafeRestartRecord } from '../safeRestartService.js';

const item = (id: string, content = `item ${id}`): RestartChainItem => ({
  id,
  content,
  status: 'pending',
  createdAt: 1,
  workingDirectory: '/p',
});

interface Harness {
  deps: SafeRestartDeps;
  turns: RestartTurnView[];
  runners: RestartRunnerView[];
  jobs: SafeRestartJobKind[];
  held: Array<{ sessionId: string; items: RestartChainItem[] }>;
  calls: {
    steer: Array<{ sessionId: string; content: string }>;
    stopTurn: string[];
    hold: boolean[];
    restore: Array<{ sessionId: string; continuation?: string; items: string[] }>;
    pause: string[];
    resume: string[];
    build: number;
    discard: number;
    restart: Array<{ kind: string; version?: string }>;
    prepare: string[];
  };
  record(): SafeRestartRecord | null;
  dir: string;
}

function harness(opts: { buildsHere?: boolean; build?: () => Promise<void>; prepare?: () => Promise<void>; restart?: () => Promise<void>; steerTaken?: boolean } = {}): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-restart-'));
  const file = path.join(dir, 'safe-restart.json');
  const h: Harness = {
    turns: [],
    runners: [],
    jobs: [],
    held: [],
    calls: { steer: [], stopTurn: [], hold: [], restore: [], pause: [], resume: [], build: 0, discard: 0, restart: [], prepare: [] },
    record: () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as SafeRestartRecord : null),
    dir,
    deps: undefined as unknown as SafeRestartDeps,
  };
  h.deps = {
    listTurns: () => h.turns,
    steer: async (sessionId, content) => {
      h.calls.steer.push({ sessionId, content });
      return opts.steerTaken ?? true;
    },
    stopTurn: (sessionId) => {
      h.calls.stopTurn.push(sessionId);
      h.turns = h.turns.filter((t) => t.sessionId !== sessionId);
      return true;
    },
    setHold: (on) => { h.calls.hold.push(on); },
    heldItemCount: () => h.held.reduce((n, q) => n + q.items.length, 0),
    takeHeldItems: () => h.held,
    restoreItems: (sessionId, carried) => {
      h.calls.restore.push({ sessionId, ...(carried.continuation ? { continuation: carried.continuation.content } : {}), items: carried.items.map((i) => i.id) });
      return carried.items.length + (carried.continuation ? 1 : 0);
    },
    listRunners: () => h.runners,
    listJobs: () => h.jobs,
    pauseRunner: async (projectSlug, instanceId) => { h.calls.pause.push(`${projectSlug}/${instanceId}`); },
    resumeRunner: async (projectSlug, instanceId) => { h.calls.resume.push(`${projectSlug}/${instanceId}`); },
    resolveProjectPath: async (slug) => `/work/${slug}`,
    labelOf: (p) => p,
    broadcast: () => {},
    prepareUpdate: async (version) => {
      h.calls.prepare.push(version);
      await opts.prepare?.();
    },
    build: async () => {
      h.calls.build++;
      await opts.build?.();
    },
    discardBuild: async () => { h.calls.discard++; },
    buildsHere: (kind) => kind === 'rebuild' && (opts.buildsHere ?? true),
    restart: async (plan) => {
      h.calls.restart.push(plan);
      await opts.restart?.();
    },
    recordPath: () => file,
    text: (_lang, key) => key,
    now: () => Date.now(),
  };
  return h;
}

const turn = (sessionId: string, extra: Partial<RestartTurnView> = {}): RestartTurnView => ({
  sessionId,
  projectSlug: 'proj',
  startedAt: 1,
  awaitingAnswer: false,
  runnerHeld: false,
  ...extra,
});

/** Let the planner's promise chains and one wait step run. */
async function step(ms = 1000): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

describe('SafeRestartPlanner (Story BS-53)', () => {
  let h: Harness;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (h) fs.rmSync(h.dir, { recursive: true, force: true });
  });

  it('restarts at once when nothing runs, carrying the held queue over', async () => {
    h = harness();
    h.held = [{ sessionId: 's1', items: [item('a'), item('b')] }];
    const planner = new SafeRestartPlanner(h.deps);
    await planner.start({ kind: 'rebuild', mode: 'when-idle', lang: 'ko' });

    expect(h.calls.hold).toEqual([true]);
    expect(h.calls.build).toBe(1);
    expect(h.calls.restart).toEqual([{ kind: 'rebuild' }]);
    const record = h.record()!;
    expect(record.lang).toBe('ko');
    expect(record.queues).toEqual([{ sessionId: 's1', items: [item('a'), item('b')] }]);
    expect(record.conversations).toEqual([]);
    expect(planner.status().phase).toBe('restarting');
  });

  it('when-idle waits for the running turn without asking it to stop', async () => {
    h = harness();
    h.turns = [turn('s1')];
    const planner = new SafeRestartPlanner(h.deps);
    await planner.start({ kind: 'rebuild', mode: 'when-idle', lang: 'en' });

    await step(3000);
    expect(h.calls.steer).toEqual([]);
    expect(h.calls.restart).toEqual([]);
    expect(planner.status()).toMatchObject({ phase: 'waiting', conversations: [{ sessionId: 's1', state: 'running' }] });

    h.turns = [];
    await step();
    expect(h.calls.restart).toHaveLength(1);
    expect(h.record()!.conversations).toEqual([]);
  });

  it('now asks each running turn once, skips run turns and turns awaiting an answer, and records who to tell to continue', async () => {
    h = harness();
    h.turns = [
      turn('s1', { permissionMode: 'acceptEdits' }),
      turn('s2', { runnerHeld: true }),
      turn('s3', { awaitingAnswer: true }),
    ];
    const planner = new SafeRestartPlanner(h.deps);
    await planner.start({ kind: 'rebuild', mode: 'now', lang: 'en' });
    await step(3000);

    expect(h.calls.steer).toEqual([{ sessionId: 's1', content: 'stopRequest' }]);
    expect(planner.status().conversations).toEqual([
      { sessionId: 's1', projectSlug: 'proj', state: 'asked-to-stop' },
      { sessionId: 's2', projectSlug: 'proj', state: 'runner' },
      { sessionId: 's3', projectSlug: 'proj', state: 'awaiting-answer' },
    ]);

    // s3 is answered and works on — now it is asked; a new turn of s1 is asked again.
    h.turns = [turn('s1', { startedAt: 2 }), turn('s3')];
    await step();
    expect(h.calls.steer.map((c) => c.sessionId)).toEqual(['s1', 's1', 's3']);

    h.turns = [];
    await step();
    expect(h.calls.restart).toHaveLength(1);
    expect(h.record()!.conversations).toEqual([
      { sessionId: 's1', projectSlug: 'proj', workingDirectory: '/work/proj' },
      { sessionId: 's3', projectSlug: 'proj', workingDirectory: '/work/proj' },
    ]);
  });

  it('a steer the engine refused is not told to continue', async () => {
    h = harness({ steerTaken: false });
    h.turns = [turn('s1')];
    const planner = new SafeRestartPlanner(h.deps);
    await planner.start({ kind: 'rebuild', mode: 'now', lang: 'en' });
    await step();
    h.turns = [];
    await step();
    expect(h.record()!.conversations).toEqual([]);
  });

  it('pauses each running run tree once and waits for it to stop', async () => {
    h = harness();
    h.runners = [
      { projectSlug: 'p', instanceId: 'root', displayName: 'Root', state: 'running' },
      { projectSlug: 'p', instanceId: 'child', displayName: 'Child', state: 'running', parentInstanceId: 'root' },
      { projectSlug: 'p', instanceId: 'done', displayName: 'Done', state: 'completed' },
    ];
    const planner = new SafeRestartPlanner(h.deps);
    await planner.start({ kind: 'rebuild', mode: 'when-idle', lang: 'en' });
    await step(3000);

    expect(h.calls.pause).toEqual(['p/root']);
    expect(h.calls.restart).toEqual([]);
    expect(planner.status().runners).toEqual([{ projectSlug: 'p', instanceId: 'root', displayName: 'Root', state: 'pausing' }]);

    h.runners = h.runners.map((r) => (r.state === 'running' ? { ...r, state: 'paused' } : r));
    await step();
    expect(h.calls.restart).toHaveLength(1);
    expect(h.record()!.runners).toEqual([{ projectSlug: 'p', instanceId: 'root' }]);
  });

  it('cancel gives everything back: the hold lifts, runs resume, asked conversations are told to continue', async () => {
    h = harness();
    h.turns = [turn('s1')];
    h.runners = [{ projectSlug: 'p', instanceId: 'r', displayName: 'R', state: 'running' }];
    const planner = new SafeRestartPlanner(h.deps);
    await planner.start({ kind: 'rebuild', mode: 'now', lang: 'en' });
    await step();

    planner.cancel();
    await step(0);
    expect(h.calls.hold).toEqual([true, false]);
    expect(h.calls.resume).toEqual(['p/r']);
    expect(h.calls.restore).toEqual([{ sessionId: 's1', continuation: 'cancelledPrompt', items: [] }]);
    expect(planner.status().phase).toBe('idle');

    // The wait stopped with the plan.
    h.turns = [];
    await step(3000);
    expect(h.calls.restart).toEqual([]);
  });

  it('a failed build restarts nothing, gives back and reports why', async () => {
    h = harness({ build: async () => { throw new Error('tsc: 3 errors'); } });
    h.turns = [turn('s1')];
    const planner = new SafeRestartPlanner(h.deps);
    await planner.start({ kind: 'rebuild', mode: 'now', lang: 'en' });
    await step();
    h.turns = [];
    await step();

    expect(h.calls.restart).toEqual([]);
    expect(h.record()).toBeNull();
    expect(h.calls.hold).toEqual([true, false]);
    expect(h.calls.restore).toEqual([{ sessionId: 's1', continuation: 'cancelledPrompt', items: [] }]);
    expect(planner.status()).toMatchObject({ phase: 'failed', error: expect.stringContaining('tsc: 3 errors') });

    // The report clears with a cancel, and a new plan may start.
    planner.cancel();
    expect(planner.status().phase).toBe('idle');
  });

  it('a turn started while it built sends the plan back to waiting and drops the build — the next one has that turn\'s edits', async () => {
    h = harness();
    const planner = new SafeRestartPlanner(h.deps);
    h.deps.build = async () => {
      h.calls.build++;
      h.turns = [turn('late')];
    };
    await planner.start({ kind: 'rebuild', mode: 'when-idle', lang: 'en' });
    expect(planner.status().phase).toBe('waiting');
    expect(h.calls.restart).toEqual([]);

    expect(h.calls.discard).toBe(1);

    h.deps.build = async () => { h.calls.build++; };
    h.turns = [];
    await step();
    expect(h.calls.build).toBe(2);
    expect(h.calls.restart).toHaveLength(1);
  });

  it('a restart that cannot start takes the record back, drops the build and gives everything back', async () => {
    h = harness({ restart: async () => { throw new Error('EPERM: dist is busy'); } });
    h.turns = [turn('s1')];
    h.held = [{ sessionId: 's2', items: [item('a')] }];
    h.runners = [{ projectSlug: 'p', instanceId: 'r', displayName: 'R', state: 'running' }];
    const planner = new SafeRestartPlanner(h.deps);
    await planner.start({ kind: 'rebuild', mode: 'now', lang: 'en' });
    await step();
    h.turns = [];
    h.runners = [{ projectSlug: 'p', instanceId: 'r', displayName: 'R', state: 'paused' }];
    await step();

    expect(h.calls.restart).toHaveLength(1);
    expect(h.record()).toBeNull();
    expect(h.calls.discard).toBe(1);
    expect(h.calls.hold).toEqual([true, false]);
    expect(h.calls.resume).toEqual(['p/r']);
    expect(h.calls.restore).toEqual([{ sessionId: 's1', continuation: 'cancelledPrompt', items: [] }]);
    expect(planner.status()).toMatchObject({ phase: 'failed', error: expect.stringContaining('EPERM: dist is busy') });
  });

  it('now waits at most NOW_WAIT_CAP_MS: then what still runs is cut and told to continue, as restart now does', async () => {
    h = harness();
    h.turns = [turn('s1'), turn('s2', { awaitingAnswer: true }), turn('s3', { runnerHeld: true })];
    const planner = new SafeRestartPlanner(h.deps);
    const started = Date.now();
    await planner.start({ kind: 'rebuild', mode: 'now', lang: 'en' });
    expect(planner.status().deadline).toBe(started + NOW_WAIT_CAP_MS);

    await step(NOW_WAIT_CAP_MS - 2000);
    expect(h.calls.restart).toEqual([]);
    await step(3000);
    expect(h.calls.restart).toHaveLength(1);
    // The asked turn, and the one that waited on an answer; a run's turn stays with its run.
    expect(h.record()!.conversations.map((c) => c.sessionId)).toEqual(['s1', 's2']);
  });

  it('when-idle has no cap', async () => {
    h = harness();
    h.turns = [turn('s1')];
    const planner = new SafeRestartPlanner(h.deps);
    await planner.start({ kind: 'rebuild', mode: 'when-idle', lang: 'en' });
    expect(planner.status().deadline).toBeUndefined();
    await step(NOW_WAIT_CAP_MS * 2);
    expect(h.calls.restart).toEqual([]);
    planner.cancel();
  });

  it('activity counts what an immediate restart would cut: running turns and run trees mid-step', () => {
    h = harness();
    h.turns = [turn('s1'), turn('s2', { awaitingAnswer: true })];
    h.runners = [
      { projectSlug: 'p', instanceId: 'root', displayName: 'Root', state: 'running' },
      { projectSlug: 'p', instanceId: 'child', displayName: 'Child', state: 'running', parentInstanceId: 'root' },
      { projectSlug: 'p', instanceId: 'idle', displayName: 'Idle', state: 'paused' },
    ];
    h.jobs = ['backup'];
    expect(new SafeRestartPlanner(h.deps).activity()).toEqual({ conversations: 2, runners: 1, jobs: ['backup'] });
  });

  describe('background work (ISSUE-197)', () => {
    it('when-idle waits for a running backup, names it, and restarts once it ends', async () => {
      h = harness();
      h.jobs = ['backup'];
      const planner = new SafeRestartPlanner(h.deps);
      await planner.start({ kind: 'rebuild', mode: 'when-idle', lang: 'en' });
      await step(60_000);
      expect(h.calls.build).toBe(0);
      expect(h.calls.restart).toEqual([]);
      expect(planner.status()).toMatchObject({ phase: 'waiting', jobs: ['backup'] });

      h.jobs = [];
      await step();
      expect(h.calls.restart).toHaveLength(1);
    });

    it('now never cuts background work at its cap — it waits on, then restarts', async () => {
      h = harness();
      h.turns = [turn('s1')];
      h.jobs = ['relocation'];
      const planner = new SafeRestartPlanner(h.deps);
      await planner.start({ kind: 'rebuild', mode: 'now', lang: 'en' });
      await step(NOW_WAIT_CAP_MS + 5000);
      expect(h.calls.restart).toEqual([]);
      expect(planner.status().phase).toBe('waiting');

      h.jobs = [];
      await step();
      // The turn still running past the cap is cut once nothing else holds the restart.
      expect(h.calls.restart).toHaveLength(1);
      expect(h.record()!.conversations.map((c) => c.sessionId)).toEqual(['s1']);
    });

    it('a job started while it built is waited for — the build stays, it edits no code', async () => {
      h = harness();
      const planner = new SafeRestartPlanner(h.deps);
      h.deps.build = async () => {
        h.calls.build++;
        h.jobs = ['backup'];
      };
      await planner.start({ kind: 'rebuild', mode: 'when-idle', lang: 'en' });
      expect(planner.status().phase).toBe('waiting');
      expect(h.calls.discard).toBe(0);
      expect(h.calls.restart).toEqual([]);

      h.jobs = [];
      await step();
      expect(h.calls.build).toBe(1);
      expect(h.calls.restart).toHaveLength(1);
    });

    it('restart now cuts background work too', async () => {
      h = harness();
      h.jobs = ['backup'];
      const planner = new SafeRestartPlanner(h.deps);
      await planner.start({ kind: 'rebuild', mode: 'when-idle', lang: 'en' });
      await planner.restartNow();
      expect(h.calls.restart).toHaveLength(1);
    });
  });

  it('an update downloads first; a failed download holds nothing', async () => {
    h = harness({ prepare: async () => { throw new Error('ETARGET'); } });
    const planner = new SafeRestartPlanner(h.deps);
    await planner.start({ kind: 'update', mode: 'when-idle', lang: 'en', version: '2.0.2' });

    expect(h.calls.prepare).toEqual(['2.0.2']);
    expect(h.calls.hold).toEqual([]);
    expect(planner.status()).toMatchObject({ phase: 'failed', error: expect.stringContaining('ETARGET') });
  });

  it('an update restarts with the version it downloaded and does not build', async () => {
    h = harness();
    const planner = new SafeRestartPlanner(h.deps);
    await planner.start({ kind: 'update', mode: 'when-idle', lang: 'en', version: '2.0.2' });
    expect(h.calls.build).toBe(0);
    expect(h.calls.restart).toEqual([{ kind: 'update', version: '2.0.2' }]);
  });

  it('restart now cuts the running turns and tells them to continue after', async () => {
    h = harness();
    h.turns = [turn('s1'), turn('s2', { runnerHeld: true })];
    const planner = new SafeRestartPlanner(h.deps);
    await planner.start({ kind: 'rebuild', mode: 'when-idle', lang: 'en' });
    await planner.restartNow();

    expect(h.calls.restart).toHaveLength(1);
    expect(h.record()!.conversations.map((c) => c.sessionId)).toEqual(['s1']);
  });

  it('stopping one turn keeps its queue and tells it to continue after the restart', async () => {
    h = harness();
    h.turns = [turn('s1')];
    const planner = new SafeRestartPlanner(h.deps);
    await planner.start({ kind: 'rebuild', mode: 'when-idle', lang: 'en' });
    planner.stopTurn('s1');
    await step();

    expect(h.calls.stopTurn).toEqual(['s1']);
    expect(h.record()!.conversations.map((c) => c.sessionId)).toEqual(['s1']);
    expect(() => new SafeRestartPlanner(h.deps).stopTurn('s1')).toThrow(SafeRestartError);
  });

  it('refuses a second plan while one runs', async () => {
    h = harness();
    h.turns = [turn('s1')];
    const planner = new SafeRestartPlanner(h.deps);
    await planner.start({ kind: 'rebuild', mode: 'when-idle', lang: 'en' });
    await expect(planner.start({ kind: 'rebuild', mode: 'now', lang: 'en' })).rejects.toMatchObject({ code: 'PLAN_ACTIVE' });
    planner.cancel();
  });

  describe('the next server', () => {
    it('reads the record once: continue turns first, held items back, only paused runs resumed', async () => {
      h = harness();
      const record: SafeRestartRecord = {
        version: 1,
        createdAt: 1,
        kind: 'rebuild',
        lang: 'ko',
        conversations: [{ sessionId: 's1', projectSlug: 'proj', workingDirectory: '/w', permissionMode: 'acceptEdits' }],
        queues: [{ sessionId: 's1', items: [item('a')] }, { sessionId: 's2', items: [item('b')] }],
        runners: [{ projectSlug: 'p', instanceId: 'paused' }, { projectSlug: 'p', instanceId: 'cut' }],
      };
      fs.writeFileSync(h.deps.recordPath(), JSON.stringify(record));
      h.runners = [
        { projectSlug: 'p', instanceId: 'paused', displayName: 'P', state: 'paused' },
        { projectSlug: 'p', instanceId: 'cut', displayName: 'C', state: 'error-paused' },
      ];
      const planner = new SafeRestartPlanner(h.deps);
      await planner.resumeFromRecord(Promise.resolve());

      expect(h.calls.restore).toEqual([
        { sessionId: 's1', continuation: 'continuePrompt', items: ['a'] },
        { sessionId: 's2', items: ['b'] },
      ]);
      expect(h.calls.resume).toEqual(['p/paused']);
      expect(h.record()).toBeNull();

      // A second boot finds nothing.
      await planner.resumeFromRecord(Promise.resolve());
      expect(h.calls.restore).toHaveLength(2);
    });

    it('an unreadable record is dropped without giving anything back', async () => {
      h = harness();
      fs.writeFileSync(h.deps.recordPath(), '{not json');
      const planner = new SafeRestartPlanner(h.deps);
      await planner.resumeFromRecord(Promise.resolve());
      expect(h.calls.restore).toEqual([]);
      expect(h.record()).toBeNull();
    });
  });
});
