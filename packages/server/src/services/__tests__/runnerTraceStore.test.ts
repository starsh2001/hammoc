/**
 * RU-15 #9 — the trace collector keeps BOUNDED previews: the response cap
 * existed from Story 54.3; the prompt cap joined it after a file-heavy
 * script's uncapped prompts grew an instance tree to megabytes that the 3 s
 * live poll re-serialized every tick.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** Lets one test hold a background snapshot write open — or just count
 * writes: a hook that returns undefined lets the real write happen. */
const writeHook = vi.hoisted(() => ({ current: null as null | (() => Promise<void> | undefined) }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: (...args: Parameters<typeof actual.writeFile>) => writeHook.current?.() ?? actual.writeFile(...args),
  };
});
import { RunnerTraceStore, TRACE_ARGS_PREVIEW_CHARS, TRACE_PROMPT_PREVIEW_CHARS, TRACE_RESPONSE_PREVIEW_CHARS } from '../runnerTraceStore.js';
import { SCRIPT_LOG_LINE_MAX_CHARS, TRACE_MAX_LOG_NODES } from '../scriptRunner/policy.js';

describe('RU-15 #9 — prompt preview cap', () => {
  it('stores a bounded prompt preview, like the response preview', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    sink.call({
      path: 'main',
      seq: 0,
      prompt: 'p'.repeat(TRACE_PROMPT_PREVIEW_CHARS + 500),
      status: 'completed',
      response: 'r'.repeat(TRACE_RESPONSE_PREVIEW_CHARS + 500),
    });
    const [node] = store.nodes('proj', 'inst');
    expect(node.kind).toBe('call');
    if (node.kind !== 'call') throw new Error('unreachable');
    expect(node.prompt).toHaveLength(TRACE_PROMPT_PREVIEW_CHARS);
    expect(node.promptTruncated).toBe(true);
    expect(node.response).toHaveLength(TRACE_RESPONSE_PREVIEW_CHARS);
    expect(node.responseTruncated).toBe(true);
  });

  it('a child node keeps a bounded preview of its arguments', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    sink.childSpawn({ path: 'main', seq: 0, scriptName: 'kid', args: { n: 1 }, childInstanceId: 'c1' });
    sink.childSpawn({ path: 'main', seq: 1, scriptName: 'kid', args: { blob: 'x'.repeat(TRACE_ARGS_PREVIEW_CHARS + 100) }, childInstanceId: 'c2' });
    const [small, big] = store.nodes('proj', 'inst');
    expect(small).toMatchObject({ kind: 'child', args: { n: 1 } });
    expect(big.kind === 'child' && typeof big.args === 'string' && big.args.length < TRACE_ARGS_PREVIEW_CHARS + 60).toBe(true);
  });

  it('a short prompt is stored as-is, without the truncation flag', () => {
    const store = new RunnerTraceStore();
    store.sinkFor('proj', 'inst').call({ path: 'main', seq: 0, prompt: 'hi', status: 'completed' });
    const [node] = store.nodes('proj', 'inst');
    if (node.kind !== 'call') throw new Error('unreachable');
    expect(node.prompt).toBe('hi');
    expect(node.promptTruncated).toBeUndefined();
  });
});

