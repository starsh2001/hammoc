import { describe, it, expect, vi, afterAll } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { EngineResidencyRegistry } from '../engineResidencyRegistry.js';
import type { ChatEngine } from '../chatEngine.js';
import { readSessionTailState, type SessionTailState } from '../../utils/sessionTailState.js';
import { mcpSessionRegistry } from '../../utils/mcpSessionRegistry.js';

// RU-02 v2 verdict #1 · #4 · #5 · #6 — the resident-engine registry's reclaim paths.
describe('EngineResidencyRegistry — RU-02 v2', () => {
  /** A residency-capable engine whose close can be held open (a close takes seconds in production). */
  function makeEngine() {
    let live = true;
    let release: (() => void) | null = null;
    let hold = false;
    const close = vi.fn(async () => {
      if (hold) await new Promise<void>((r) => { release = r; });
      live = false;
    });
    const engine = {
      close,
      setResident: vi.fn(),
      isLive: () => live,
      sendMessageWithCallbacks: vi.fn(),
      setPermissionMode: vi.fn(),
      getPermissionMode: vi.fn(),
      rewindFiles: vi.fn(),
      rewindWarning: null,
    };
    return Object.assign(engine as unknown as ChatEngine & { close: typeof close }, {
      holdClose: () => { hold = true; },
      releaseClose: () => release?.(),
      kill: () => { live = false; },
    });
  }

  function clock(start = 1_000) {
    let t = start;
    return { now: () => t, advance: (ms: number) => { t += ms; } };
  }

  const SILENCE_CAP = 30 * 60_000;
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('#1 the idle sweep does not close a later candidate whose turn started while an earlier one was closing', async () => {
    const clk = clock();
    const active = new Set<string>();
    const reg = new EngineResidencyRegistry(
      () => ({ idleTimeoutMs: 60_000, maxEngines: 0, silenceCapMs: SILENCE_CAP }),
      clk.now,
      (id) => active.has(id),
    );
    const a = makeEngine();
    const b = makeEngine();
    await reg.register('a', a, 'sdk');
    await reg.register('b', b, 'sdk');
    clk.advance(120_000); // both idle-expired

    a.holdClose();
    const sweep = reg.sweepIdle();
    await flush(); // the sweep is now awaiting a's close
    expect(a.close).toHaveBeenCalled();

    // A turn starts on b inside that window: it takes the engine and its stream runs.
    expect(reg.get('b')).toBe(b);
    active.add('b');
    a.releaseClose();

    expect(await sweep).toEqual(['a']);
    expect(b.close).not.toHaveBeenCalled();
    expect(reg.peek('b')).toBe(b);
  });

  it('#1 the cap does not close a later victim whose turn started while an earlier one was closing', async () => {
    const clk = clock();
    let maxEngines = 0;
    const active = new Set<string>();
    const reg = new EngineResidencyRegistry(
      () => ({ idleTimeoutMs: 0, maxEngines, silenceCapMs: SILENCE_CAP }),
      clk.now,
      (id) => active.has(id),
    );
    const a = makeEngine();
    const b = makeEngine();
    const c = makeEngine();
    await reg.register('a', a, 'sdk'); clk.advance(10);
    await reg.register('b', b, 'sdk'); clk.advance(10);
    await reg.register('c', c, 'sdk'); clk.advance(10);

    maxEngines = 2; // registering d leaves two over the cap: a and b are the LRU victims
    a.holdClose();
    const registration = reg.register('d', makeEngine(), 'sdk');
    await flush();
    expect(a.close).toHaveBeenCalled();

    expect(reg.get('b')).toBe(b); // b's turn starts while a is closing
    active.add('b');
    a.releaseClose();

    // b is spared; the cap takes the next one instead, as a registration with b already
    // active would have.
    expect(await registration).toEqual(['a', 'c']);
    expect(b.close).not.toHaveBeenCalled();
    expect(reg.peek('b')).toBe(b);
  });

  it('#4 the sweep brings an over-cap resident set back under the cap once the protected turn ends', async () => {
    const clk = clock();
    const active = new Set<string>(['a']);
    const reg = new EngineResidencyRegistry(
      () => ({ idleTimeoutMs: 0, maxEngines: 1, silenceCapMs: SILENCE_CAP }), // idle sweep off
      clk.now,
      (id) => active.has(id),
    );
    const a = makeEngine();
    const b = makeEngine();
    await reg.register('a', a, 'sdk'); clk.advance(10);
    active.add('b');
    await reg.register('b', b, 'sdk'); // a is mid-turn → protected → two resident
    expect(reg.size).toBe(2);

    active.clear(); // both turns end
    clk.advance(10);
    reg.touch('b');
    expect(await reg.sweepIdle()).toEqual(['a']);
    expect(reg.size).toBe(1);
    expect(reg.peek('b')).toBe(b);
  });

  it('#5 the transcript probe is awaited — an asynchronous "still generating" protects the engine', async () => {
    const clk = clock();
    const tails = new Map<string, SessionTailState>();
    const probe = vi.fn(async (_slug: string, sid: string) => tails.get(sid) ?? null);
    const reg = new EngineResidencyRegistry(
      () => ({ idleTimeoutMs: 60_000, maxEngines: 0, silenceCapMs: SILENCE_CAP }),
      clk.now,
      () => false,
      probe,
    );
    const a = makeEngine();
    await reg.register('a', a, 'sdk', 'proj');
    clk.advance(120_000);
    tails.set('a', { settled: false, lastWriteMs: clk.now() - 5_000, backgroundTasks: [], declaredDoneLaunches: [] });

    expect(await reg.liveCount()).toEqual({ total: 1, busy: 1 });
    expect(await reg.sweepIdle()).toEqual([]);
    expect((await reg.recycleIdle('credential-change')).skipped).toEqual(['a']);
    expect(a.close).not.toHaveBeenCalled();
  });

  it('#6 dropping a dead engine on lookup revokes its Hammoc MCP token, like every other teardown', async () => {
    const reg = new EngineResidencyRegistry(() => ({ idleTimeoutMs: 0, maxEngines: 4, silenceCapMs: SILENCE_CAP }));
    const sessionId = `ru02v2-crash-${Date.now()}`;
    const token = mcpSessionRegistry.issueForSession(sessionId, { projectSlug: 'proj', projectPath: '/proj' });
    const engine = makeEngine();
    await reg.register(sessionId, engine, 'sdk');

    engine.kill(); // torn down out of band
    expect(reg.get(sessionId)).toBeUndefined();
    expect(mcpSessionRegistry.resolve(token)).toBeNull();
  });
});

