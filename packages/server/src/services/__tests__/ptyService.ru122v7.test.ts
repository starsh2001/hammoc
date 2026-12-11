/**
 * PtyService — RU-12.2 v2 verify7.
 * #24: output has flow control — a subscriber that acks and lags too far behind
 *      pauses the PTY until it catches up (an old client that never acks does not).
 * #25: closing a terminal confirms the shell's exit — the terminal is hung up
 *      (destroy, not a lone SIGHUP) and a shell still alive after the grace period
 *      is killed outright; the exit still reaches the other subscribers.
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
  emitData: (data: string) => void;
  emitExit: (exitCode: number) => void;
};

const ptys = vi.hoisted(() => [] as FakePty[]);

vi.mock('@homebridge/node-pty-prebuilt-multiarch', () => ({
  spawn: vi.fn(() => {
    let dataHandler: (d: string) => void = () => {};
    let exitHandler: (e: { exitCode: number }) => void = () => {};
    const fake: FakePty = {
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      destroy: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      onData: vi.fn((cb) => { dataHandler = cb; }),
      onExit: vi.fn((cb) => { exitHandler = cb; }),
      pid: 4321,
      emitData: (d) => dataHandler(d),
      emitExit: (exitCode) => exitHandler({ exitCode }),
    };
    ptys.push(fake);
    return fake;
  }),
}));
vi.mock('child_process', () => ({ execFileSync: vi.fn(() => '') }));
vi.mock('../../config/index.js', () => ({
  config: { terminal: { enabled: true, shellTimeout: 30000, maxSessions: 2 } },
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { ptyService } from '../ptyService.js';

const KB = 1024;
const chunk = (n: number) => 'y'.repeat(n);
const FLOW_HIGH = 128 * KB;

describe('PtyService output flow control (RU-12.2 v2 #24)', () => {
  beforeEach(() => {
    ptys.length = 0;
  });
  afterEach(() => {
    ptyService.destroyAll();
  });

  it('pauses once an acking subscriber lags past the high mark and resumes when it catches up', () => {
    const { terminalId } = ptyService.createSession('/p', 'proj');
    const fake = ptys[0];
    ptyService.onData(terminalId, 'sock', vi.fn());
    fake.emitData('x');
    ptyService.acknowledge(terminalId, 'sock', 1); // a flow-controlling client

    for (let i = 0; i < 4; i++) fake.emitData(chunk(32 * KB)); // 128 KB undrawn — at the mark
    expect(fake.pause).not.toHaveBeenCalled();
    fake.emitData(chunk(KB)); // past it
    expect(fake.pause).toHaveBeenCalledTimes(1);
    fake.emitData(chunk(KB)); // already paused (data still in the pipe)
    expect(fake.pause).toHaveBeenCalledTimes(1);

    ptyService.acknowledge(terminalId, 'sock', 100 * KB); // 30 KB left — still above the low mark
    expect(fake.resume).not.toHaveBeenCalled();
    ptyService.acknowledge(terminalId, 'sock', 30 * KB);
    expect(fake.resume).toHaveBeenCalledTimes(1);
  });

  it('pauses for one slow subscriber even when another keeps up', () => {
    const { terminalId } = ptyService.createSession('/p', 'proj');
    const fake = ptys[0];
    ptyService.onData(terminalId, 'fast', vi.fn());
    ptyService.onData(terminalId, 'slow', vi.fn());
    fake.emitData('x');
    ptyService.acknowledge(terminalId, 'fast', 1);
    ptyService.acknowledge(terminalId, 'slow', 1);

    for (let i = 0; i < 5; i++) {
      fake.emitData(chunk(32 * KB));
      ptyService.acknowledge(terminalId, 'fast', 32 * KB);
    }
    expect(fake.pause).toHaveBeenCalledTimes(1);
  });

  it('never pauses for a subscriber that does not ack (an old client)', () => {
    const { terminalId } = ptyService.createSession('/p', 'proj');
    const fake = ptys[0];
    ptyService.onData(terminalId, 'old', vi.fn());

    for (let i = 0; i < 64; i++) fake.emitData(chunk(32 * KB));
    expect(fake.pause).not.toHaveBeenCalled();
  });

  it('releases a paused PTY when the lagging subscriber goes away', () => {
    const { terminalId } = ptyService.createSession('/p', 'proj');
    const fake = ptys[0];
    ptyService.onData(terminalId, 'sock', vi.fn());
    fake.emitData('x');
    ptyService.acknowledge(terminalId, 'sock', 1);
    fake.emitData(chunk(200 * KB));
    expect(fake.pause).toHaveBeenCalledTimes(1);

    ptyService.detachSubscriber(terminalId, 'sock');
    expect(fake.resume).toHaveBeenCalledTimes(1);
  });

  it('counts the redraw snapshot like any output', async () => {
    const { terminalId } = ptyService.createSession('/p', 'proj');
    const fake = ptys[0];
    ptyService.onData(terminalId, 'sock', vi.fn());
    fake.emitData('x');
    ptyService.acknowledge(terminalId, 'sock', 1);
    fake.emitData(chunk(120 * KB)); // undrawn, but under the high mark on its own
    expect(fake.pause).not.toHaveBeenCalled();

    const snapshot = await new Promise<string>((resolve) => ptyService.replayScreen(terminalId, 'sock', resolve));
    expect(120 * KB + snapshot.length).toBeGreaterThan(FLOW_HIGH);
    fake.emitData('z'); // the next output sees the snapshot counted
    expect(fake.pause).toHaveBeenCalledTimes(1);
    ptyService.acknowledge(terminalId, 'sock', 120 * KB + snapshot.length + 1);
    expect(fake.resume).toHaveBeenCalledTimes(1);
  });

  it('ignores acks for unknown terminals, unknown subscribers and bad amounts', () => {
    const { terminalId } = ptyService.createSession('/p', 'proj');
    expect(() => ptyService.acknowledge('nope', 'sock', 10)).not.toThrow();
    expect(() => ptyService.acknowledge(terminalId, 'nobody', 10)).not.toThrow();
    ptyService.onData(terminalId, 'sock', vi.fn());
    ptyService.acknowledge(terminalId, 'sock', Number.NaN);
    ptyService.acknowledge(terminalId, 'sock', -5);
    for (let i = 0; i < 64; i++) ptys[0].emitData(chunk(32 * KB));
    expect(ptys[0].pause).not.toHaveBeenCalled(); // the bad acks did not opt it in
  });
});


describe('PtyService close confirms the exit (RU-12.2 v2 #25)', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    ptys.length = 0;
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'linux' });
  });
  afterEach(() => {
    ptyService.destroyAll();
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('hangs up the terminal instead of sending a lone SIGHUP', () => {
    const { terminalId } = ptyService.createSession('/p', 'proj');
    ptyService.closeSession(terminalId);
    expect(ptys[0].destroy).toHaveBeenCalledTimes(1);
    expect(ptys[0].kill).not.toHaveBeenCalled();
    expect(ptyService.getSessionsByProject('proj')).toHaveLength(0);
    expect(ptyService.getSession(terminalId)).toBeUndefined();
  });

  it('kills a shell that is still alive after the grace period', () => {
    const { terminalId } = ptyService.createSession('/p', 'proj');
    ptyService.closeSession(terminalId);

    vi.advanceTimersByTime(1999);
    expect(ptys[0].kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ptys[0].kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('does not escalate when the shell exits on the hangup, and the exit reaches other subscribers', () => {
    const { terminalId } = ptyService.createSession('/p', 'proj');
    const otherWindowExit = vi.fn();
    ptyService.onExit(terminalId, 'other-window', otherWindowExit);

    ptyService.closeSession(terminalId);
    ptys[0].emitExit(129);
    vi.advanceTimersByTime(10_000);

    expect(otherWindowExit).toHaveBeenCalledWith(129);
    expect(ptys[0].kill).not.toHaveBeenCalled();
  });

  it('counts a closing shell toward the session limit until it exits', () => {
    const a = ptyService.createSession('/p', 'proj');
    ptyService.createSession('/p', 'proj');
    ptyService.closeSession(a.terminalId);
    expect(() => ptyService.createSession('/p', 'proj')).toThrow(); // limit 2, one still closing

    ptys[0].emitExit(0);
    expect(() => ptyService.createSession('/p', 'proj')).not.toThrow();
  });

  it('closes through the same path after the disconnect grace period', () => {
    const { terminalId } = ptyService.createSession('/p', 'proj');
    ptyService.scheduleCleanup(terminalId, 1000);
    vi.advanceTimersByTime(1000);
    expect(ptys[0].destroy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    expect(ptys[0].kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('kills still-closing shells outright on shutdown', () => {
    const { terminalId } = ptyService.createSession('/p', 'proj');
    ptyService.closeSession(terminalId);
    ptyService.destroyAll();
    expect(ptys[0].kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('on Windows keeps kill() (ConPTY ends the tree) and repeats it if the shell is still alive', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { terminalId } = ptyService.createSession('C:\\p', 'proj');
    ptyService.closeSession(terminalId);
    expect(ptys[0].destroy).not.toHaveBeenCalled();
    expect(ptys[0].kill).toHaveBeenCalledTimes(1);
    expect(ptys[0].kill).toHaveBeenCalledWith();
    vi.advanceTimersByTime(2000);
    expect(ptys[0].kill).toHaveBeenCalledTimes(2);
  });
});