describe('api.log() lines', () => {
  const logs = (store: RunnerTraceStore) =>
    store.nodes('proj', 'inst').flatMap((n) => (n.kind === 'log' ? [n.message] : []));

  it('lands in the tree in emission order and is the instance last log', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    expect(store.lastLog('proj', 'inst')).toBeUndefined();
    sink.log({ path: 'main', seq: 0, message: 'story 1/2' });
    sink.call({ path: 'main', seq: 0, prompt: 'p', status: 'completed' });
    sink.log({ path: 'main', seq: 1, message: 'story 2/2' });
    expect(store.nodes('proj', 'inst').map((n) => n.kind)).toEqual(['log', 'call', 'log']);
    expect(store.lastLog('proj', 'inst')).toBe('story 2/2');
  });

  it('a replay replaces the lines it re-emits instead of duplicating them', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    sink.log({ path: 'main', seq: 0, message: 'a' });
    sink.log({ path: 'main', seq: 1, message: 'b' });
    sink.log({ path: 'main', seq: 0, message: 'a' });
    sink.log({ path: 'main', seq: 1, message: 'b' });
    sink.log({ path: 'main', seq: 2, message: 'c' });
    expect(logs(store)).toEqual(['a', 'b', 'c']);
  });

  it('keeps only the most recent lines — also behind many call nodes, and across a replay', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    for (let i = 0; i < 50; i++) sink.call({ path: 'main', seq: i, prompt: 'p', status: 'completed' });
    sink.log({ path: 'main', seq: 0, message: 'cut', truncated: true });
    const first = store.nodes('proj', 'inst').at(-1)!;
    expect(first).toMatchObject({ kind: 'log', message: 'cut', messageTruncated: true });
    for (let i = 1; i <= TRACE_MAX_LOG_NODES + 5; i++) sink.log({ path: 'main', seq: i, message: `line ${i}` });
    let kept = logs(store);
    expect(kept).toHaveLength(TRACE_MAX_LOG_NODES);
    expect(kept[0]).toBe('line 6');
    expect(kept.at(-1)).toBe(`line ${TRACE_MAX_LOG_NODES + 5}`);
    expect(store.nodes('proj', 'inst').filter((n) => n.kind === 'call')).toHaveLength(50);

    // A replay re-emits every line from seq 0: the window ends on the same lines.
    sink.log({ path: 'main', seq: 0, message: 'cut', truncated: true });
    for (let i = 1; i <= TRACE_MAX_LOG_NODES + 5; i++) sink.log({ path: 'main', seq: i, message: `line ${i}` });
    kept = logs(store);
    expect(kept).toHaveLength(TRACE_MAX_LOG_NODES);
    expect(kept[0]).toBe('line 6');
    expect(kept.at(-1)).toBe(`line ${TRACE_MAX_LOG_NODES + 5}`);
  });

  it('a new node never takes an order in use — not after an appended node, not in the slot an evicted line left', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    sink.call({ path: 'main', seq: 0, prompt: 'y', status: 'completed' });
    sink.log({ path: 'main', seq: 0, message: 'z' });
    sink.generation('fp');
    sink.log({ path: 'main', seq: 0, message: 'z' }); // the last node first
    for (let i = 1; i <= TRACE_MAX_LOG_NODES; i++) sink.log({ path: 'main', seq: i, message: `tail ${i}` }); // appended; z leaves the window
    sink.call({ path: 'main', seq: 0, prompt: 'y', status: 'completed', outcome: 'cache' }); // back to y
    for (let i = 1; i <= 1100; i++) sink.call({ path: 'main', seq: i, prompt: `n${i}`, status: 'completed' });
    const orders = store.nodes('proj', 'inst').map((n) => n.order);
    expect(new Set(orders).size).toBe(orders.length);
  });

  it('a generation keeps the tree until the script ends, then drops what the run never reached', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    sink.log({ path: 'main', seq: 0, message: 'step 1' });
    sink.call({ path: 'main', seq: 0, prompt: 'p', status: 'failed', errorCode: 'X' });
    sink.log({ path: 'main', seq: 1, message: 'failed: X' });
    sink.log({ path: 'main', seq: 2, message: 'giving up' });
    const view = () => store.nodes('proj', 'inst').map((n) => (n.kind === 'log' ? n.message : `${n.kind}:${n.kind === 'call' ? n.status : ''}`));
    // Resume: nothing is dropped when the run starts.
    sink.generation('src-v1');
    expect(view()).toEqual(['step 1', 'call:failed', 'failed: X', 'giving up']);
    expect(store.lastLog('proj', 'inst')).toBe('giving up');
    // The re-run replaces nodes IN PLACE: the call now succeeds, the catch
    // block never recurs, the next line takes key log:main:1.
    sink.log({ path: 'main', seq: 0, message: 'step 1' });
    sink.call({ path: 'main', seq: 0, prompt: 'p', status: 'completed', outcome: 'fresh' });
    sink.log({ path: 'main', seq: 1, message: 'step 2' });
    expect(view()).toEqual(['step 1', 'call:completed', 'step 2', 'giving up']);
    // The script ended: the line it never reached leaves.
    sink.scriptEnded();
    expect(view()).toEqual(['step 1', 'call:completed', 'step 2']);
    expect(store.lastLog('proj', 'inst')).toBe('step 2');
  });

  it('a run interrupted mid-replay loses nothing — the tree and its order stay', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    sink.generation('src-v1');
    sink.log({ path: 'main', seq: 0, message: 'story 1/3' });
    sink.callResend({ path: 'main', seq: 0 });
    sink.call({ path: 'main', seq: 0, prompt: 'a', status: 'completed' });
    sink.log({ path: 'main', seq: 1, message: 'story 2/3' });
    sink.call({ path: 'main', seq: 1, prompt: 'b', status: 'completed' });
    sink.log({ path: 'main', seq: 2, message: 'story 3/3' });
    const before = store.nodes('proj', 'inst');
    // A resume replays the first story, then is paused / aborted (no scriptEnded).
    sink.generation('src-v1');
    sink.log({ path: 'main', seq: 0, message: 'story 1/3' });
    sink.call({ path: 'main', seq: 0, prompt: 'a', status: 'completed', outcome: 'cache' });
    const after = store.nodes('proj', 'inst');
    expect(after.map((n) => [n.kind, n.order])).toEqual(before.map((n) => [n.kind, n.order]));
    expect(after.find((n) => n.kind === 'call')).toMatchObject({ outcome: 'cache', resends: 1 }); // the replayed call keeps its count
    expect(store.lastLog('proj', 'inst')).toBe('story 3/3'); // a replayed line is not progress
  });

  it('project slugs follow the registry rule: one project per case on Windows, distinct on POSIX', () => {
    const store = new RunnerTraceStore();
    store.sinkFor('D--Repo', 'a').log({ path: 'main', seq: 0, message: 'one' });
    const same = process.platform === 'win32';
    expect(store.lastLog('d--repo', 'a')).toBe(same ? 'one' : undefined);
    expect(Object.keys(store.lastLogs('d--repo'))).toEqual(same ? ['a'] : []);
  });

  it('lastLogs lists the latest line per instance of ONE project', () => {
    const store = new RunnerTraceStore();
    store.sinkFor('proj', 'a').log({ path: 'main', seq: 0, message: 'a1' });
    store.sinkFor('proj', 'a').log({ path: 'main', seq: 1, message: 'a2' });
    store.sinkFor('proj', 'silent').call({ path: 'main', seq: 0, prompt: 'p', status: 'completed' });
    store.sinkFor('other', 'b').log({ path: 'main', seq: 0, message: 'b1' });
    expect(store.lastLogs('proj')).toEqual({ a: 'a2' });
  });

  it('past the 200-line window: a replay keeps the tree as it was — order and lines — mid-way and at the end', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    sink.generation('v1');
    for (let i = 0; i < TRACE_MAX_LOG_NODES + 1; i++) {
      sink.log({ path: 'main', seq: i, message: `step ${i}` });
      sink.call({ path: 'main', seq: i, prompt: `p${i}`, status: 'completed' });
    }
    sink.scriptEnded();
    const view = () => store.nodes('proj', 'inst').map((n) => (n.kind === 'log' ? n.message : n.kind === 'call' ? n.prompt : n.kind));
    const before = view();
    expect(before.filter((v) => v.startsWith('step'))).toHaveLength(TRACE_MAX_LOG_NODES);
    expect(before.slice(0, 3)).toEqual(['p0', 'step 1', 'p1']); // 'step 0' left the window

    sink.generation('v1');
    sink.log({ path: 'main', seq: 0, message: 'step 0' }); // replays a line the window evicted
    expect(view()).toEqual(before);
    expect(store.lastLog('proj', 'inst')).toBe(`step ${TRACE_MAX_LOG_NODES}`);
    sink.call({ path: 'main', seq: 0, prompt: 'p0', status: 'completed', outcome: 'cache' });
    for (let i = 1; i < TRACE_MAX_LOG_NODES + 1; i++) {
      sink.log({ path: 'main', seq: i, message: `step ${i}` });
      sink.call({ path: 'main', seq: i, prompt: `p${i}`, status: 'completed', outcome: 'cache' });
    }
    expect(view()).toEqual(before);
    sink.scriptEnded();
    expect(view()).toEqual(before);
    expect(store.lastLog('proj', 'inst')).toBe(`step ${TRACE_MAX_LOG_NODES}`);
  });

  it('when the run ends, the tree takes the order the run emitted — an edit that removed a call', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    const view = () => store.nodes('proj', 'inst').map((n) => (n.kind === 'log' ? n.message : n.kind === 'call' ? n.prompt : n.kind));
    sink.generation('v1');
    sink.log({ path: 'main', seq: 0, message: 'step1' });
    sink.call({ path: 'main', seq: 0, prompt: 'A', status: 'completed' });
    sink.log({ path: 'main', seq: 1, message: 'step2' });
    sink.call({ path: 'main', seq: 1, prompt: 'B', status: 'completed' });
    sink.log({ path: 'main', seq: 2, message: 'step3' });
    sink.call({ path: 'main', seq: 2, prompt: 'C', status: 'completed' });
    sink.scriptEnded();
    // The edit removes call A: the per-kind keys shift.
    sink.generation('v2');
    sink.log({ path: 'main', seq: 0, message: 'step1' });
    sink.log({ path: 'main', seq: 1, message: 'step2' });
    sink.call({ path: 'main', seq: 0, prompt: 'B', status: 'completed', outcome: 'fresh' });
    sink.log({ path: 'main', seq: 2, message: 'phase3' });
    sink.call({ path: 'main', seq: 1, prompt: 'C', status: 'completed', outcome: 'fresh' });
    sink.scriptEnded();
    expect(view()).toEqual(['step1', 'step2', 'B', 'phase3', 'C']);
    // New nodes after the end append.
    sink.log({ path: 'main', seq: 3, message: 'late' });
    expect(view().at(-1)).toBe('late');
  });

  it('a short edited run ends with ITS lines, even when the old timeline filled the window', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    const logs = () => store.nodes('proj', 'inst').flatMap((n) => (n.kind === 'log' ? [n.message] : []));
    sink.generation('v1');
    for (let i = 0; i < 300; i++) sink.log({ path: 'main', seq: i, message: `old ${i}` });
    sink.scriptEnded();
    expect(logs()).toHaveLength(TRACE_MAX_LOG_NODES);
    sink.generation('v2');
    for (let i = 0; i < 10; i++) {
      sink.log({ path: 'main', seq: i, message: `new ${i}` });
      // While it runs, the progress line is the edited run's own — even though
      // the old timeline's lines still fill the visible window.
      expect(store.lastLog('proj', 'inst')).toBe(`new ${i}`);
    }
    sink.scriptEnded();
    expect(logs()).toEqual(Array.from({ length: 10 }, (_, i) => `new ${i}`));
    expect(store.lastLog('proj', 'inst')).toBe('new 9');
  });

  it('the end-of-run order follows emission even when the window evicted lines along the way', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    const view = () => store.nodes('proj', 'inst').map((n) => (n.kind === 'log' ? n.message : n.kind === 'call' ? n.prompt : n.kind));
    let seq = 0;
    const line = (i: number) => sink.log({ path: 'main', seq: seq++, message: `line ${i}` });
    sink.generation('v1');
    for (let i = 0; i <= 28; i++) line(i);
    sink.call({ path: 'main', seq: 0, prompt: 'A', status: 'completed' });
    for (let i = 29; i <= 38; i++) line(i);
    sink.call({ path: 'main', seq: 1, prompt: 'B', status: 'completed' });
    for (let i = 39; i <= 200; i++) line(i);
    sink.scriptEnded();
    // Edited: the call comes first now.
    seq = 0;
    sink.generation('v2');
    sink.call({ path: 'main', seq: 0, prompt: 'A', status: 'completed', outcome: 'fresh' });
    for (let i = 0; i <= 21; i++) line(i);
    sink.call({ path: 'main', seq: 1, prompt: 'B', status: 'completed', outcome: 'fresh' });
    for (let i = 22; i <= 200; i++) line(i);
    sink.scriptEnded();
    const expected = ['A', ...Array.from({ length: 21 }, (_, i) => `line ${i + 1}`), 'B', ...Array.from({ length: 179 }, (_, i) => `line ${i + 22}`)];
    expect(view()).toEqual(expected);
  });

  it('emission positions never collide once lines left the window (the end-of-run order stays exact)', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    const view = () => store.nodes('proj', 'inst').map((n) => (n.kind === 'log' ? n.message : n.kind === 'call' ? n.prompt : n.kind));
    sink.generation('v1');
    for (let i = 0; i < 250; i++) {
      sink.log({ path: 'main', seq: i, message: `line ${i}` });
      if (i === 120) sink.call({ path: 'main', seq: 0, prompt: 'X', status: 'completed' });
    }
    sink.scriptEnded();
    const expected = [
      ...Array.from({ length: 71 }, (_, i) => `line ${i + 50}`),
      'X',
      ...Array.from({ length: 129 }, (_, i) => `line ${i + 121}`),
    ];
    expect(view()).toEqual(expected);
  });

  it('the first line of an edited run is progress at once — and the progress line survives a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hs-trace-lastlog-'));
    try {
      const store = new RunnerTraceStore({ instanceDir: () => dir });
      const sink = store.sinkFor('proj', 'inst');
      sink.generation('v1');
      for (let i = 1; i <= 3; i++) sink.log({ path: 'main', seq: i - 1, message: `old ${i}` });
      // An edited run emits its first line, then is stopped.
      sink.generation('v2');
      sink.log({ path: 'main', seq: 0, message: 'new 1' });
      expect(store.lastLog('proj', 'inst')).toBe('new 1');
      store.flush();
      const after = new RunnerTraceStore({ instanceDir: () => dir });
      after.nodes('proj', 'inst');
      expect(after.lastLog('proj', 'inst')).toBe('new 1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a long same-source replay never walks the progress line back — also after a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hs-trace-reach-'));
    try {
      const store = new RunnerTraceStore({ instanceDir: () => dir });
      const sink = store.sinkFor('proj', 'inst');
      sink.generation('v1');
      for (let i = 1; i <= 12; i++) sink.log({ path: 'main', seq: i - 1, message: `check ${i}` });
      store.flush();
      // Restarted server, plain resume: the replay (hours, with real timers) re-emits check 1…
      const after = new RunnerTraceStore({ instanceDir: () => dir });
      const sink2 = after.sinkFor('proj', 'inst');
      sink2.generation('v1');
      for (let i = 1; i <= 5; i++) {
        sink2.log({ path: 'main', seq: i - 1, message: `check ${i}` });
        expect(after.lastLog('proj', 'inst')).toBe('check 12');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a resumed edited run keeps its progress line moving past the window of the old timeline', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    sink.generation('v1');
    for (let i = 0; i < 300; i++) sink.log({ path: 'main', seq: i, message: `old ${i}` });
    sink.scriptEnded();
    sink.generation('v2');
    for (let i = 0; i < 10; i++) sink.log({ path: 'main', seq: i, message: `new ${i}` });
    // Stopped; resumed with the same (edited) source: replay, then new lines.
    sink.generation('v2');
    for (let i = 0; i < 10; i++) sink.log({ path: 'main', seq: i, message: `new ${i}` });
    sink.log({ path: 'main', seq: 10, message: 'new 10' });
    expect(store.lastLog('proj', 'inst')).toBe('new 10');
  });

  it('a run that ends without a line leaves no progress line', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    sink.generation('v1');
    sink.log({ path: 'main', seq: 0, message: 'old' });
    sink.scriptEnded();
    sink.generation('v2');
    sink.scriptEnded();
    expect(store.lastLog('proj', 'inst')).toBeUndefined();
  });

  it('a resumed run that leaves its replay shows its own progress — and owns it when it ends', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    const logs = () => store.nodes('proj', 'inst').flatMap((n) => (n.kind === 'log' ? [n.message] : []));
    sink.generation('v1');
    sink.log({ path: 'main', seq: 0, message: 'start' });
    sink.call({ path: 'main', seq: 0, prompt: 'p', status: 'failed', errorCode: 'X' });
    for (let i = 1; i <= 300; i++) sink.log({ path: 'main', seq: i, message: `failed ${i}` });
    sink.scriptEnded(); // threw out of its body
    expect(store.lastLog('proj', 'inst')).toBe('failed 300');
    // Same source resumed: the failed call (retracted) runs again and succeeds.
    sink.generation('v1');
    sink.log({ path: 'main', seq: 0, message: 'start' });
    expect(store.lastLog('proj', 'inst')).toBe('failed 300'); // still the replay
    sink.call({ path: 'main', seq: 0, prompt: 'p', status: 'completed', outcome: 'fresh' });
    sink.log({ path: 'main', seq: 1, message: 'done' });
    expect(store.lastLog('proj', 'inst')).toBe('done'); // left the replay: progress
    sink.scriptEnded();
    expect(logs()).toEqual(['start', 'done']);
    expect(store.lastLog('proj', 'inst')).toBe('done');
  });

  it('a long replay of lines the window evicted stays linear (no per-line shift of the whole tree)', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    const N = 20_000;
    sink.generation('v1');
    for (let i = 0; i < N; i++) {
      sink.log({ path: 'main', seq: i, message: `l${i}` });
      sink.session({ path: 'main', seq: i, action: 'created', sessionId: `s${i}` });
    }
    sink.scriptEnded();
    const before = store.nodes('proj', 'inst').map((n) => n.kind);
    sink.generation('v1');
    const started = performance.now();
    for (let i = 0; i < N; i++) {
      sink.log({ path: 'main', seq: i, message: `l${i}` });
      sink.session({ path: 'main', seq: i, action: 'replayed', sessionId: `s${i}` });
    }
    // ~0.1 s linear; the quadratic shift took ~1 s on the same machine.
    expect(performance.now() - started).toBeLessThan(400);
    sink.scriptEnded();
    expect(store.nodes('proj', 'inst').map((n) => n.kind)).toEqual(before);
  });

  it('progress made by lines the visible tree did not take is saved too', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hs-trace-skip-'));
    try {
      const store = new RunnerTraceStore({ instanceDir: () => dir });
      const sink = store.sinkFor('proj', 'inst');
      sink.generation('v1');
      for (let i = 0; i < 300; i++) sink.log({ path: 'main', seq: i, message: `old ${i}` });
      sink.scriptEnded();
      store.flush();
      sink.generation('v2');
      sink.log({ path: 'main', seq: 0, message: 'new 0' });
      store.flush(); // written — nothing pending any more
      for (let i = 1; i < 10; i++) sink.log({ path: 'main', seq: i, message: `new ${i}` });
      expect(store.lastLog('proj', 'inst')).toBe('new 9');
      store.flush();
      const after = new RunnerTraceStore({ instanceDir: () => dir });
      after.nodes('proj', 'inst');
      expect(after.lastLog('proj', 'inst')).toBe('new 9');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a branch that left its replay does not make the replayed lines of another branch progress', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    sink.generation('v1');
    sink.log({ path: 'main.p0b0', seq: 0, message: 'A 1' });
    sink.log({ path: 'main.p0b1', seq: 0, message: 'B 1' });
    sink.log({ path: 'main.p0b1', seq: 1, message: 'B 2' });
    // Resumed, same source: branch A leaves its replay; branch B still replays.
    sink.generation('v1');
    sink.call({ path: 'main.p0b0', seq: 0, prompt: 'a', status: 'completed', outcome: 'fresh' });
    sink.log({ path: 'main.p0b0', seq: 0, message: 'A 1' });
    expect(store.lastLog('proj', 'inst')).toBe('A 1'); // A's line after leaving the replay is progress
    sink.log({ path: 'main.p0b1', seq: 0, message: 'B 1' }); // B is still replaying
    expect(store.lastLog('proj', 'inst')).toBe('A 1');
  });

  it('a replay whose concurrent work on one path arrives in another order is still no progress', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    sink.generation('v1');
    // Original run: two parallel prompts on 'main', b finished first.
    sink.log({ path: 'main', seq: 0, message: 'b done' });
    sink.log({ path: 'main', seq: 1, message: 'a done' });
    for (let i = 1; i <= 9; i++) sink.log({ path: 'main', seq: i + 1, message: `item ${i}` });
    // Same-source resume: the cached answers return in request order — a first.
    sink.generation('v1');
    sink.log({ path: 'main', seq: 0, message: 'a done' });
    sink.log({ path: 'main', seq: 1, message: 'b done' });
    expect(store.lastLog('proj', 'inst')).toBe('item 9');
  });

  it('an older snapshot without reach still keeps a same-source replay from walking the progress line back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hs-trace-noreach-'));
    try {
      const line = (seq: number, message: string) => [`log:main:${seq}`, { kind: 'log', order: seq, path: 'main', seq, message }];
      writeFileSync(
        join(dir, 'trace.json'),
        JSON.stringify({ version: 1, nodes: [line(0, 'step 1'), line(1, 'step 2')], resends: [], sourceFingerprint: 'v1', lastLog: 'step 2' }),
      );
      const store = new RunnerTraceStore({ instanceDir: () => dir });
      const sink = store.sinkFor('proj', 'inst');
      sink.generation('v1');
      sink.log({ path: 'main', seq: 0, message: 'step 1' });
      expect(store.lastLog('proj', 'inst')).toBe('step 2');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an edited run stopped before its first line restarts with an EMPTY reach, not the one of the old source', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hs-trace-emptyreach-'));
    try {
      const store = new RunnerTraceStore({ instanceDir: () => dir });
      const sink = store.sinkFor('proj', 'inst');
      sink.generation('v1');
      for (let i = 0; i < 3; i++) sink.log({ path: 'main', seq: i, message: `old ${i}` });
      sink.generation('v2'); // stopped before any line
      store.flush();
      const after = new RunnerTraceStore({ instanceDir: () => dir });
      const sink2 = after.sinkFor('proj', 'inst');
      sink2.generation('v2');
      sink2.log({ path: 'main', seq: 0, message: 'new 0' });
      expect(after.lastLog('proj', 'inst')).toBe('new 0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an edited run adding many nodes before the old tail stays linear (no per-node shift)', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    sink.generation('v1');
    for (let i = 0; i < 20_000; i++) sink.call({ path: 'main', seq: i, prompt: `p${i}`, status: 'completed' });
    // Edited source: a tight logging loop, placed before the old tail.
    sink.generation('v2');
    const started = performance.now();
    for (let i = 0; i < 20_000; i++) sink.log({ path: 'main', seq: i, message: `l${i}` });
    // Spaced orders: ~0.1 s; a per-node shift of the whole tree took ~1.3 s.
    expect(performance.now() - started).toBeLessThan(500);
    const nodes = store.nodes('proj', 'inst');
    // The new lines sit before the old calls, in emission order.
    const firstCall = nodes.findIndex((n) => n.kind === 'call');
    expect(nodes.slice(0, firstCall).map((n) => (n.kind === 'log' ? n.message : ''))).toEqual(
      Array.from({ length: TRACE_MAX_LOG_NODES }, (_, i) => `l${20_000 - TRACE_MAX_LOG_NODES + i}`),
    );
    expect(new Set(nodes.map((n) => n.order)).size).toBe(nodes.length);
  });

  it('a non-string field never makes the store write a snapshot its loader rejects', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hs-trace-coerce-'));
    try {
      const store = new RunnerTraceStore({ instanceDir: () => dir });
      const sink = store.sinkFor('proj', 'inst');
      sink.generation('v1');
      sink.call({ path: 'main', seq: 0, prompt: 42 as unknown as string, status: 'failed', errorCode: 'X' });
      sink.sessionSaved({ name: 7 as unknown as string, sessionId: 's' });
      store.flush();
      const after = new RunnerTraceStore({ instanceDir: () => dir });
      expect(after.nodes('proj', 'inst').map((n) => n.kind)).toEqual(['call', 'session-saved']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a node the run emits a second time (a name saved twice) does not pull the cursor back', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    sink.generation('v1');
    sink.sessionSaved({ name: 'worker', sessionId: 's' });
    for (let i = 0; i < TRACE_MAX_LOG_NODES; i++) sink.log({ path: 'main', seq: i, message: `l${i}` });
    sink.sessionSaved({ name: 'worker', sessionId: 's' });
    sink.log({ path: 'main', seq: TRACE_MAX_LOG_NODES, message: 'after' });
    const logs = store.nodes('proj', 'inst').flatMap((n) => (n.kind === 'log' ? [n.message] : []));
    expect(logs.at(-1)).toBe('after');
    expect(store.lastLog('proj', 'inst')).toBe('after');
  });

  it('a node its own loader would reject is never written — the rest of the tree survives a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hs-trace-gate-'));
    try {
      const store = new RunnerTraceStore({ instanceDir: () => dir });
      const sink = store.sinkFor('proj', 'inst');
      sink.generation('v1');
      sink.log({ path: 'main', seq: 0, message: 'good' });
      sink.call({ path: 'main', seq: 'bad' as unknown as number, prompt: 'p', status: 'failed', errorCode: 'X' });
      sink.call({ path: 'main', seq: 1, prompt: { toString: 'x' } as unknown as string, status: 'failed', errorCode: 'X' });
      store.flush();
      const after = new RunnerTraceStore({ instanceDir: () => dir });
      expect(after.nodes('proj', 'inst').map((n) => n.kind)).toEqual(['log', 'call']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a fresh call at a reused key does not inherit the old call\'s resends', () => {
    const store = new RunnerTraceStore();
    const sink = store.sinkFor('proj', 'inst');
    sink.callResend({ path: 'main', seq: 0 });
    sink.call({ path: 'main', seq: 0, prompt: 'old', status: 'completed' });
    sink.generation('src-v2'); // an edited source: the call at main:0 is a new one
    sink.call({ path: 'main', seq: 0, prompt: 'new', status: 'completed', outcome: 'fresh' });
    expect(store.nodes('proj', 'inst')[0]).toMatchObject({ prompt: 'new', resends: 0 });
  });
});

