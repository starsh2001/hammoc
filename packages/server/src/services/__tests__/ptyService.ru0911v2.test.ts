/**
 * PtyService — RU-09.1.1 v2 #27 (owner answer ⓐ, 2026-11-06): a project delete closes the
 * project's terminals and waits for their shells to exit; another project's stay open.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type FakePty = {
  write: ReturnType<typeof vi.fn>;
  resize: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
  onData: ReturnType<typeof vi.fn>;
  onExit: ReturnType<typeof vi.fn>;
  pid: number;
  emitExit: (exitCode: number) => void;
};

const ptys = vi.hoisted(() => [] as FakePty[]);

vi.mock('@homebridge/node-pty-prebuilt-multiarch', () => ({
  spawn: vi.fn(() => {
    let exitHandler: (e: { exitCode: number }) => void = () => {};
    const fake: FakePty = {
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      destroy: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      onData: vi.fn(),
      onExit: vi.fn((cb) => { exitHandler = cb; }),
      pid: 4321,
      emitExit: (exitCode) => exitHandler({ exitCode }),
    };
    ptys.push(fake);
    return fake;
  }),
}));
vi.mock('child_process', () => ({ execFileSync: vi.fn(() => '') }));
vi.mock('../../config/index.js', () => ({
  config: { terminal: { enabled: true, shellTimeout: 30000, maxSessions: 5 } },
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { ptyService } from '../ptyService.js';

describe('PtyService.closeProjectSessions (RU-09.1.1 v2 #27)', () => {
  beforeEach(() => {
    ptys.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    ptyService.destroyAll();
  });

  it('closes only that project\'s terminals and resolves once their shells exited', async () => {
    const a1 = ptyService.createSession('/p', 'proj').terminalId;
    const a2 = ptyService.createSession('/p', 'proj').terminalId;
    const b = ptyService.createSession('/q', 'other').terminalId;
    const otherExit = vi.fn();
    ptyService.onExit(a1, 'sock', otherExit);

    let resolved = false;
    const closing = ptyService.closeProjectSessions('proj').then((n) => { resolved = true; return n; });
    await Promise.resolve();
    expect(ptyService.getSessionsByProject('proj')).toEqual([]);
    expect(ptyService.getSession(b)).toBeDefined();
    expect(ptys[2].kill).not.toHaveBeenCalled();
    expect(ptys[2].destroy).not.toHaveBeenCalled();

    ptys[0].emitExit(0);
    await Promise.resolve();
    expect(resolved).toBe(false); // a2's shell is still running
    ptys[1].emitExit(0);
    expect(await closing).toBe(2);
    expect(otherExit).toHaveBeenCalledWith(0); // the screen still hears the exit
    expect(ptyService.getSession(a2)).toBeUndefined();
  });

  it('a shell that never reports its exit does not hold the delete past the forced kill', async () => {
    vi.useFakeTimers();
    ptyService.createSession('/p', 'proj');
    let resolved = false;
    void ptyService.closeProjectSessions('proj').then(() => { resolved = true; });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(resolved).toBe(true);
  });

  it('a project without terminals closes nothing', async () => {
    ptyService.createSession('/q', 'other');
    expect(await ptyService.closeProjectSessions('proj')).toBe(0);
    expect(ptyService.getSessionsByProject('other')).toHaveLength(1);
  });
});
