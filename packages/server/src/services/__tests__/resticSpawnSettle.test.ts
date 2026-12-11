/**
 * RU-13.4 v2 #10: the real process seam settles when restic has EXITED, not when the abort
 * signal was sent.
 *
 * `spawn(…, { signal })` emits 'error' (AbortError) the moment it sends the kill signal; on
 * POSIX restic is still finishing its writes then. A seam that settled on that 'error'
 * released the in-place restore's write guard while restic was still writing. The ordering
 * cannot be staged with a real child on every OS (Windows terminates at once), so the child is
 * a stand-in here and the test drives its events in the order Node emits them.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

interface FakeStream extends EventEmitter {
  destroy: ReturnType<typeof vi.fn>;
}

interface FakeChild extends EventEmitter {
  pid?: number;
  stdout: FakeStream;
  stderr: FakeStream;
  kill: ReturnType<typeof vi.fn>;
}

const children = vi.hoisted(() => [] as unknown[]);

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn(() => {
      const child = new EventEmitter() as FakeChild;
      child.stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() });
      child.stderr = Object.assign(new EventEmitter(), { destroy: vi.fn() });
      child.kill = vi.fn(() => true);
      children.push(child);
      return child;
    }),
  };
});

const { defaultResticSpawn } = await import('../resticService.js');

const lastChild = (): FakeChild => children[children.length - 1] as FakeChild;

/** Has the promise settled yet? Checked after the microtask queue drains. */
async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return settled;
}

describe('defaultResticSpawn settlement (RU-13.4 v2 #10)', () => {
  beforeEach(() => {
    children.length = 0;
  });

  it('an abort on a started child waits for close — the process has not exited yet', async () => {
    const controller = new AbortController();
    const pending = defaultResticSpawn('/bin/restic', ['restore'], {}, controller.signal);
    const child = lastChild();
    child.pid = 4242;

    controller.abort();
    const abortError = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    child.emit('error', abortError); // what Node emits right after sending the kill signal

    expect(await isSettled(pending)).toBe(false);

    child.emit('close', null);
    const result = await pending;
    expect(result.code).toBeNull();
    // The abort stays visible to failure classification, as it was before.
    expect(result.stderr).toContain('The operation was aborted');
  });

  it('a child that never started settles on its error — no close will come', async () => {
    const pending = defaultResticSpawn('/no/such/restic', ['snapshots'], {});
    const child = lastChild(); // pid stays undefined: the spawn itself failed
    child.emit('error', Object.assign(new Error('spawn /no/such/restic ENOENT'), { code: 'ENOENT' }));

    const result = await pending;
    expect(result.code).toBeNull();
    expect(result.stderr).toContain('ENOENT');
  });
});

/**
 * RU-13.4 v2 verify 신규-1: since #10 the seam waits for the child's real end, so the abort has
 * to be able to bring that end about. SIGTERM alone is not enough for a restic whose signal
 * handler is stuck on a hung NFS mount, and a grandchild (rclone, ssh) holding the inherited
 * pipes keeps 'close' from ever arriving after restic itself has exited. Either way the round
 * and the run lock were held until a server restart.
 */
describe('defaultResticSpawn end of an aborted or exited child (RU-13.4 v2 verify 신규-1)', () => {
  const abortError = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });

  /** Has the promise settled yet, with fake timers frozen? */
  async function settledNow(promise: Promise<unknown>): Promise<boolean> {
    let settled = false;
    void promise.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    return settled;
  }

  beforeEach(() => {
    children.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('escalates to SIGKILL when the child outlives the abort, and settles on its close', async () => {
    const controller = new AbortController();
    const pending = defaultResticSpawn('/bin/restic', ['backup'], {}, controller.signal);
    const child = lastChild();
    child.pid = 4242;

    controller.abort();
    child.emit('error', abortError()); // SIGTERM sent — restic ignores it

    await vi.advanceTimersByTimeAsync(9_000);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(await settledNow(pending)).toBe(false); // still waits for the real end

    child.emit('exit', null, 'SIGKILL');
    child.emit('close', null);
    const result = await pending;
    expect(result.code).toBeNull();
    expect(result.stderr).toContain('The operation was aborted');
  });

  it('settles even when the child never exits after SIGKILL — the round is not held forever', async () => {
    const controller = new AbortController();
    const pending = defaultResticSpawn('/bin/restic', ['restore'], {}, controller.signal);
    const child = lastChild();
    child.pid = 4242;

    controller.abort();
    child.emit('error', abortError());

    await vi.advanceTimersByTimeAsync(10_000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(await settledNow(pending)).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000); // blocked in an uninterruptible syscall
    const result = await pending;
    expect(result.code).toBeNull();
    expect(result.stderr).toContain('The operation was aborted');
  });

  it('a child that exits within the grace is not SIGKILLed', async () => {
    const controller = new AbortController();
    const pending = defaultResticSpawn('/bin/restic', ['backup'], {}, controller.signal);
    const child = lastChild();
    child.pid = 4242;

    controller.abort();
    child.emit('error', abortError());
    child.emit('exit', null, 'SIGTERM');
    child.emit('close', null);
    await pending;

    await vi.advanceTimersByTimeAsync(60_000);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('a child that has exited settles even while a grandchild still holds its pipes', async () => {
    const pending = defaultResticSpawn('/bin/restic', ['snapshots', '--json'], {});
    const child = lastChild();
    child.pid = 4242;

    child.stdout.emit('data', '[{"id":');
    child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(1_500);
    child.stdout.emit('data', '"a"}]'); // still draining — the wait restarts
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await settledNow(pending)).toBe(false);

    await vi.advanceTimersByTimeAsync(500); // no 'close': rclone keeps stderr open
    const result = await pending;
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('[{"id":"a"}]');
    expect(child.stdout.destroy).toHaveBeenCalled();
    expect(child.stderr.destroy).toHaveBeenCalled();
  });
});