describe('disk snapshot — the tree survives a restart', () => {
  const dirs: string[] = [];
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'hs-trace-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  /** A background write the test holds open until finish(). */
  const deferredWrite = () => {
    let started!: () => void;
    let finish!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const done = new Promise<void>((r) => (finish = r));
    return { started: startedP, finish, start: () => { started(); return done; } };
  };
  /** What a restarted server reads back as the instance's latest log line. */
  const storedLastLog = (dir: string) => {
    const store = new RunnerTraceStore({ instanceDir: () => dir });
    store.nodes('proj', 'inst');
    return store.lastLog('proj', 'inst');
  };

  it('a new store (a restarted server) reads the tree, the last log and the resend counts back', () => {
    const dir = tempDir();
    const first = new RunnerTraceStore({ instanceDir: () => dir });
    const sink = first.sinkFor('proj', 'inst');
    sink.session({ path: 'main', seq: 0, action: 'created', sessionId: 's1' });
    sink.log({ path: 'main', seq: 0, message: 'story 1/2' });
    sink.callResend({ path: 'main', seq: 0 });
    sink.call({ path: 'main', seq: 0, prompt: 'p', status: 'completed', response: 'r' });
    first.flush();

    const second = new RunnerTraceStore({ instanceDir: () => dir });
    expect(second.has('proj', 'inst')).toBe(true);
    expect(second.nodes('proj', 'inst')).toEqual(first.nodes('proj', 'inst'));
    expect(second.lastLog('proj', 'inst')).toBe('story 1/2');

    // A resume's replay replaces the loaded nodes and sorts after them.
    const replay = second.sinkFor('proj', 'inst');
    replay.session({ path: 'main', seq: 0, action: 'replayed', sessionId: 's1' });
    replay.log({ path: 'main', seq: 0, message: 'story 1/2' });
    replay.call({ path: 'main', seq: 0, prompt: 'p', status: 'completed', outcome: 'cache', response: 'r' });
    const nodes = second.nodes('proj', 'inst');
    expect(nodes.map((n) => n.kind)).toEqual(['session', 'log', 'call']);
    expect(nodes[2]).toMatchObject({ kind: 'call', outcome: 'cache', resends: 1 });
  });

  it('a resend count alone costs no write (it reaches disk inside its settled call node), and a failed write is retried by the next flush', () => {
    const dir = tempDir();
    const store = new RunnerTraceStore({ instanceDir: () => dir });
    const sink = store.sinkFor('proj', 'inst');
    sink.log({ path: 'main', seq: 0, message: 'old' });
    store.flush();
    const before = readFileSync(join(dir, 'trace.json'), 'utf8');
    sink.callResend({ path: 'main', seq: 0 });
    store.flush();
    expect(readFileSync(join(dir, 'trace.json'), 'utf8')).toBe(before);
    expect(JSON.parse(before).resends).toEqual([]);
    sink.call({ path: 'main', seq: 0, prompt: 'p', status: 'completed', outcome: 'fresh', response: 'r' });
    store.flush();
    const settled = JSON.parse(readFileSync(join(dir, 'trace.json'), 'utf8')) as { nodes: [string, { resends?: number }][] };
    expect(settled.nodes.find(([key]) => key === 'call:main:0')?.[1].resends).toBe(1);
    // A snapshot without the field still loads — it is no longer read.
    const { resends: _dropped, ...withoutResends } = JSON.parse(readFileSync(join(dir, 'trace.json'), 'utf8'));
    writeFileSync(join(dir, 'trace.json'), JSON.stringify(withoutResends));
    expect(new RunnerTraceStore({ instanceDir: () => dir }).nodes('proj', 'inst')).toHaveLength(2);

    // A write that fails (a directory sits where the flush temp file goes)
    // leaves the tree dirty.
    const blocked = tempDir();
    mkdirSync(join(blocked, 'trace.json.flush.tmp'));
    const failing = new RunnerTraceStore({ instanceDir: () => blocked });
    failing.sinkFor('proj', 'inst').log({ path: 'main', seq: 0, message: 'final' });
    failing.flush();
    expect(existsSync(join(blocked, 'trace.json'))).toBe(false);
    rmSync(join(blocked, 'trace.json.flush.tmp'), { recursive: true });
    failing.flush();
    expect(storedLastLog(blocked)).toBe('final');
    expect(existsSync(join(blocked, 'trace.json.flush.tmp'))).toBe(false);
    // Stale leftovers of a write an earlier process never finished are cleaned
    // on first access; a fresh temp file (a write possibly in flight) is kept.
    const stale = join(blocked, 'trace.json.tmp');
    writeFileSync(stale, 'partial');
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(stale, old, old);
    writeFileSync(join(blocked, 'trace.json.flush.tmp'), 'fresh');
    new RunnerTraceStore({ instanceDir: () => blocked }).nodes('proj', 'inst');
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(blocked, 'trace.json.flush.tmp'))).toBe(true);
  });

  it('the debounced write lands in the background — including changes made while it was in flight', async () => {
    const dir = tempDir();
    const store = new RunnerTraceStore({ instanceDir: () => dir });
    const sink = store.sinkFor('proj', 'inst');
    sink.log({ path: 'main', seq: 0, message: 'first' });
    const stored = () => storedLastLog(dir);
    await vi.waitFor(() => expect(stored()).toBe('first'), { timeout: 5_000 });
    sink.log({ path: 'main', seq: 1, message: 'second' });
    await vi.waitFor(() => expect(stored()).toBe('second'), { timeout: 5_000 });
    expect(existsSync(join(dir, 'trace.json.tmp'))).toBe(false);
  });

  it('the exit flush writes a tree whose background write is still in flight', async () => {
    const dir = tempDir();
    const store = new RunnerTraceStore({ instanceDir: () => dir });
    const sink = store.sinkFor('proj', 'inst');
    sink.log({ path: 'main', seq: 0, message: 'first' });
    store.flush();
    const held = deferredWrite();
    writeHook.current = held.start;
    sink.log({ path: 'main', seq: 1, message: 'last' });
    await held.started;
    try {
      store.flush();
      expect(storedLastLog(dir)).toBe('last');
    } finally {
      writeHook.current = null;
      held.finish();
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(storedLastLog(dir)).toBe('last');
    expect(existsSync(join(dir, 'trace.json.tmp'))).toBe(false);
  });

  it('a failed background write is retried a bounded number of times', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const dir = tempDir();
      const store = new RunnerTraceStore({ instanceDir: () => dir });
      const sink = store.sinkFor('proj', 'inst');
      let attempts = 0;
      let failing = true;
      writeHook.current = () => {
        attempts++;
        return failing ? Promise.reject(new Error('EBUSY')) : Promise.resolve();
      };
      // Timers are fake, real disk IO is not: spin on immediates until the
      // condition holds (or give up after plenty).
      const settle = async (done: () => boolean = () => false) => {
        for (let i = 0; i < 5_000 && !done(); i++) await new Promise((r) => setImmediate(r));
      };
      // A successful (sync) write ends the failure streak — each scenario
      // below starts from a healthy disk, so the debounce is back to 1 s.
      let healSeq = 100;
      const healDisk = () => {
        writeHook.current = null;
        sink.log({ path: 'heal', seq: healSeq++, message: 'ok' });
        store.flush();
      };
      // First attempt fails; the retry (5 s) + backed-off debounce (2 s) lands when the disk is back.
      sink.log({ path: 'main', seq: 0, message: 'x' });
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(attempts).toBe(1);
      failing = false;
      writeHook.current = null; // real writes from here
      await vi.advanceTimersByTimeAsync(5_000 + 2_000);
      await settle(() => storedLastLog(dir) === 'x');
      expect(storedLastLog(dir)).toBe('x');

      // A persistent failure: 1 + 3 retries, then no further timer.
      healDisk();
      failing = true;
      writeHook.current = () => {
        attempts++;
        return Promise.reject(new Error('EBUSY'));
      };
      attempts = 0;
      sink.log({ path: 'main', seq: 1, message: 'y' });
      for (const wait of [1_000, 5_000 + 1_000, 10_000 + 1_000, 15_000 + 1_000, 120_000]) {
        await vi.advanceTimersByTimeAsync(wait);
        await settle();
      }
      expect(attempts).toBe(4);
      expect(storedLastLog(dir)).toBe('ok');

      // A new change during a failure episode cancels the pending retry: the
      // new episode gets its own 1 + 3 attempts, never more.
      healDisk();
      writeHook.current = () => {
        attempts++;
        return Promise.reject(new Error('EBUSY'));
      };
      attempts = 0;
      sink.log({ path: 'main', seq: 2, message: 'z' });
      await vi.advanceTimersByTimeAsync(1_000); // attempt 1 fails → retry in 5 s
      await settle();
      sink.log({ path: 'main', seq: 3, message: 'w' }); // new episode — the 5 s retry is dropped
      for (const wait of [1_000, 5_000 + 1_000, 10_000 + 1_000, 15_000 + 1_000, 120_000]) {
        await vi.advanceTimersByTimeAsync(wait);
        await settle();
      }
      expect(attempts).toBe(1 + 4);

      // A change whose debounce fires WHILE an older write is still running,
      // and that older write then fails: the change still gets its write.
      healDisk();
      attempts = 0;
      let failLate!: () => void;
      writeHook.current = () => {
        attempts++;
        return new Promise<void>((_, reject) => {
          failLate = () => reject(new Error('EBUSY'));
        });
      };
      sink.log({ path: 'main', seq: 4, message: 't' });
      await vi.advanceTimersByTimeAsync(1_000); // write of 't' in flight (held)
      await settle();
      sink.log({ path: 'main', seq: 5, message: 's' });
      await vi.advanceTimersByTimeAsync(1_000); // its debounce fires, skipped (writing)
      await settle();
      expect(attempts).toBe(1);
      writeHook.current = null; // the disk is fine again
      failLate();
      await settle();
      await vi.advanceTimersByTimeAsync(2_000); // one failure → the debounce backed off to 2 s
      await settle(() => storedLastLog(dir) === 's');
      expect(storedLastLog(dir)).toBe('s');

      // A change that lands WHILE a write is failing: that write's failure
      // does not spend the new episode's budget — still 1 + 3 for it.
      healDisk();
      attempts = 0;
      let release!: () => void;
      writeHook.current = () => {
        attempts++;
        return new Promise<void>((_, reject) => {
          release = () => reject(new Error('EBUSY'));
        });
      };
      sink.log({ path: 'main', seq: 6, message: 'v' });
      await vi.advanceTimersByTimeAsync(1_000); // attempt of episode A in flight
      await settle();
      sink.log({ path: 'main', seq: 7, message: 'u' }); // episode B begins
      release(); // episode A's write fails now
      await settle();
      writeHook.current = () => {
        attempts++;
        return Promise.reject(new Error('EBUSY'));
      };
      for (const wait of [1_000, 5_000 + 1_000, 10_000 + 1_000, 15_000 + 1_000, 120_000]) {
        await vi.advanceTimersByTimeAsync(wait);
        await settle();
      }
      expect(attempts).toBe(1 + 4);
      // The exit flush still writes it.
      writeHook.current = null;
      store.flush();
      expect(storedLastLog(dir)).toBe('u');
      expect(storedLastLog(dir)).not.toBe('t');
    } finally {
      writeHook.current = null;
      vi.useRealTimers();
    }
  });

  it('an edited source that reaches nothing sweeps the old timeline when it ends — also after a restart', () => {
    const dir = tempDir();
    const store = new RunnerTraceStore({ instanceDir: () => dir });
    const sink = store.sinkFor('proj', 'inst');
    expect(store.has('proj', 'inst')).toBe(false);
    sink.generation('v1');
    expect(store.has('proj', 'inst')).toBe(true); // a container ran — an empty tree is still a tree
    store.flush();
    expect(new RunnerTraceStore({ instanceDir: () => dir }).has('proj', 'inst')).toBe(true); // …and survives a restart
    sink.log({ path: 'main', seq: 0, message: 'a' });
    sink.call({ path: 'main', seq: 0, prompt: 'p', status: 'completed' });
    store.flush();
    // A restarted server reads the tree and the fingerprint from the snapshot.
    const after = new RunnerTraceStore({ instanceDir: () => dir });
    const sink2 = after.sinkFor('proj', 'inst');
    expect(after.nodes('proj', 'inst').map((n) => n.kind)).toEqual(['log', 'call']);
    // An edited source that reaches nothing and ends (threw at its first
    // statement): every node of the old timeline leaves; the fingerprint stays.
    sink2.generation('v2');
    expect(after.nodes('proj', 'inst')).toHaveLength(2);
    sink2.scriptEnded();
    expect(after.nodes('proj', 'inst')).toEqual([]);
    expect(after.lastLog('proj', 'inst')).toBeUndefined();
    after.flush();
    const third = new RunnerTraceStore({ instanceDir: () => dir });
    expect(third.has('proj', 'inst')).toBe(true); // a recorded, EMPTY tree
    expect(third.nodes('proj', 'inst')).toEqual([]);
  });

  it('an interrupted generation leaves the snapshot as it was', () => {
    const dir = tempDir();
    const first = new RunnerTraceStore({ instanceDir: () => dir });
    const sink = first.sinkFor('proj', 'inst');
    sink.generation('v1');
    sink.call({ path: 'main', seq: 0, prompt: 'p', status: 'completed' });
    sink.call({ path: 'main', seq: 1, prompt: 'q', status: 'completed' });
    first.flush();
    sink.generation('v1'); // resumed, then stopped before replaying anything
    first.flush();
    expect(new RunnerTraceStore({ instanceDir: () => dir }).nodes('proj', 'inst')).toHaveLength(2);
  });

  it('under consecutive failures the write cadence backs off (2 s, 4 s, 8 s …) and stops at the retry bound', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const dir = tempDir();
      const store = new RunnerTraceStore({ instanceDir: () => dir });
      const sink = store.sinkFor('proj', 'inst');
      const at: number[] = [];
      let now = 0;
      writeHook.current = () => {
        at.push(now);
        return Promise.reject(new Error('EBUSY'));
      };
      const tick = async (ms: number) => {
        now += ms;
        await vi.advanceTimersByTimeAsync(ms);
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      };
      sink.log({ path: 'main', seq: 0, message: 'x' });
      // attempt 1 at 1 s (debounce); retry 5 s + backed-off debounce 2 s → 8 s;
      // retry 10 s + 4 s → 22 s; retry 15 s + 8 s → 45 s; then the bound.
      for (let i = 0; i < 120; i++) await tick(1_000);
      expect(at).toEqual([1_000, 8_000, 22_000, 45_000]);
    } finally {
      writeHook.current = null;
      vi.useRealTimers();
    }
  });

  it('a tree that is slow to serialize is written less often (the event-loop duty cycle stays bounded)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let clock = 0;
    // Every serialization "takes" 250 ms → the next write waits 250 × 20 = 5 s.
    const now = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 250));
    try {
      const dir = tempDir();
      const store = new RunnerTraceStore({ instanceDir: () => dir });
      const sink = store.sinkFor('proj', 'inst');
      let writes = 0;
      writeHook.current = () => {
        writes++;
        return Promise.resolve();
      };
      const settle = async () => {
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      };
      sink.log({ path: 'main', seq: 0, message: 'a' });
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(writes).toBe(1);
      sink.log({ path: 'main', seq: 1, message: 'b' });
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(writes).toBe(1); // not after the plain 1 s debounce
      await vi.advanceTimersByTimeAsync(4_000);
      await settle();
      expect(writes).toBe(2);
    } finally {
      now.mockRestore();
      writeHook.current = null;
      vi.useRealTimers();
    }
  });

  it('a large tree under a stream of small changes is rewritten at a bounded byte rate', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const dir = tempDir();
      const store = new RunnerTraceStore({ instanceDir: () => dir });
      const sink = store.sinkFor('proj', 'inst');
      let writes = 0;
      writeHook.current = () => {
        writes++;
        return undefined; // the real write happens
      };
      const settle = async () => {
        for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
      };
      // ~1 MB of call previews.
      for (let i = 0; i < 300; i++) {
        sink.call({ path: 'main', seq: i, prompt: 'p'.repeat(1_700), status: 'completed', response: 'r'.repeat(1_700) });
      }
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(writes).toBe(1);
      // A logging wait loop: one small change a second for a minute.
      for (let s = 0; s < 60; s++) {
        sink.log({ path: 'main', seq: s, message: `waiting ${s}` });
        await vi.advanceTimersByTimeAsync(1_000);
        await settle();
      }
      // ~1 MB at 64 KB/s ≈ one write per ~16 s, not one per second.
      expect(writes).toBeLessThanOrEqual(6);
    } finally {
      writeHook.current = null;
      vi.useRealTimers();
    }
  });

  it('the byte rate counts real UTF-8 bytes (a Korean-heavy tree is three times its length)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const dir = tempDir();
      const store = new RunnerTraceStore({ instanceDir: () => dir });
      const sink = store.sinkFor('proj', 'inst');
      let writes = 0;
      writeHook.current = () => {
        writes++;
        return undefined;
      };
      const settle = async () => {
        for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
      };
      // ~400 K characters of Korean ≈ 1.2 MB of UTF-8.
      for (let i = 0; i < 100; i++) {
        sink.call({ path: 'main', seq: i, prompt: '가'.repeat(1_900), status: 'completed', response: '나'.repeat(1_900) });
      }
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(writes).toBe(1);
      for (let s = 0; s < 60; s++) {
        sink.log({ path: 'main', seq: s, message: `대기 ${s}` });
        await vi.advanceTimersByTimeAsync(1_000);
        await settle();
      }
      // ~1.2 MB at 64 KB/s ≈ one write per ~18 s → at most 4 in a minute
      // (counting characters it would be one per ~6 s → ~10).
      expect(writes).toBeLessThanOrEqual(5);
    } finally {
      writeHook.current = null;
      vi.useRealTimers();
    }
  });

  it('a probe failure that is not "directory gone" keeps the tree dirty for the exit flush', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const dir = tempDir();
      const store = new RunnerTraceStore({ instanceDir: () => dir });
      const sink = store.sinkFor('proj', 'inst');
      // The background write fails with something OTHER than ENOENT.
      writeHook.current = () => Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
      sink.log({ path: 'main', seq: 0, message: 'last' });
      await vi.advanceTimersByTimeAsync(1_000);
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
      writeHook.current = null;
      store.flush(); // the exit flush still has it
      expect(storedLastLog(dir)).toBe('last');
    } finally {
      writeHook.current = null;
      vi.useRealTimers();
    }
  });

  it('never recreates a cleaned-up instance directory, and an unreadable snapshot is "no tree"', () => {
    const gone = join(tempDir(), 'gone');
    const store = new RunnerTraceStore({ instanceDir: () => gone });
    store.sinkFor('proj', 'inst').call({ path: 'main', seq: 0, prompt: 'p', status: 'completed' });
    store.flush();
    expect(existsSync(gone)).toBe(false);

    const dir = tempDir();
    writeFileSync(join(dir, 'trace.json'), '{broken');
    const broken = new RunnerTraceStore({ instanceDir: () => dir });
    expect(broken.has('proj', 'inst')).toBe(false);
    expect(broken.nodes('proj', 'inst')).toEqual([]);
  });

  it('a parsable snapshot of the wrong shape is "no tree" and never poisons the order counter', () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'trace.json'),
      JSON.stringify({ version: 1, nodes: [['call:main:0', { kind: 'call', path: 'main', seq: 0 }]], resends: [] }),
    );
    const store = new RunnerTraceStore({ instanceDir: () => dir });
    expect(store.has('proj', 'inst')).toBe(false);
    // A node of a known kind missing a field the renderer dereferences.
    const dir2 = tempDir();
    writeFileSync(
      join(dir2, 'trace.json'),
      JSON.stringify({ version: 1, nodes: [['log:main:0', { kind: 'log', order: 0, seq: 0, message: 'x' }]], resends: [] }),
    );
    expect(new RunnerTraceStore({ instanceDir: () => dir2 }).has('proj', 'inst')).toBe(false);
    // Another version's snapshot is left untouched — memory only from then on.
    const dirV = tempDir();
    const foreign = JSON.stringify({ version: 2, nodes: [], resends: [] });
    writeFileSync(join(dirV, 'trace.json'), foreign);
    const v = new RunnerTraceStore({ instanceDir: () => dirV });
    expect(v.has('proj', 'inst')).toBe(false);
    v.sinkFor('proj', 'inst').log({ path: 'main', seq: 0, message: 'new' });
    v.flush();
    expect(readFileSync(join(dirV, 'trace.json'), 'utf8')).toBe(foreign);
    // A snapshot that exists but cannot be READ (a directory in its place
    // stands in for a lock): not corrupt — memory only, never overwritten.
    const dirL = tempDir();
    mkdirSync(join(dirL, 'trace.json'));
    const locked = new RunnerTraceStore({ instanceDir: () => dirL });
    expect(locked.has('proj', 'inst')).toBe(false);
    locked.sinkFor('proj', 'inst').log({ path: 'main', seq: 0, message: 'mem' });
    locked.flush();
    expect(existsSync(join(dirL, 'trace.json', '.'))).toBe(true); // still the directory — untouched
    // No usable version = corrupt, not foreign: "no tree", and the next write replaces it.
    const dirC = tempDir();
    writeFileSync(join(dirC, 'trace.json'), '{}');
    const c = new RunnerTraceStore({ instanceDir: () => dirC });
    expect(c.has('proj', 'inst')).toBe(false);
    c.sinkFor('proj', 'inst').log({ path: 'main', seq: 0, message: 'fresh' });
    c.flush();
    expect(storedLastLog(dirC)).toBe('fresh');
    // An extreme stored order never pushes the store-wide counter out of range.
    const dir3 = tempDir();
    writeFileSync(
      join(dir3, 'trace.json'),
      JSON.stringify({
        version: 1,
        nodes: [
          ['log:main:1', { kind: 'log', order: Number.MAX_SAFE_INTEGER, path: 'main', seq: 1, message: 'b' }],
          ['log:main:0', { kind: 'log', order: 7, path: 'main', seq: 0, message: 'a' }],
        ],
        resends: [],
      }),
    );
    const big = new RunnerTraceStore({ instanceDir: () => dir3 });
    expect(big.nodes('proj', 'inst').map((n) => (n.kind === 'log' ? n.message : ''))).toEqual(['a', 'b']);
    big.sinkFor('proj', 'inst').log({ path: 'main', seq: 2, message: 'c' });
    const orders = big.nodes('proj', 'inst').map((n) => n.order);
    expect(orders.every((o) => Number.isSafeInteger(o))).toBe(true);
    expect(orders).toEqual([...orders].sort((x, y) => x - y));
    // Beyond the bounds our own writer keeps = not ours: an over-long line, too many lines.
    const logNode = (i: number, message: string) => [`log:main:${i}`, { kind: 'log', order: i, path: 'main', seq: i, message }];
    for (const nodes of [
      [logNode(0, 'x'.repeat(SCRIPT_LOG_LINE_MAX_CHARS + 1))],
      Array.from({ length: TRACE_MAX_LOG_NODES + 1 }, (_, i) => logNode(i, 'l')),
    ]) {
      const d = tempDir();
      // With a fingerprint: a rejected snapshot must not pass as an empty recorded tree.
      writeFileSync(join(d, 'trace.json'), JSON.stringify({ version: 1, nodes, resends: [], sourceFingerprint: 'v1' }));
      expect(new RunnerTraceStore({ instanceDir: () => d }).has('proj', 'inst')).toBe(false);
    }
    // Optional fields of the wrong type, and a live child node nesting a subtree.
    for (const node of [
      { kind: 'call', order: 0, path: 'main', seq: 0, prompt: 'p', status: 'failed', resends: 0, errorCode: { bad: 1 } },
      { kind: 'child', order: 0, path: 'main', seq: 0, scriptName: 's', childInstanceId: 'c', nodes: [{}] },
    ]) {
      const d = tempDir();
      writeFileSync(join(d, 'trace.json'), JSON.stringify({ version: 1, nodes: [['k', node]], resends: [] }));
      expect(new RunnerTraceStore({ instanceDir: () => d }).has('proj', 'inst')).toBe(false);
    }
    store.sinkFor('proj', 'inst').log({ path: 'main', seq: 0, message: 'fresh' });
    expect(Number.isSafeInteger(store.nodes('proj', 'inst')[0].order)).toBe(true);
  });
});

