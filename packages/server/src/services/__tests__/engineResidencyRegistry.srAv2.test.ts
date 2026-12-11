/**
 * SR-A v2 verdict findings (Story 65.5) on the residency registry, numbered as in
 * docs/code-review/SR-A.verdict.v2.md:
 *  #3  the runner's resume leg closes a resident engine only once its detached follow-up settled;
 *  #4  an engine left running by a credential change is never reused and is collected once idle;
 *  #10 the credential recycle re-judges a candidate after its busy probe's await.
 */
import { describe, it, expect, vi } from 'vitest';
import { EngineResidencyRegistry } from '../engineResidencyRegistry.js';
import type { ChatEngine } from '../chatEngine.js';
import type { ResidencyPolicyConfig } from '../../utils/residencyPolicy.js';
import type { SessionTailState } from '../../utils/sessionTailState.js';
import { shouldReuseResidentEngine } from '../../utils/residencyActivation.js';

function makeEngine() {
  let live = true;
  const close = vi.fn(async () => { live = false; });
  return {
    close,
    setResident: vi.fn(),
    isLive: () => live,
  } as unknown as ChatEngine & { close: typeof close };
}

const cfg = (c: Partial<ResidencyPolicyConfig> = {}): (() => ResidencyPolicyConfig) =>
  () => ({ idleTimeoutMs: 0, maxEngines: 0, silenceCapMs: 30 * 60_000, ...c });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('SR-A v2 #3 — removeWhenSettled', () => {
  it('waits while the engine is producing a detached follow-up, then closes it', async () => {
    let settled = false;
    const tail = (): SessionTailState => ({ settled, lastWriteMs: Date.now() });
    const reg = new EngineResidencyRegistry(cfg(), undefined, () => false, tail);
    const engine = makeEngine();
    await reg.register('s', engine, 'sdk', 'slug');

    let done = false;
    const removal = reg.removeWhenSettled('s', undefined, 10).then((r) => { done = true; return r; });
    await sleep(80);
    expect(done).toBe(false);
    expect(engine.close).not.toHaveBeenCalled();

    settled = true;
    expect(await removal).toBe(true);
    expect(engine.close).toHaveBeenCalled();
    expect(reg.peek('s')).toBeUndefined();
  });

  // SR-A v2 #2 addendum: a card the follow-up raised writes nothing while it waits for a person.
  it('keeps waiting past the silence cap while a person\'s card from the follow-up is open', async () => {
    const tail = (): SessionTailState => ({ settled: false, lastWriteMs: Date.now() - 60 * 60_000 }); // silent past the cap
    const reg = new EngineResidencyRegistry(cfg(), undefined, () => false, tail);
    const engine = makeEngine();
    await reg.register('s', engine, 'sdk', 'slug');

    let cardOpen = true;
    const removal = reg.removeWhenSettled('s', undefined, 10, () => cardOpen);
    await sleep(80);
    expect(engine.close).not.toHaveBeenCalled();

    cardOpen = false;
    expect(await removal).toBe(true);
    expect(engine.close).toHaveBeenCalled();
  });

  it('removes nothing when the wait is aborted', async () => {
    const tail = (): SessionTailState => ({ settled: false, lastWriteMs: Date.now() });
    const reg = new EngineResidencyRegistry(cfg(), undefined, () => false, tail);
    const engine = makeEngine();
    await reg.register('s', engine, 'sdk', 'slug');
    const ac = new AbortController();
    const removal = reg.removeWhenSettled('s', ac.signal, 10);
    await sleep(30);
    ac.abort();
    expect(await removal).toBe(false);
    expect(engine.close).not.toHaveBeenCalled();
  });
});

describe('SR-A v2 #4 — credential epoch', () => {
  it('marks every engine resident at the change as stale, and only those', async () => {
    const reg = new EngineResidencyRegistry(cfg());
    await reg.register('before', makeEngine(), 'sdk');
    reg.markCredentialChanged();
    await reg.register('after', makeEngine(), 'sdk');
    expect(reg.isCredentialStale('before')).toBe(true);
    expect(reg.isCredentialStale('after')).toBe(false);
    expect(reg.isCredentialStale('absent')).toBe(false);
  });

  it('a stale engine is not reused for the next turn', () => {
    const base = { hasLiveResident: true, engineMode: 'sdk', isFork: false, isBranchOrRewind: false, creationParamsChanged: false };
    expect(shouldReuseResidentEngine(base)).toBe(true);
    expect(shouldReuseResidentEngine({ ...base, credentialChanged: true })).toBe(false);
  });

  it('the idle sweep collects a stale engine once it settles, even while its conversation is viewed', async () => {
    let busy = true;
    const reg = new EngineResidencyRegistry(
      cfg({ idleTimeoutMs: 60 * 60_000 }),
      undefined,
      (id) => id === 'x' && busy,
      undefined,
      () => true, // viewed — the plain idle rule would never collect it
    );
    const stale = makeEngine();
    await reg.register('x', stale, 'sdk');
    reg.markCredentialChanged();
    const { skipped } = await reg.recycleIdle('credential-change');
    expect(skipped).toEqual(['x']);

    expect(await reg.sweepIdle()).toEqual([]); // still mid-turn
    busy = false;
    expect(await reg.sweepIdle()).toEqual(['x']);
    expect(stale.close).toHaveBeenCalled();
  });

  it('a viewed engine from the current epoch is still spared by the sweep', async () => {
    const reg = new EngineResidencyRegistry(cfg({ idleTimeoutMs: 1 }), () => Date.now() + 10_000, () => false, undefined, () => true);
    const engine = makeEngine();
    await reg.register('v', engine, 'sdk');
    expect(await reg.sweepIdle()).toEqual([]);
    expect(engine.close).not.toHaveBeenCalled();
  });
});

describe('SR-A v2 #10 — recycleIdle re-judges after the busy probe', () => {
  it('leaves an engine a turn took while its tail was being read', async () => {
    let releaseTail!: () => void;
    const tailGate = new Promise<void>((r) => { releaseTail = r; });
    let active = false;
    const reg = new EngineResidencyRegistry(
      cfg(),
      undefined,
      () => active,
      async () => { await tailGate; return { settled: true, lastWriteMs: Date.now() }; },
    );
    const engine = makeEngine();
    await reg.register('s', engine, 'sdk', 'slug');

    const recycle = reg.recycleIdle('credential-change');
    // A send starts on the engine while the tail read is in flight.
    expect(reg.get('s')).toBe(engine);
    active = true;
    releaseTail();

    const { recycled, skipped } = await recycle;
    expect(recycled).toEqual([]);
    expect(skipped).toEqual(['s']);
    expect(engine.close).not.toHaveBeenCalled();
  });
});
