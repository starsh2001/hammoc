/**
 * RU-13.1 v2 #45 — one live server per data folder. The process table and pid probe are
 * faked; one test reads the real table against a real child process.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireDataFolderLock,
  describeDataFolderLockRefusal,
  STALE_MS,
  type DataFolderLockDeps,
  type DataFolderOwner,
} from '../dataFolderLock.js';
import type { ServerRunRecord } from '../orphanEngineCleanup.js';
import { creationTimeMs, listProcessTable, type CommandRunner, type ProcessTableRow } from '../../utils/engineProcessReaper.js';
import { fakePsOutput, psLstart, type FakePsProc } from '../../utils/__tests__/fakePsTable.js';

const HOST = 'host-a';
const T0 = Date.UTC(2026, 10, 24, 6, 0, 0);

let dir = '';
let lockPath = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hs-datalock-test-'));
  lockPath = join(dir, '.hammoc', 'server.lock');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const me: ServerRunRecord = { pid: 5000, startedAt: T0 + 60_000, host: HOST };

/** A process table holding these pids, each started at the given epoch ms. */
function table(procs: Array<{ pid: number; started: number }>): () => Promise<ProcessTableRow[]> {
  return async () =>
    procs.map((p) => ({ identity: { pid: p.pid, name: 'node', creationDate: String(p.started) }, parentPid: 1, args: 'node' }));
}

function deps(over: Partial<DataFolderLockDeps> = {}): DataFolderLockDeps {
  return {
    lockPath,
    self: me,
    pidExists: () => false,
    listProcessTable: table([]),
    creationTimeMs: (d) => Number(d),
    sleep: async () => {},
    patienceMs: 0,
    ...over,
  };
}

function plantLock(owner: Partial<DataFolderOwner>, ageMs = 0): string {
  const full: DataFolderOwner = {
    token: 'other-token',
    pid: 4000,
    startedAt: T0,
    host: HOST,
    port: 3000,
    bindHost: '127.0.0.1',
    since: T0,
    ...owner,
  };
  const raw = JSON.stringify(full);
  mkdirSync(join(dir, '.hammoc'), { recursive: true });
  writeFileSync(lockPath, raw, 'utf8');
  if (ageMs > 0) {
    const t = new Date(Date.now() - ageMs);
    utimesSync(lockPath, t, t);
  }
  return raw;
}

const where = { port: 3001, bindHost: '127.0.0.1' };
const owned = () => JSON.parse(readFileSync(lockPath, 'utf8')) as DataFolderOwner;