describe('BS-34 — recorded sessions for the session-list runner groups', () => {
  it('lists the sessions a tree records — from memory, or from the snapshot without loading the tree', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hs-trace-sessions-'));
    try {
      mkdirSync(join(dir, 'inst'));
      const options = { instanceDir: (_slug: string, id: string) => join(dir, id) };
      const writer = new RunnerTraceStore(options);
      const sink = writer.sinkFor('proj', 'inst');
      sink.session({ path: 'main', seq: 0, action: 'created', sessionId: 'a' });
      sink.session({ path: 'main', seq: 1, action: 'loaded', sessionId: 'a' });
      sink.session({ path: 'main.p0b1', seq: 0, action: 'forked', sessionId: 'b', parentSessionId: 'a' });
      sink.log({ path: 'main', seq: 0, message: 'step' });
      expect(writer.sessionIds('proj', 'inst')).toEqual(['a', 'b']);
      writer.flush();

      const reader = new RunnerTraceStore(options);
      expect(reader.sessionIds('proj', 'inst')).toEqual(['a', 'b']);
      // Not loaded: the in-memory-only progress line is still unknown.
      expect(reader.lastLog('proj', 'inst')).toBeUndefined();
      expect(reader.sessionIds('proj', 'never-ran')).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('signals a session node added and a session node swept when the script ends — not other nodes', () => {
    const store = new RunnerTraceStore();
    const changes: string[] = [];
    store.onSessionsChange((slug, id) => changes.push(`${slug}/${id}`));
    const sink = store.sinkFor('proj', 'inst');
    sink.session({ path: 'main', seq: 0, action: 'created', sessionId: 'a' });
    sink.log({ path: 'main', seq: 0, message: 'step' });
    expect(changes).toEqual(['proj/inst']);
    // A run that ends without reaching the session sweeps it.
    sink.generation('fp-2');
    sink.scriptEnded();
    expect(store.sessionIds('proj', 'inst')).toEqual([]);
    expect(changes).toEqual(['proj/inst', 'proj/inst']);
    // Nothing session-shaped swept: no signal.
    sink.generation('fp-3');
    sink.scriptEnded();
    expect(changes).toHaveLength(2);
  });
});
