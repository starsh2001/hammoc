/**
 * The trace generation turns over on the container's first SCRIPT message
 * (not the arming heartbeat, not a boot failure) — a fork that fails,
 * synchronously or asynchronously, or a container that never runs the
 * script, re-runs nothing, so the previous run's tree and progress lines
 * (lastLog) must stay.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { RunnerTraceStore } from '../../runnerTraceStore.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../errors.js';
import { MockScriptEngine } from '../mockEngine.js';
import type { EngineSendArgs, EngineTurnResult } from '../types.js';
import { makeRunner, useTempHammocHome, waitFor } from './testUtils.js';

const forkMode = vi.hoisted(() => ({ current: 'real' as 'real' | 'sync-fail' | 'async-fail' }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    fork: (...args: Parameters<typeof actual.fork>) => {
      if (forkMode.current === 'sync-fail') throw Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' });
      if (forkMode.current === 'async-fail') {
        // A ChildProcess whose spawn fails after fork() returned: 'error' then
        // 'close', never 'spawn'.
        const fake = Object.assign(new EventEmitter(), {
          pid: undefined,
          connected: false,
          exitCode: null,
          killed: false,
          send: () => false,
          kill: () => true,
          unref: () => undefined,
        });
        setImmediate(() => {
          fake.emit('error', Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' }));
          fake.emit('close', null, null);
        });
        return fake as unknown as ReturnType<typeof actual.fork>;
      }
      return actual.fork(...args);
    },
  };
});

useTempHammocHome();
const LONG = 60_000;

describe('a prompt the host error-paused on stays in the tree', () => {
  it('a delivery-unknown turn is a failed call node of the run it stopped', { timeout: LONG }, async () => {
    forkMode.current = 'real';
    class DeliveryUnknownEngine extends MockScriptEngine {
      override async send(args: EngineSendArgs): Promise<EngineTurnResult> {
        if (args.prompt === 'spawn') {
          throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ENGINE_DELIVERY_UNKNOWN, 'thread id never surfaced');
        }
        return super.send(args);
      }
    }
    const traceStore = new RunnerTraceStore();
    const { runner } = makeRunner('paused-call', new DeliveryUnknownEngine(), { traceSink: traceStore.sinkFor('p', 'paused-call') });
    expect((await runner.start(`const s = await api.session(); await s.prompt('spawn');`)).status).toBe('error-paused');
    // The op's own failure handling runs after the pause settled the run.
    await waitFor(() => traceStore.nodes('p', 'paused-call').some((n) => n.kind === 'call'));
    expect(traceStore.nodes('p', 'paused-call').filter((n) => n.kind === 'call')).toEqual([
      expect.objectContaining({ prompt: 'spawn', status: 'failed', errorCode: SCRIPT_RUNNER_ERRORS.ENGINE_DELIVERY_UNKNOWN }),
    ]);
  });
});

describe('a turn the script left in flight is not traced after the script ended', () => {
  it('its abort at the instance end adds no node to the final tree', { timeout: LONG }, async () => {
    forkMode.current = 'real';
    const traceStore = new RunnerTraceStore();
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'x' ? 30_000 : 0) });
    const { runner } = makeRunner('left-in-flight', engine, { traceSink: traceStore.sinkFor('p', 'left-in-flight') });
    const out = await runner.start(`const s = await api.session(); s.prompt('x').catch(() => {}); api.log('after'); return 1;`);
    expect(out.status).toBe('completed');
    expect(runner.events.some((e) => e.startsWith('script-done'))).toBe(true);
    // The abort's failure handling settles after the run did.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(traceStore.nodes('p', 'left-in-flight').map((n) => n.kind)).toEqual(['session', 'log']);
  });
});

describe('the host refuses a malformed path-bearing op', () => {
  it('answers the defined error, records nothing, traces nothing', { timeout: LONG }, async () => {
    forkMode.current = 'real';
    const traceStore = new RunnerTraceStore();
    const { runner, store } = makeRunner('forged-op', new MockScriptEngine(), { traceSink: traceStore.sinkFor('p', 'forged-op') });
    const done = runner.start(`await new Promise(() => {});`);
    expect(await waitFor(() => runner['child'] !== null)).toBe(true);
    const child = runner['child']!;
    const answers: Array<{ id: number; error?: { code: string } }> = [];
    const send = child.send.bind(child);
    child.send = ((message: { type?: string; id: number; error?: { code: string } }, ...rest: unknown[]) => {
      if (message.type === 'opResult') answers.push(message);
      return (send as (...a: unknown[]) => boolean)(message, ...rest);
    }) as typeof child.send;
    const recordsBefore = store.load().length;
    child.emit('message', { type: 'op', id: 901, op: 'prompt', ref: 0, text: 'x' }); // no path at all
    child.emit('message', { type: 'op', id: 902, op: 'prompt', path: 'main', seq: 'a', ref: 0, text: 'x' });
    child.emit('message', { type: 'op', id: 903, op: 'readProjectFile', path: { p: 1 }, seq: 0, relPath: 'a' });
    expect(await waitFor(() => answers.length === 3)).toBe(true);
    expect(answers.map((a) => a.error?.code)).toEqual(Array(3).fill('SCRIPT_RUNNER_INVALID_STATE'));
    expect(store.load().length).toBe(recordsBefore);
    expect(traceStore.nodes('p', 'forged-op').filter((n) => n.kind !== 'log')).toEqual([]);
    runner.abort('test teardown');
    await done;
  });
});

describe('log generation turnover waits for a live container', () => {
  it('the turnover happens on the first message of the container, not before', { timeout: LONG }, async () => {
    forkMode.current = 'real';
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    const traceStore = new RunnerTraceStore();
    const { runner } = makeRunner('fork-first-msg', engine, { traceSink: traceStore.sinkFor('p', 'fork-first-msg') });
    const run = runner.start(`api.log('story 1/1'); const s = await api.session(); await s.prompt('slow'); return 1;`);
    await waitFor(() => engine.callCount > 0);
    await runner.pause();
    expect((await run).status).toBe('paused');
    expect(traceStore.lastLog('p', 'fork-first-msg')).toBe('story 1/1');
    const resumed = runner.resume();
    // The container exists (fork returned) but has not spoken: the tree is intact.
    expect(traceStore.lastLog('p', 'fork-first-msg')).toBe('story 1/1');
    expect(traceStore.nodes('p', 'fork-first-msg').length).toBeGreaterThan(0);
    expect((await resumed).status).toBe('completed');
    // …and the replay rebuilt it after the turnover.
    expect(traceStore.lastLog('p', 'fork-first-msg')).toBe('story 1/1');
    expect(traceStore.nodes('p', 'fork-first-msg').find((n) => n.kind === 'call')).toMatchObject({ outcome: 'cache' });
  });

  it('an EDITED resume whose fork fails keeps the whole tree; the next successful one rebuilds it', { timeout: LONG }, async () => {
    forkMode.current = 'real';
    const engine = new MockScriptEngine({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
    const traceStore = new RunnerTraceStore();
    const { runner } = makeRunner('fork-edited', engine, { traceSink: traceStore.sinkFor('p', 'fork-edited') });
    const run = runner.start(`api.log('step 1'); const s = await api.session(); await s.prompt('a'); await s.prompt('slow'); return 1;`);
    await waitFor(() => engine.callCount > 1);
    await runner.pause();
    expect((await run).status).toBe('paused');
    const kinds = () => traceStore.nodes('p', 'fork-edited').map((n) => n.kind);
    // The pause lands at the turn boundary — both calls are in the tree.
    const before = kinds();
    expect(before).toEqual(['log', 'session', 'call', 'call']);

    forkMode.current = 'sync-fail';
    try {
      expect((await runner.resume(`api.log('step 1'); const s = await api.session(); await s.prompt('a'); return 2;`)).status).toBe('error-paused');
    } finally {
      forkMode.current = 'real';
    }
    expect(kinds()).toEqual(before); // nothing re-ran — nothing dropped
    expect(traceStore.lastLog('p', 'fork-edited')).toBe('step 1');

    const out = await runner.resume();
    expect(out.status).toBe('completed');
    expect(out.status === 'completed' ? out.value : null).toBe(2); // the edited source ran
    expect(kinds()).toEqual(['log', 'session', 'call']); // the edit dropped the 'slow' call
    expect(traceStore.nodes('p', 'fork-edited').find((n) => n.kind === 'call')).toMatchObject({ prompt: 'a', outcome: 'cache' });
  });

  for (const mode of ['sync-fail', 'async-fail'] as const) {
    it(`a resume whose fork fails (${mode}) keeps the previous run's log lines`, { timeout: LONG }, async () => {
      forkMode.current = 'real';
      const engine = new MockScriptEngine({ delayFor: (p) => (p === 'slow' ? 400 : 0) });
      const traceStore = new RunnerTraceStore();
      const { runner } = makeRunner(`fork-${mode}`, engine, { traceSink: traceStore.sinkFor('p', `fork-${mode}`) });
      const run = runner.start(`api.log('story 2/5'); const s = await api.session(); await s.prompt('slow'); return 1;`);
      await waitFor(() => engine.callCount > 0);
      await runner.pause();
      expect((await run).status).toBe('paused');
      expect(traceStore.lastLog('p', `fork-${mode}`)).toBe('story 2/5');

      forkMode.current = mode;
      try {
        const out = await runner.resume();
        expect(out.status).toBe('error-paused');
      } finally {
        forkMode.current = 'real';
      }
      expect(runner.state).toBe('error-paused');
      expect(traceStore.lastLog('p', `fork-${mode}`)).toBe('story 2/5');
      expect(traceStore.nodes('p', `fork-${mode}`).filter((n) => n.kind === 'log')).toHaveLength(1);
      runner.abort('test teardown');
    });
  }
});