describe('RU-13.1 v2 #45 — data-folder lock', () => {
  it('takes a free data folder and releases it on exit', async () => {
    const result = await acquireDataFolderLock(where, deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(owned()).toMatchObject({ pid: me.pid, host: HOST, port: 3001, bindHost: '127.0.0.1' });
    result.lock.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('refuses while a live server of the same host holds it — the second server does not start', async () => {
    const held = plantLock({ pid: 4000, startedAt: T0 });
    const result = await acquireDataFolderLock(
      where,
      deps({ pidExists: (pid) => pid === 4000, listProcessTable: table([{ pid: 4000, started: T0 + 400 }]) }),
    );
    expect(result).toMatchObject({ ok: false, via: 'process', owner: { pid: 4000, port: 3000 } });
    expect(readFileSync(lockPath, 'utf8')).toBe(held); // the owner's lock is untouched
    if (result.ok) return;
    const text = describeDataFolderLockRefusal(result).join('\n');
    expect(text).toContain('Another Hammoc server is already using this data folder');
    expect(text).toContain(join(dir, '.hammoc'));
    expect(text).toContain('pid 4000');
    expect(text).toContain('port 3000');
  });

  it('takes over at once when the owner pid is gone (a crashed or killed server)', async () => {
    plantLock({ pid: 4000 });
    const result = await acquireDataFolderLock(where, deps({ pidExists: () => false }));
    expect(result.ok).toBe(true);
    expect(owned().pid).toBe(me.pid);
    expect(readdirSync(join(dir, '.hammoc')).filter((n) => n.includes('takeover'))).toEqual([]);
  });

  it('takes over when the owner pid now belongs to a process started at another time (recycled pid)', async () => {
    plantLock({ pid: 4000, startedAt: T0 });
    const result = await acquireDataFolderLock(
      where,
      deps({ pidExists: () => true, listProcessTable: table([{ pid: 4000, started: T0 + 3_600_000 }]) }),
    );
    expect(result.ok).toBe(true);
  });

  it("takes over when the recorded pid is this server's own (a restarted container's pid 1)", async () => {
    plantLock({ pid: me.pid, startedAt: T0 });
    const result = await acquireDataFolderLock(
      where,
      deps({ pidExists: () => true, listProcessTable: table([{ pid: me.pid, started: me.startedAt }]) }),
    );
    expect(result.ok).toBe(true);
  });

  it('refuses at once when another host holds it with a fresh heartbeat, and says when to retry', async () => {
    plantLock({ host: 'other-container' });
    let slept = 0;
    const result = await acquireDataFolderLock(
      where,
      deps({ patienceMs: 10_000, sleep: async () => { slept++; } }),
    );
    expect(result).toMatchObject({ ok: false, via: 'heartbeat' });
    expect(slept).toBe(0); // another host: no same-host restart hand-off to wait for
    if (result.ok) return;
    expect(describeDataFolderLockRefusal(result).join('\n')).toMatch(/try again in \d+s/);
  });

  it('takes over from another host once its heartbeat is past the stale window', async () => {
    plantLock({ host: 'other-container' }, STALE_MS + 5_000);
    const result = await acquireDataFolderLock(where, deps());
    expect(result.ok).toBe(true);
  });

  it('falls back to the heartbeat when the process table cannot be read', async () => {
    plantLock({ pid: 4000 });
    const unreadable = deps({ pidExists: () => true, listProcessTable: async () => null });
    expect(await acquireDataFolderLock(where, unreadable)).toMatchObject({ ok: false, via: 'heartbeat' });

    const t = new Date(Date.now() - STALE_MS - 5_000);
    utimesSync(lockPath, t, t);
    expect((await acquireDataFolderLock(where, unreadable)).ok).toBe(true);
  });

  // RU-13.1 v2 #46: a server killed under a parent that never reaps it (a container whose
  // pid 1 is `sleep infinity`) stays a zombie — same pid, same start time, and the signal-0
  // probe still answers for it. It runs no code: the lock is taken over, not refused.
  it('takes over the lock of a killed server left as a zombie (real POSIX table read)', async () => {
    const ownerStart = T0;
    plantLock({ pid: 303, startedAt: ownerStart });
    const procs: FakePsProc[] = [
      { pid: 1, ppid: 0, stat: 'Ss', lstart: psLstart(T0 - 60_000), args: 'sleep infinity' },
      { pid: 303, ppid: 1, stat: 'Z', lstart: psLstart(ownerStart), args: '[node] <defunct>' },
    ];
    const run: CommandRunner = async (cmd) => fakePsOutput(cmd, procs) ?? '';
    const result = await acquireDataFolderLock(
      where,
      deps({
        pidExists: () => true,
        listProcessTable: () => listProcessTable(run, 'posix'),
        creationTimeMs,
        patienceMs: 10_000,
        sleep: async () => { throw new Error('a dead owner is not waited for'); },
      }),
    );
    expect(result.ok).toBe(true);
    expect(owned().pid).toBe(me.pid);
  });

  it('waits for a same-host owner that is exiting (in-app restart) instead of refusing', async () => {
    plantLock({ pid: 4000, startedAt: T0 });
    let alive = true;
    const result = await acquireDataFolderLock(
      where,
      deps({
        patienceMs: 10_000,
        pidExists: () => alive,
        listProcessTable: table([{ pid: 4000, started: T0 }]),
        // The old server exits (its exit handler removes its lock) while this one waits.
        sleep: async () => {
          alive = false;
          rmSync(lockPath, { force: true });
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(owned().pid).toBe(me.pid);
  });

  it('two boots racing for one dead lock: exactly one wins', async () => {
    plantLock({ pid: 4000 });
    const a: ServerRunRecord = { pid: 6001, startedAt: T0 + 1, host: HOST };
    const b: ServerRunRecord = { pid: 6002, startedAt: T0 + 2, host: HOST };
    const live = new Set([6001, 6002]);
    const shared = {
      pidExists: (pid: number) => live.has(pid),
      listProcessTable: table([{ pid: 6001, started: a.startedAt }, { pid: 6002, started: b.startedAt }]),
    };
    const [ra, rb] = await Promise.all([
      acquireDataFolderLock(where, deps({ ...shared, self: a })),
      acquireDataFolderLock(where, deps({ ...shared, self: b })),
    ]);
    expect([ra.ok, rb.ok].filter(Boolean)).toHaveLength(1);
    const winner = ra.ok ? a : b;
    expect(owned().pid).toBe(winner.pid);
  });

  it('a released lock that another server took over meanwhile is left alone', async () => {
    const result = await acquireDataFolderLock(where, deps());
    if (!result.ok) throw new Error('not acquired');
    const other = plantLock({ token: 'taker', host: 'other-container' });
    result.lock.release();
    expect(readFileSync(lockPath, 'utf8')).toBe(other);
  });

  it('heartbeat refreshes the lock, puts back a deleted lock, and reports a takeover', async () => {
    const result = await acquireDataFolderLock(where, deps());
    if (!result.ok) throw new Error('not acquired');
    const lock = result.lock;

    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    expect(lock.beatOnce()).toEqual({ lost: false });
    expect(Date.now() - statSync(lockPath).mtimeMs).toBeLessThan(10_000);

    rmSync(lockPath);
    expect(lock.beatOnce()).toEqual({ lost: false });
    expect(owned().pid).toBe(me.pid);

    plantLock({ token: 'taker', pid: 7000, host: 'other-container' });
    expect(lock.beatOnce()).toMatchObject({ lost: true, current: { pid: 7000, host: 'other-container' } });
    lock.release();
  });

  it('a lock being written (unreadable, fresh) refuses after the wait; a torn stale one is taken over', async () => {
    mkdirSync(join(dir, '.hammoc'), { recursive: true });
    writeFileSync(lockPath, '{"tok', 'utf8');
    expect(await acquireDataFolderLock(where, deps())).toMatchObject({ ok: false, owner: null });

    const t = new Date(Date.now() - STALE_MS - 5_000);
    utimesSync(lockPath, t, t);
    expect((await acquireDataFolderLock(where, deps())).ok).toBe(true);
  });

  describe('against the real process table', () => {
    let child: ChildProcess | undefined;
    afterEach(() => {
      child?.kill();
      child = undefined;
    });

    it('a live process holding the lock refuses the boot; once it is gone the lock is taken over', { timeout: 30_000 }, async () => {
      child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
      await new Promise<void>((resolve) => child!.once('spawn', () => resolve()));
      const pid = child.pid!;
      const realSelf: ServerRunRecord = { pid: process.pid, startedAt: Date.now() - process.uptime() * 1000, host: HOST };
      plantLock({ pid, startedAt: Date.now() });
      // Real pid probe and process table; only the host name is fixed.
      const real: DataFolderLockDeps = { lockPath, self: realSelf, patienceMs: 0 };
      const refused = await acquireDataFolderLock(where, real);
      expect(refused).toMatchObject({ ok: false, owner: { pid } });

      const exited = new Promise((resolve) => child!.once('exit', resolve));
      child.kill();
      await exited;
      const taken = await acquireDataFolderLock(where, real);
      expect(taken.ok).toBe(true);
      if (taken.ok) taken.lock.release();
    });
  });
});
