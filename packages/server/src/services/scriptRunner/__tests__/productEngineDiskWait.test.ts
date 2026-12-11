/**
 * The disk-space wait (2026-10-11) — the product engine's half:
 *  · the next turn waits while a volume the run writes to is below the
 *    critical threshold, reporting the volumes, then `[]` once space is back;
 *  · no shortage → returns at once, reporting nothing;
 *  · giveUp ends the wait; a monitor that fails lets the turn go;
 *  · a turn whose answer cannot be read back names the shortage it ran into
 *    (incident 2026-10-10 — C: full mid-turn, a run stopped on "no completed
 *    answer" with nothing saying why).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiskSpaceWait } from '@hammoc/shared';

const disk = vi.hoisted(() => ({ short: [] as DiskSpaceWait[], fail: false, note: '' }));
vi.mock('../../diskSpaceMonitor.js', () => ({
  diskSpaceMonitor: {
    criticalVolumesFor: vi.fn(async () => {
      if (disk.fail) throw new Error('statfs exploded');
      return disk.short;
    }),
    describeShortageSince: vi.fn(async () => disk.note),
  },
}));
const dirs = vi.hoisted(() => ({ sessions: '' }));
vi.mock('../../../handlers/websocket.js', () => ({
  claimRunnerTurn: vi.fn(() => null),
  evictResidentEngine: vi.fn(async () => {}),
  hydrateSessionBuffer: vi.fn(async () => {}),
  createRunnerCanUseTool: vi.fn(() => undefined),
  finalizeStream: vi.fn(async () => undefined),
  isSessionFreeForRunner: vi.fn(() => true),
  holdRunnerTurn: vi.fn(() => () => undefined),
  rekeyStream: vi.fn(),
  reportDroppedSteers: vi.fn(),
  spawnSessionTurn: vi.fn(),
  broadcastStreamChange: vi.fn(),
}));
vi.mock('../../sessionService.js', () => ({ sessionService: { getSessionsDir: () => dirs.sessions } }));

import { spawnSessionTurn } from '../../../handlers/websocket.js';
import { diskSpaceMonitor } from '../../diskSpaceMonitor.js';
import { ProductScriptEngine } from '../productEngine.js';
import type { EngineSendArgs } from '../types.js';
import { TEST_PROJECT, sleep, useTempHammocHome } from './testUtils.js';

const home = useTempHammocHome();
const LONG = 30_000;
const C_FULL: DiskSpaceWait = { mount: 'C:\\', freeBytes: 0, criticalBytes: 512 * 1024 ** 2 };

function engine(): ProductScriptEngine {
  return new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home(), diskWaitPollMs: 10 });
}

beforeEach(() => {
  disk.short = [];
  disk.fail = false;
  disk.note = '';
});

describe('waitForDiskSpace — a run waits out a full disk', () => {
  it('waits while a volume is below the critical threshold, reporting it, then [] once space is back', { timeout: LONG }, async () => {
    disk.short = [C_FULL];
    const seen: DiskSpaceWait[][] = [];
    let finished = false;
    const waiting = engine()
      .waitForDiskSpace(() => false, (volumes) => seen.push(volumes))
      .then(() => {
        finished = true;
      });
    await sleep(60);
    expect(finished).toBe(false);
    expect(seen[0]).toEqual([C_FULL]);
    expect(diskSpaceMonitor.criticalVolumesFor).toHaveBeenCalledWith(home());

    disk.short = [];
    await waiting;
    expect(seen.at(-1)).toEqual([]);
  });

  it('no shortage → returns at once without reporting', async () => {
    const seen: DiskSpaceWait[][] = [];
    await engine().waitForDiskSpace(() => false, (volumes) => seen.push(volumes));
    expect(seen).toEqual([]);
  });

  it('giveUp ends the wait', { timeout: LONG }, async () => {
    disk.short = [C_FULL];
    const seen: DiskSpaceWait[][] = [];
    let stop = false;
    const waiting = engine().waitForDiskSpace(() => stop, (volumes) => seen.push(volumes));
    await sleep(40);
    stop = true;
    await waiting;
    expect(seen[0]).toEqual([C_FULL]);
    expect(seen.at(-1)).toEqual([]);
  });

  it('a monitor that fails lets the turn go', async () => {
    disk.fail = true;
    const seen: DiskSpaceWait[][] = [];
    await engine().waitForDiskSpace(() => false, (volumes) => seen.push(volumes));
    expect(seen).toEqual([]);
  });
});

describe('a turn whose answer cannot be read back names the disk shortage it ran into', () => {
  const send = (sessionId: string) => {
    vi.mocked(spawnSessionTurn).mockResolvedValue({
      ok: true,
      sessionId,
      turn: { ended: Promise.resolve({ unfinished: true }), stop: vi.fn() },
    } as never);
    dirs.sessions = home();
    return engine().send({ sessionId: null, prompt: 'go', promptUuid: 'u1', mode: 'normal' } as EngineSendArgs);
  };

  it('appends the shortage the monitor saw since the turn started', { timeout: LONG }, async () => {
    disk.note =
      ' — free disk space fell below the critical threshold during this turn (C: 23:16–23:27, lowest 0 B free), so its conversation record may be missing lines';
    const before = Date.now();
    await expect(send('SP-disk')).rejects.toMatchObject({
      code: 'SCRIPT_RUNNER_ENGINE_ERROR',
      message: expect.stringMatching(/without a turn-ending result.* — free disk space fell below the critical threshold/),
    });
    const [sinceMs, projectPath] = vi.mocked(diskSpaceMonitor.describeShortageSince).mock.calls.at(-1)!;
    expect(projectPath).toBe(home());
    expect(sinceMs).toBeGreaterThanOrEqual(before);
  });

  it('says nothing about the disk when there was no shortage', { timeout: LONG }, async () => {
    await expect(send('SP-clear')).rejects.toMatchObject({
      message: expect.not.stringContaining('free disk space'),
    });
  });
});
