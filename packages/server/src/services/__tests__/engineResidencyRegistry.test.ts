import { describe, it, expect, vi } from 'vitest';
import { EngineResidencyRegistry } from '../engineResidencyRegistry.js';
import type { ChatEngine } from '../chatEngine.js';
import type { ResidencyPolicyConfig } from '../residencyPolicy.js';
import type { SessionTailState } from '../../utils/sessionTailState.js';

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
    () => ({ idleTimeoutMs: 0, maxEngines: 0, silenceCapMs: SILENCE_CAP, ...c });

  /**
   * The silence cap these fixtures run with. In production this is the resolved
   * `backgroundWatchdogMinutes` preference; here it is just a known number so a test can
   * sit either side of it.
   */
  const SILENCE_CAP = 30 * 60_000;

  /** A transcript tail that says the turn has NOT settled, last written `agoMs` ago. */
  const generating = (now: number, agoMs = 0): SessionTailState => ({ settled: false, lastWriteMs: now - agoMs });
  /** A transcript tail that says the turn is over. */
  const settled = (now: number, agoMs = 0): SessionTailState => ({ settled: true, lastWriteMs: now - agoMs });

  it('registers an SDK engine, marks it resident, and reuses it on get()', async () => {
    const clk = clock();
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 4 }), clk.now);
    const engine = makeEngine();

    await reg.register('s1', engine, 'sdk');
    expect(engine.setResident).toHaveBeenCalledWith(true);
    expect(reg.size).toBe(1);
    expect(reg.get('s1')).toBe(engine);
  });

  it('recycleIdle drops idle engines but spares one mid-turn (credential change)', async () => {
    // After the OAuth credential on disk is replaced, a resident engine still holds the previous
    // account's token in memory — it has to be recycled or the switch never reaches that session.
    // A session with a turn in flight is the exception: severing its control channel would kill
    // live work, so it is reported back instead of closed.
    const clk = clock();
    const busy = 'streaming';
    const reg = new EngineResidencyRegistry(
      cfg({ maxEngines: 4 }),
      clk.now,
      (sessionId) => sessionId === busy,
    );
    const idleEngine = makeEngine();
    const busyEngine = makeEngine();
    await reg.register('idle', idleEngine, 'sdk');
    await reg.register(busy, busyEngine, 'sdk');

    const { recycled, skipped } = await reg.recycleIdle('credential-change');

    expect(recycled).toEqual(['idle']);
    expect(skipped).toEqual([busy]);
    expect(idleEngine.close).toHaveBeenCalled();
    expect(busyEngine.close).not.toHaveBeenCalled();
    expect(reg.peek(busy)).toBe(busyEngine);
  });

  it('liveCount reports the same busy set recycleIdle would skip (Story BS-18 AC9)', async () => {
    // The account-switch guard asks this BEFORE doing anything, and the recycle answers with
    // `skipped` afterwards. Two definitions of "busy" would let the confirmation dialog promise
    // one number while the recycle leaves behind another — so the same predicate serves both,
    // and this pins the two together on one fixture rather than trusting the reading.
    const clk = clock();
    const busy = 'streaming';
    const reg = new EngineResidencyRegistry(
      cfg({ maxEngines: 4 }),
      clk.now,
      (sessionId) => sessionId === busy,
    );
    await reg.register('idle-1', makeEngine(), 'sdk');
    await reg.register('idle-2', makeEngine(), 'sdk');
    await reg.register(busy, makeEngine(), 'sdk');

    const counts = await reg.liveCount();
    expect(counts).toEqual({ total: 3, busy: 1 });
    // Counting alone: nothing was evicted, which is what makes it usable before a decision.
    expect(reg.size).toBe(3);

    const { skipped } = await reg.recycleIdle('credential-change');
    expect(skipped).toHaveLength(counts.busy);
  });

  it('liveCount is {0,0} on an empty registry, so the guard lets the switch straight through', async () => {
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 4 }));
    expect(await reg.liveCount()).toEqual({ total: 0, busy: 0 });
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

  it('sweepIdle does NOT evict a session a client is viewing, and the idle clock starts when the viewer leaves', async () => {
    // A session someone has open on screen is not idle however long since its last
    // turn (Claude Desktop's "timeout on hidden" rule). The sweep re-stamps its clock
    // on every pass, so the timeout counts from the moment the last viewer leaves.
    const clk = clock();
    let viewed = true;
    const reg = new EngineResidencyRegistry(
      cfg({ idleTimeoutMs: 60_000 }),
      clk.now,
      () => false,
      () => null,
      (sessionId) => sessionId === 'a' && viewed,
    );
    const a = makeEngine();
    await reg.register('a', a, 'sdk');
    clk.advance(50_000);
    expect(await reg.sweepIdle()).toEqual([]); // re-stamps a's clock
    clk.advance(50_000); // 100s since the turn — still viewed, still not idle
    expect(await reg.sweepIdle()).toEqual([]);
    viewed = false; // the last viewer leaves: the clock last stamped at this sweep
    clk.advance(50_000); // 50s off-screen — under the timeout
    expect(await reg.sweepIdle()).toEqual([]);
    clk.advance(20_000); // 70s off-screen — expired
    expect(await reg.sweepIdle()).toEqual(['a']);
    expect(a.close).toHaveBeenCalledTimes(1);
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

  it('sweepIdle does NOT evict a session whose transcript tail has not settled', async () => {
    const clk = clock();
    // 'a' has NO foreground running stream (isActive=false) but a background-task
    // auto-resume follow-up keeps generating on the resident engine — the engine
    // subprocess appends JSONL directly, so only its records reveal it.
    const tails = new Map<string, SessionTailState>();
    const reg = new EngineResidencyRegistry(
      cfg({ idleTimeoutMs: 60_000 }),
      clk.now,
      () => false, // never "active" by the foreground-stream check
      (_slug, sid) => tails.get(sid) ?? null,
    );
    const a = makeEngine();
    await reg.register('a', a, 'sdk', 'proj');
    clk.advance(120_000); // stale activity clock — idle by the clock + isActive alone

    // The tail says the turn has not settled → still generating → protected.
    // (Production 2026-07-13: this is exactly the engine that was wrongly reclaimed.)
    tails.set('a', generating(clk.now(), 10_000));
    expect(await reg.sweepIdle()).toEqual([]);
    expect(a.close).not.toHaveBeenCalled();
    expect(reg.peek('a')).toBe(a);

    // Generation finished (end_turn, nothing outstanding) → reaped as normal.
    tails.set('a', settled(clk.now(), 1_000));
    expect(await reg.sweepIdle()).toEqual(['a']);
    expect(a.close).toHaveBeenCalledTimes(1);
  });

  it('the tail axis is a no-op without a slug / injected probe (unchanged default behavior)', async () => {
    const clk = clock();
    // No 4th ctor arg (probe defaults to () => null) → a stale-clock session with no
    // running stream reaps exactly as before, even though a slug was registered.
    const reg = new EngineResidencyRegistry(cfg({ idleTimeoutMs: 60_000 }), clk.now);
    const a = makeEngine();
    await reg.register('a', a, 'sdk', 'proj');
    clk.advance(70_000);
    expect(await reg.sweepIdle()).toEqual(['a']);
  });

  it('the tail axis does NOT protect a dead engine (crash hygiene preserved)', async () => {
    const clk = clock();
    const tails = new Map<string, SessionTailState>();
    const reg = new EngineResidencyRegistry(
      cfg({ idleTimeoutMs: 60_000 }),
      clk.now,
      () => false,
      (_slug, sid) => tails.get(sid) ?? null,
    );
    const a = makeEngine();
    await reg.register('a', a, 'sdk', 'proj');
    clk.advance(120_000);
    tails.set('a', generating(clk.now(), 5_000)); // mid-turn tail — but the engine died
    a._kill(); // out-of-band teardown → isLive() false
    // An unsettled tail would normally protect it, but a dead engine is never
    // "generating" — nothing is left to append the records that would settle it.
    expect(await reg.sweepIdle()).toEqual(['a']);
    expect(a.close).toHaveBeenCalledTimes(1);
  });

  it('register (LRU) protects a session whose tail has not settled, evicting a fresher idle one', async () => {
    const clk = clock();
    const tails = new Map<string, SessionTailState>();
    const reg = new EngineResidencyRegistry(
      cfg({ maxEngines: 2, idleTimeoutMs: 60_000 }),
      clk.now,
      () => false,
      (_slug, sid) => tails.get(sid) ?? null,
    );
    const a = makeEngine();
    const b = makeEngine();
    const c = makeEngine();

    await reg.register('a', a, 'sdk', 'proj'); clk.advance(10);
    await reg.register('b', b, 'sdk', 'proj'); clk.advance(10);
    // 'a' is the LRU by clock, but its turn has not settled (detached follow-up)
    // → protected; the fresher 'b' is evicted to make room for 'c' instead.
    tails.set('a', generating(clk.now()));
    const evicted = await reg.register('c', c, 'sdk', 'proj');
    expect(evicted).toEqual(['b']);
    expect(a.close).not.toHaveBeenCalled();
    expect(reg.peek('a')).toBe(a);
    expect(reg.get('c')).toBe(c);
  });

  it('under the cap, registration never reads a transcript (fs-free turn-start path)', async () => {
    // The tail read is dearer than the stat it replaced, and register() sits on EVERY
    // turn start. Nothing should be probed while there is nothing to evict.
    const clk = clock();
    const probe = vi.fn(() => null);
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 3 }), clk.now, () => false, probe);

    await reg.register('a', makeEngine(), 'sdk', 'proj'); clk.advance(10);
    await reg.register('b', makeEngine(), 'sdk', 'proj'); clk.advance(10);
    await reg.register('c', makeEngine(), 'sdk', 'proj');
    expect(probe).not.toHaveBeenCalled();

    // The registration that exceeds the cap is the first one that has to look.
    await reg.register('d', makeEngine(), 'sdk', 'proj');
    expect(probe).toHaveBeenCalled();
  });

  it('keeps a session busy while a tool result is outstanding, however long the silence (AC10/AC12)', async () => {
    // 2026-07-13 in its original shape AND the false negative the mtime axis could not
    // see: a detached follow-up holding a 20-minute build writes NOTHING while it waits,
    // so "recently written" said idle. The tail still shows the unanswered tool call.
    const clk = clock();
    const tails = new Map<string, SessionTailState>();
    const reg = new EngineResidencyRegistry(
      cfg({ idleTimeoutMs: 60_000 }),
      clk.now,
      () => false,
      (_slug, sid) => tails.get(sid) ?? null,
    );
    const a = makeEngine();
    await reg.register('a', a, 'sdk', 'proj');
    clk.advance(25 * 60_000);

    tails.set('a', generating(clk.now(), 20 * 60_000)); // silent for 20 min, still unsettled
    expect(await reg.sweepIdle()).toEqual([]);
    expect(await reg.liveCount()).toEqual({ total: 1, busy: 1 });
    expect((await reg.recycleIdle('credential-change')).skipped).toEqual(['a']);
    expect(a.close).not.toHaveBeenCalled();
  });

  it('a session that just reached end_turn is NOT busy, so the switch recycles it (AC11)', async () => {
    // The mtime axis called this busy for the whole idle window. The visible cost was a
    // confirmation dialog overstating the count; the real one was that recycleIdle then
    // SKIPPED those engines, leaving the previous account's token in process memory —
    // the drift BS-18 exists to prevent.
    const clk = clock();
    const tails = new Map<string, SessionTailState>();
    const reg = new EngineResidencyRegistry(
      cfg({ idleTimeoutMs: 600_000 }),
      clk.now,
      () => false,
      (_slug, sid) => tails.get(sid) ?? null,
    );
    const a = makeEngine();
    await reg.register('a', a, 'sdk', 'proj');
    clk.advance(5_000); // 5s after the turn ended — well inside the old window

    tails.set('a', settled(clk.now(), 5_000));
    // Both halves of the one predicate: what the dialog promises and what recycle leaves.
    expect(await reg.liveCount()).toEqual({ total: 1, busy: 0 });
    const { recycled, skipped } = await reg.recycleIdle('credential-change');
    expect(recycled).toEqual(['a']);
    expect(skipped).toEqual([]);
    expect(a.close).toHaveBeenCalledTimes(1);
  });

  it('an unsettled verdict expires at the silence cap — no engine becomes unreclaimable (AC13)', async () => {
    const clk = clock();
    const tails = new Map<string, SessionTailState>();
    const reg = new EngineResidencyRegistry(
      cfg({ idleTimeoutMs: 60_000 }),
      clk.now,
      () => false,
      (_slug, sid) => tails.get(sid) ?? null,
    );
    const a = makeEngine();
    await reg.register('a', a, 'sdk', 'proj');
    clk.advance(120_000);

    // Still unsettled and still silent — but now past the budget the background wait
    // itself would have given up on, so there is nobody left to protect this for.
    tails.set('a', generating(clk.now(), SILENCE_CAP - 1));
    expect(await reg.sweepIdle()).toEqual([]);
    tails.set('a', generating(clk.now(), SILENCE_CAP));
    expect(await reg.liveCount()).toEqual({ total: 1, busy: 0 });
    expect(await reg.sweepIdle()).toEqual(['a']);
  });

  it('the silence cap follows the setting, not a copied constant (AC8)', async () => {
    // A user who raised backgroundWatchdogMinutes to 4 h has a poller that waits 4 h. A
    // registry with the 30-minute literal baked in would reclaim their engine at 30
    // minutes — while the poller still believed it was alive — and would pass every
    // default-configuration test, because there the two numbers coincide.
    const clk = clock();
    const fourHours = 240 * 60_000;
    const tails = new Map<string, SessionTailState>();
    const reg = new EngineResidencyRegistry(
      cfg({ idleTimeoutMs: 60_000, silenceCapMs: fourHours }),
      clk.now,
      () => false,
      (_slug, sid) => tails.get(sid) ?? null,
    );
    const a = makeEngine();
    await reg.register('a', a, 'sdk', 'proj');
    clk.advance(fourHours);

    // Past the default budget, well inside the configured one → still protected.
    tails.set('a', generating(clk.now(), 90 * 60_000));
    expect(await reg.liveCount()).toEqual({ total: 1, busy: 1 });
    expect(await reg.sweepIdle()).toEqual([]);

    // At the configured budget it expires — the cap moved with the setting, both ways.
    tails.set('a', generating(clk.now(), fourHours));
    expect(await reg.sweepIdle()).toEqual(['a']);
  });

  it('protects an unsettled session even when the idle sweep is switched off (AC17)', async () => {
    // Intended change of meaning. The second axis used to be gated on the sweep's window,
    // so disabling the sweep also disabled the protection and an account switch recycled
    // engines mid-generation — the very thing recycleIdle promises not to do.
    const clk = clock();
    const tails = new Map<string, SessionTailState>();
    const reg = new EngineResidencyRegistry(
      cfg({ idleTimeoutMs: 0 }), // sweep disabled
      clk.now,
      () => false,
      (_slug, sid) => tails.get(sid) ?? null,
    );
    const a = makeEngine();
    await reg.register('a', a, 'sdk', 'proj');
    clk.advance(120_000);
    tails.set('a', generating(clk.now(), 30_000));

    expect(await reg.liveCount()).toEqual({ total: 1, busy: 1 });
    expect((await reg.recycleIdle('credential-change')).skipped).toEqual(['a']);
    expect(a.close).not.toHaveBeenCalled();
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

  // RU-01.1.1 v2 #14: the process exits within 2s of a shutdown signal; an engine whose
  // close had not started by then got the SDK's exit SIGTERM (on POSIX that stops its
  // background tasks). One slow close must not hold the others back.
  it('stop() starts every engine close at once, not one after another', async () => {
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 4 }));
    const a = makeEngine();
    const b = makeEngine();
    let finishA!: () => void;
    a.close.mockImplementationOnce(() => new Promise<void>((resolve) => { finishA = resolve; }));
    await reg.register('a', a, 'sdk');
    await reg.register('b', b, 'sdk');

    const stopped = reg.stop();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(a.close).toHaveBeenCalledTimes(1);
    expect(b.close).toHaveBeenCalledTimes(1); // while a's close is still running
    finishA();
    await stopped;
  });

  it('disabled cap (maxEngines=0) never evicts on registration', async () => {
    const reg = new EngineResidencyRegistry(cfg({ maxEngines: 0 }));
    for (let i = 0; i < 10; i++) await reg.register(`s${i}`, makeEngine(), 'sdk');
    expect(reg.size).toBe(10);
  });
});
