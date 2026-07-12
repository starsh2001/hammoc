import { describe, it, expect, vi } from 'vitest';
import { EngineResidencyRegistry } from '../engineResidencyRegistry.js';
import type { ChatEngine } from '../chatEngine.js';
import type { ResidencyPolicyConfig } from '../residencyPolicy.js';

// Story 38.5 (Task 2): the stateful sessionId→engine registry that enacts the pure
// residencyPolicy verdicts. Tests use a mock clock + mock engines (no SDK/socket).
describe('EngineResidencyRegistry (Story 38.5)', () => {
  /** A minimal residency-capable SDK engine mock. */
  function makeEngine(overrides: Partial<Record<'live', boolean>> = {}) {
    let live = overrides.live ?? true;
    const close = vi.fn(async () => { live = false; });
    const setResident = vi.fn();
    const engine = {
      close,
      setResident,
      isLive: () => live,
      // Unused-by-registry members to satisfy the ChatEngine shape at call sites.
      sendMessageWithCallbacks: vi.fn(),
      setPermissionMode: vi.fn(),
      getPermissionMode: vi.fn(),
      rewindFiles: vi.fn(),
      rewindWarning: null,
      _kill: () => { live = false; },
    };
    return engine as unknown as ChatEngine & { close: typeof close; setResident: typeof setResident; _kill: () => void };
  }

  /** A mock clock the test advances explicitly. */
  function clock(start = 1_000) {
    let t = start;
    return { now: () => t, advance: (ms: number) => { t += ms; } };
  }

  const cfg = (c: Partial<ResidencyPolicyConfig>): (() => ResidencyPolicyConfig) =>
    () => ({ idleTimeoutMs: 0, maxEngines: 0, ...c });

  it('registers an SDK engine, marks it resident, and reuses it on get()', async () => {
    const clk = clock();
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 4 }), clk.now);
    const engine = makeEngine();

    await reg.register('s1', engine, 'sdk');
    expect(engine.setResident).toHaveBeenCalledWith(true);
    expect(reg.size).toBe(1);
    expect(reg.get('s1')).toBe(engine);
  });

  it('does NOT register a CLI engine (PTY lifecycle untouched)', async () => {
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 4 }));
    const engine = makeEngine();
    const evicted = await reg.register('s1', engine, 'cli');
    expect(evicted).toEqual([]);
    expect(reg.size).toBe(0);
    expect(reg.get('s1')).toBeUndefined();
  });

  it('does NOT register a residency-incapable engine (feature-detect)', async () => {
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 4 }));
    const bare = { sendMessageWithCallbacks: vi.fn(), setPermissionMode: vi.fn(), getPermissionMode: vi.fn(), rewindFiles: vi.fn(), rewindWarning: null } as unknown as ChatEngine;
    await reg.register('s1', bare, 'sdk');
    expect(reg.size).toBe(0);
  });

  it('drops + closes an engine that was torn down out of band (crash hygiene)', async () => {
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 4 }));
    const engine = makeEngine();
    await reg.register('s1', engine, 'sdk');

    engine._kill(); // simulate a crash / external close → isLive() false
    expect(reg.get('s1')).toBeUndefined();
    expect(reg.size).toBe(0);
  });

  it('replacing a session closes the previous engine', async () => {
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 4 }));
    const a = makeEngine();
    const b = makeEngine();
    await reg.register('s1', a, 'sdk');
    await reg.register('s1', b, 'sdk');
    expect(a.close).toHaveBeenCalledTimes(1);
    expect(reg.get('s1')).toBe(b);
    expect(reg.size).toBe(1);
  });

  it('evicts the least-recently-active engine when over the count cap', async () => {
    const clk = clock();
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 2 }), clk.now);
    const a = makeEngine();
    const b = makeEngine();
    const c = makeEngine();

    await reg.register('a', a, 'sdk'); clk.advance(10);
    await reg.register('b', b, 'sdk'); clk.advance(10);
    // Touch 'a' so 'b' becomes the LRU.
    reg.get('a'); clk.advance(10);
    const evicted = await reg.register('c', c, 'sdk');

    expect(evicted).toEqual(['b']);
    expect(b.close).toHaveBeenCalledTimes(1);
    expect(reg.size).toBe(2);
    expect(reg.get('b')).toBeUndefined();
    expect(reg.get('a')).toBe(a);
    expect(reg.get('c')).toBe(c);
  });

  it('sweepIdle closes + drops engines idle beyond the timeout', async () => {
    const clk = clock();
    const reg = new EngineResidencyRegistry(cfg({ idleTimeoutMs: 60_000 }), clk.now);
    const a = makeEngine();
    const b = makeEngine();
    await reg.register('a', a, 'sdk');
    clk.advance(30_000);
    await reg.register('b', b, 'sdk'); // b is fresher
    clk.advance(40_000); // a: 70s idle (expired), b: 40s idle (fresh)

    const swept = await reg.sweepIdle();
    expect(swept).toEqual(['a']);
    expect(a.close).toHaveBeenCalledTimes(1);
    expect(reg.get('a')).toBeUndefined();
    expect(reg.get('b')).toBe(b);
  });

  it('touch() defers the idle sweep for a session', async () => {
    const clk = clock();
    const reg = new EngineResidencyRegistry(cfg({ idleTimeoutMs: 60_000 }), clk.now);
    const a = makeEngine();
    await reg.register('a', a, 'sdk');
    clk.advance(50_000);
    reg.touch('a');
    clk.advance(50_000); // 50s since touch — still fresh
    expect(await reg.sweepIdle()).toEqual([]);
    clk.advance(20_000); // now 70s since touch — expired
    expect(await reg.sweepIdle()).toEqual(['a']);
  });

  it('sweepIdle does NOT evict a session whose turn is in progress (isActive guard)', async () => {
    const clk = clock();
    const active = new Set<string>(['a']); // 'a' has a turn mid-flight
    const reg = new EngineResidencyRegistry(cfg({ idleTimeoutMs: 60_000 }), clk.now, (id) => active.has(id));
    const a = makeEngine();
    await reg.register('a', a, 'sdk');
    clk.advance(120_000); // far past the idle timeout — idle by the clock alone

    // The stale activity clock says "idle", but the turn is still running → protected.
    // (A slow tool run or an AskUserQuestion awaiting the user looks exactly like this.)
    expect(await reg.sweepIdle()).toEqual([]);
    expect(a.close).not.toHaveBeenCalled();
    expect(reg.peek('a')).toBe(a); // peek, not get — get would refresh the clock

    // Turn ends → no longer active → the next sweep reaps it as normal.
    active.delete('a');
    expect(await reg.sweepIdle()).toEqual(['a']);
    expect(a.close).toHaveBeenCalledTimes(1);
  });

  it('register (LRU) protects an in-progress turn, evicting a fresher idle engine instead', async () => {
    const clk = clock();
    const active = new Set<string>();
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 2 }), clk.now, (id) => active.has(id));
    const a = makeEngine();
    const b = makeEngine();
    const c = makeEngine();

    await reg.register('a', a, 'sdk'); clk.advance(10);
    active.add('a'); // 'a' is the LRU by clock, but its turn is in progress
    await reg.register('b', b, 'sdk'); clk.advance(10);

    // 'c' exceeds the cap. LRU would normally evict 'a' (oldest), but 'a' is active →
    // protected, so the fresher 'b' is evicted instead. Killing 'a' would sever a live turn.
    const evicted = await reg.register('c', c, 'sdk');
    expect(evicted).toEqual(['b']);
    expect(a.close).not.toHaveBeenCalled();
    expect(reg.peek('a')).toBe(a);
    expect(reg.get('c')).toBe(c);
  });

  it('remove() closes + drops explicitly (idempotent)', async () => {
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 4 }));
    const a = makeEngine();
    await reg.register('a', a, 'sdk');
    await reg.remove('a');
    await reg.remove('a'); // no throw, no double close
    expect(a.close).toHaveBeenCalledTimes(1);
    expect(reg.size).toBe(0);
  });

  it('rekey() moves a resident entry to the SDK-assigned session id', async () => {
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 4 }));
    const a = makeEngine();
    await reg.register('pending-x', a, 'sdk');
    reg.rekey('pending-x', 'real-session');
    expect(reg.get('pending-x')).toBeUndefined();
    expect(reg.get('real-session')).toBe(a);
  });

  it('peek() returns the engine without touching activity or crash-evicting (Story 38.7)', async () => {
    const clk = clock();
    const reg = new EngineResidencyRegistry(cfg({ idleTimeoutMs: 60_000 }), clk.now);
    const a = makeEngine();
    await reg.register('a', a, 'sdk');

    // peek does not advance the activity clock: an idle sweep still expires it on schedule.
    clk.advance(30_000);
    expect(reg.peek('a')).toBe(a);
    clk.advance(40_000); // 70s since register, and peek did NOT refresh it
    expect(await reg.sweepIdle()).toEqual(['a']);
  });

  it('peek() does NOT crash-evict a torn-down engine (identity check stays truthful)', async () => {
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 4 }));
    const a = makeEngine();
    await reg.register('a', a, 'sdk');
    a._kill(); // out-of-band teardown → isLive() false
    // Unlike get(), peek reports the still-mapped (dead) handle without dropping it.
    expect(reg.peek('a')).toBe(a);
    expect(reg.size).toBe(1);
    // get() is the one that performs the crash-evict.
    expect(reg.get('a')).toBeUndefined();
    expect(reg.size).toBe(0);
  });

  it('stop() closes every resident engine', async () => {
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 4 }));
    const a = makeEngine();
    const b = makeEngine();
    await reg.register('a', a, 'sdk');
    await reg.register('b', b, 'sdk');
    await reg.stop();
    expect(a.close).toHaveBeenCalledTimes(1);
    expect(b.close).toHaveBeenCalledTimes(1);
    expect(reg.size).toBe(0);
  });

  it('disabled cap (maxEngines=0) never evicts on registration', async () => {
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 0 }));
    for (let i = 0; i < 10; i++) await reg.register(`s${i}`, makeEngine(), 'sdk');
    expect(reg.size).toBe(10);
  });
});
