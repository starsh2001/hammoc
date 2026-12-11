/**
 * Story BS-35 (AC4/AC11): project-scoped residency for a relocation — count and shut
 * down a project's idle resident engines; an engine still generating is reported, not
 * closed; an engine with no recorded project is never touched (it may be another
 * project's); a session open on screen is still closed (the folder must be released).
 */
import { describe, expect, it, vi } from 'vitest';
import { EngineResidencyRegistry } from '../engineResidencyRegistry.js';
import type { ChatEngine } from '../chatEngine.js';

function engine() {
  let live = true;
  return {
    close: vi.fn(async () => { live = false; }),
    setResident: vi.fn(),
    isLive: () => live,
  } as unknown as ChatEngine & { close: ReturnType<typeof vi.fn> };
}

const cfg = () => ({ idleTimeoutMs: 0, maxEngines: 0, silenceCapMs: 30 * 60_000 });

describe('EngineResidencyRegistry — relocation (BS-35)', () => {
  it('lists and recycles only the project\'s engines, skipping busy ones and unknown-project ones', async () => {
    const busy = new Set(['busy']);
    const reg = new EngineResidencyRegistry(cfg, () => 1_000, (id) => busy.has(id), () => null, () => true);
    const engines = { a: engine(), busy: engine(), other: engine(), unknown: engine(), cased: engine() };
    await reg.register('a', engines.a, 'sdk', 'D--repo-proj');
    await reg.register('busy', engines.busy, 'sdk', 'D--repo-proj');
    await reg.register('cased', engines.cased, 'sdk', process.platform === 'win32' ? 'd--repo-proj' : 'D--repo-proj');
    await reg.register('other', engines.other, 'sdk', 'D--repo-other');
    await reg.register('unknown', engines.unknown, 'sdk');

    expect(reg.sessionsForProjects(['D--repo-proj']).sort()).toEqual(['a', 'busy', 'cased']);

    const { recycled, skipped } = await reg.recycleIdleForProjects(['D--repo-proj'], 'relocation');
    expect(recycled.sort()).toEqual(['a', 'cased']);
    expect(skipped).toEqual(['busy']);
    expect(engines.a.close).toHaveBeenCalled(); // viewed (isViewed → true) and still closed
    expect(engines.other.close).not.toHaveBeenCalled();
    expect(engines.unknown.close).not.toHaveBeenCalled();
    expect(engines.busy.close).not.toHaveBeenCalled();
    expect(reg.size).toBe(3);
  });
});

describe('EngineResidencyRegistry — project delete (RU-09.1.1 v2 #30, owner answer ⓐ)', () => {
  it('closes every engine of the project, generating ones included, and nothing of another project', async () => {
    const busy = new Set(['busy']);
    const tail = { settled: false, lastWriteMs: 1_000 };
    // `busy` streams (isActive) and `detached` writes an unsettled tail: both are generating.
    const reg = new EngineResidencyRegistry(cfg, () => 1_000, (id) => busy.has(id),
      (_slug, id) => (id === 'detached' ? tail : null), () => false);
    const engines = { a: engine(), busy: engine(), detached: engine(), other: engine(), unknown: engine() };
    await reg.register('a', engines.a, 'sdk', 'D--repo-proj');
    await reg.register('busy', engines.busy, 'sdk', 'D--repo-proj');
    await reg.register('detached', engines.detached, 'sdk', 'D--repo-proj');
    await reg.register('other', engines.other, 'sdk', 'D--repo-other');
    await reg.register('unknown', engines.unknown, 'sdk');

    expect((await reg.closeForProjects(['D--repo-proj'], 'project-delete')).sort()).toEqual(['a', 'busy', 'detached']);
    expect(engines.busy.close).toHaveBeenCalled();
    expect(engines.detached.close).toHaveBeenCalled();
    expect(engines.other.close).not.toHaveBeenCalled();
    expect(engines.unknown.close).not.toHaveBeenCalled();
    expect(reg.size).toBe(2);
  });
});

describe('EngineResidencyRegistry — close follower (RU-09.1.1 v2 #54)', () => {
  // An engine writes its last lines as it closes, to the transcript path it started with. Every
  // way an engine closes runs the follower after the close, with the project it was registered for.
  it("runs after each close — explicit, idle, replacement, crash cleanup, shutdown — with the engine's project", async () => {
    const followed: string[] = [];
    let clock = 1_000;
    const reg = new EngineResidencyRegistry(() => ({ idleTimeoutMs: 60_000, maxEngines: 10, silenceCapMs: 30 * 60_000 }), () => clock);
    const engines = { explicit: engine(), idle: engine(), replaced: engine(), crashed: engine(), shutdown: engine(), unknown: engine() };
    reg.setCloseFollower(async (slug, sessionId) => {
      expect(engines[sessionId as keyof typeof engines].close).toHaveBeenCalled(); // after the close
      followed.push(`${sessionId}@${slug}`);
    });
    await reg.register('explicit', engines.explicit, 'sdk', 'old-slug');
    await reg.remove('explicit');
    await reg.register('idle', engines.idle, 'sdk', 'old-slug');
    clock += 120_000;
    await reg.sweepIdle();
    await reg.register('replaced', engines.replaced, 'sdk', 'old-slug');
    await reg.register('replaced', engine(), 'sdk', 'new-slug');
    await reg.register('crashed', engines.crashed, 'sdk', 'old-slug');
    await engines.crashed.close();
    expect(reg.get('crashed')).toBeUndefined();
    await reg.register('shutdown', engines.shutdown, 'sdk', 'old-slug');
    await reg.register('unknown', engines.unknown, 'sdk');
    await reg.stop();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(followed.sort()).toEqual(['crashed@old-slug', 'explicit@old-slug', 'idle@old-slug', 'replaced@new-slug', 'replaced@old-slug', 'shutdown@old-slug']);
    expect(engines.unknown.close).toHaveBeenCalled(); // closed, but no project to follow
  });

  it('a failing follower does not fail the close', async () => {
    const reg = new EngineResidencyRegistry(cfg);
    reg.setCloseFollower(async () => { throw new Error('EACCES'); });
    const e = engine();
    await reg.register('s', e, 'sdk', 'old-slug');
    await expect(reg.remove('s')).resolves.toBeUndefined();
    expect(e.close).toHaveBeenCalled();
    expect(reg.size).toBe(0);
  });
});