describe('readSessionTailState is asynchronous (RU-02 v2 #5)', () => {
  let dir: string | undefined;
  afterAll(async () => {
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  });

  it('answers through a promise with the verdict, including a record past the old 1MB window', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tail-async-'));
    const assistant = (blocks: unknown[], stop: string | null) =>
      JSON.stringify({ type: 'assistant', message: { content: blocks, stop_reason: stop } });
    const big = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'x'.repeat(1024 * 1024 + 1000) }] } });
    const cases: Array<[string[], boolean]> = [
      [[assistant([{ type: 'tool_use', id: 'tu_1', name: 'Read', input: {} }], 'tool_use')], false],
      [[assistant([{ type: 'text', text: 'done' }], 'end_turn')], true],
      [[assistant([{ type: 'tool_use', id: 'tu_1', name: 'Read', input: {} }], 'tool_use'), big], false],
    ];
    for (const [i, [records, settled]] of cases.entries()) {
      const file = path.join(dir, `s${i}.jsonl`);
      await fs.writeFile(file, records.join('\n') + '\n', 'utf8');
      const pending = readSessionTailState(file);
      expect(pending).toBeInstanceOf(Promise);
      expect((await pending)?.settled).toBe(settled);
    }
    expect(await readSessionTailState(path.join(dir, 'absent.jsonl'))).toBeNull();
  });
});
