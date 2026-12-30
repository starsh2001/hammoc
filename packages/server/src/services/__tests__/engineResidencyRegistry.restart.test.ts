import { describe, it, expect, vi } from 'vitest';
import { EngineResidencyRegistry } from '../engineResidencyRegistry.js';
import type { ChatEngine } from '../chatEngine.js';
import type { ResidencyPolicyConfig } from '../../utils/residencyPolicy.js';

// ISSUE-192: restarting one conversation's engine — closed now when idle, else marked and
// collected by the idle sweep once it settles (viewed or not), never reused meanwhile.
function makeEngine() {
  let live = true;
  const close = vi.fn(async () => { live = false; });
  return {
    close,
    setResident: vi.fn(),
    isLive: () => live,
    sendMessageWithCallbacks: vi.fn(),
    setPermissionMode: vi.fn(),
    getPermissionMode: vi.fn(),
    rewindFiles: vi.fn(),
    rewindWarning: null,
  } as unknown as ChatEngine & { close: typeof close };
}

const cfg = (): ResidencyPolicyConfig => ({ idleTimeoutMs: 15 * 60_000, maxEngines: 8, silenceCapMs: 30 * 60_000 });

describe('EngineResidencyRegistry.requestRestart (ISSUE-192)', () => {
  it('closes an idle engine at once', async () => {
    const reg = new EngineResidencyRegistry(cfg);
    const engine = makeEngine();
    await reg.register('s1', engine, 'sdk');
    expect(await reg.requestRestart('s1')).toBe('closed');
    expect(engine.close).toHaveBeenCalled();
    expect(reg.peek('s1')).toBeUndefined();
  });

  it('answers none when no engine is resident', async () => {
    expect(await new EngineResidencyRegistry(cfg).requestRestart('nope')).toBe('none');
  });

  it('marks a busy engine and the sweep closes it once its turn ends, even while the conversation is on screen', async () => {
    let active = true;
    const reg = new EngineResidencyRegistry(cfg, () => 1_000, () => active, () => null, () => true);
    const engine = makeEngine();
    await reg.register('s1', engine, 'sdk');

    expect(await reg.requestRestart('s1')).toBe('scheduled');
    expect(engine.close).not.toHaveBeenCalled();
    expect(reg.isRestartRequested('s1')).toBe(true);

    // Still busy: the sweep leaves it running.
    expect(await reg.sweepIdle()).toEqual([]);
    expect(engine.close).not.toHaveBeenCalled();

    active = false;
    expect(await reg.sweepIdle()).toEqual(['s1']);
    expect(engine.close).toHaveBeenCalled();
  });

  it('a viewed idle engine without a restart mark is left alone by the sweep (unchanged behaviour)', async () => {
    const reg = new EngineResidencyRegistry(() => ({ ...cfg(), idleTimeoutMs: 1 }), () => 1_000, () => false, () => null, () => true);
    const engine = makeEngine();
    await reg.register('s1', engine, 'sdk');
    expect(await reg.sweepIdle()).toEqual([]);
    expect(reg.isRestartRequested('s1')).toBe(false);
  });
});
