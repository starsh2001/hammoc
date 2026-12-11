/**
 * Story 54.1 Task 4.6 — orphan engine cleanup. Process table and kills are
 * FAKED (CommandRunner) on both platform axes; no real process is touched.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../backgroundTaskService.js', () => ({ survivalEnabled: vi.fn(async () => true) }));

/** RU-15.1 v2 #11: a seam right after a file read — another server acting
 * between this server's read of the lock and what it does next. */
const fsHook = vi.hoisted(() => ({ afterRead: undefined as undefined | ((file: string, out: unknown) => void) }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    const out = actual.readFileSync(...args);
    fsHook.afterRead?.(String(args[0]), out);
    return out;
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

import {
  cleanupOrphanEngines,
  currentServerRun,
  forgetServerRun,
  noteEngineLaunched,
  orphanCleanupSettled,
  recordLiveEngines,
  stopEngineCensus,
  type ServerRunRecord,
} from '../orphanEngineCleanup.js';
import { creationTimeMs, type CommandRunner } from '../../utils/engineProcessReaper.js';
import { fakePsOutput, psLstart } from '../../utils/__tests__/fakePsTable.js';

const HOST = 'test-host';
const T0 = Date.UTC(2026, 8, 26, 6, 0, 0); // 2026-09-26T06:00:00Z

/** WMIC CreationDate for an epoch ms (UTC offset 0). */
function wmicDate(ms: number): string {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}.000000+000`;
}

interface Proc {
  pid: number;
  ppid: number;
  name: string;
  created: number;
  args?: string;
  /** POSIX ps `stat` (default `S`; `Z` = a zombie). */
  stat?: string;
}

/** Fake win32 WMIC/taskkill over a process list. */
function win32Runner(procs: Proc[]) {
  const calls: string[] = [];
  const kills: number[] = [];
  const record = (p: Proc) =>
    `\r\nCommandLine=${p.args ?? p.name}\r\nCreationDate=${wmicDate(p.created)}\r\nName=${p.name}\r\nParentProcessId=${p.ppid}\r\nProcessId=${p.pid}\r\n`;
  const run: CommandRunner = async (cmd) => {
    calls.push(cmd);
    const one = /processid=(\d+)"/.exec(cmd);
    if (one) {
      const p = procs.find((x) => x.pid === Number(one[1]));
      return p ? `\r\nCreationDate=${wmicDate(p.created)}\r\nName=${p.name}\r\nProcessId=${p.pid}\r\n` : '';
    }
    const kill = /taskkill\.exe \/F \/PID (\d+)/.exec(cmd);
    if (kill) {
      kills.push(Number(kill[1]));
      return '';
    }
    if (cmd.includes('process get processid,parentprocessid')) return procs.map(record).join('\r\n');
    return '';
  };
  return { run, calls, kills };
}

/** Fake POSIX ps/kill over a process list. */
function posixRunner(procs: Proc[]) {
  const calls: string[] = [];
  const kills: number[] = [];
  const run: CommandRunner = async (cmd) => {
    calls.push(cmd);
    if (cmd.startsWith('kill ')) {
      kills.push(Number(cmd.split(' ').pop()));
      return '';
    }
    const listing = fakePsOutput(
      cmd,
      procs.map((p) => ({ pid: p.pid, ppid: p.ppid, stat: p.stat, lstart: psLstart(p.created), args: p.args ?? p.name })),
    );
    if (listing !== null) return listing;
    return '';
  };
  return { run, calls, kills };
}

let dir = '';
let recordPath = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hs-orphan-test-'));
  recordPath = join(dir, '.hammoc', 'server-runs.json');
});
afterEach(() => {
  stopEngineCensus(); // a boot enrolls its run for the census — never carried into the next test
  rmSync(dir, { recursive: true, force: true });
});

const self: ServerRunRecord = { pid: 9000, startedAt: T0 + 3_600_000, host: HOST };
const deadRun: ServerRunRecord = { pid: 1000, startedAt: T0, host: HOST };

function seed(runs: ServerRunRecord[]): void {
  mkdirSync(join(dir, '.hammoc'), { recursive: true });
  writeFileSync(recordPath, JSON.stringify(runs), 'utf8');
}
const runsOnRecord = (): ServerRunRecord[] => JSON.parse(readFileSync(recordPath, 'utf8')) as ServerRunRecord[];

const base: Proc[] = [
  { pid: 9000, ppid: 1, name: 'node.exe', created: self.startedAt },
];

describe('creationTimeMs', () => {
  it('parses WMIC CreationDate with its UTC offset and ps lstart', () => {
    expect(creationTimeMs('20260926150000.500000+540')).toBe(T0 + 500);
    expect(creationTimeMs(new Date(T0).toString().slice(0, 24))).toBe(T0);
    expect(creationTimeMs('garbage')).toBeNull();
  });
});

/** What the dead run recorded while it was alive: its census over `procs`,
 * where its engines were its own children. */
async function recordedBy(run: ServerRunRecord, procs: Proc[], platform: 'win32' | 'posix' = 'win32'): Promise<void> {
  const fake = platform === 'win32' ? win32Runner(procs) : posixRunner(procs);
  await recordLiveEngines({ run: fake.run, platform, recordPath, self: run });
}
const engineFiles = (): string[] => {
  const d = join(dir, '.hammoc', 'server-engines');
  return existsSync(d) ? readdirSync(d) : [];
};

describe('54.1 Task 4 — orphan engine cleanup (win32)', () => {
  const engine: Proc = { pid: 2000, ppid: 1000, name: 'claude.exe', created: T0 + 60_000 };
  const deadServer: Proc = { pid: 1000, ppid: 1, name: 'node.exe', created: T0 };

  it('kills only the engine a DEAD previous run recorded, then forgets that run and its record', async () => {
    await recordedBy(deadRun, [deadServer, engine]);
    seed([deadRun]);
    const fake = win32Runner([...base, engine]);
    const result = await cleanupOrphanEngines({ run: fake.run, platform: 'win32', recordPath, self, survival: async () => true });
    expect(fake.kills).toEqual([2000]);
    expect(result).toMatchObject({ deadRuns: 1, killed: [2000] });
    expect(runsOnRecord()).toEqual([self]);
    expect(engineFiles()).toEqual([]);
  });

  it('never touches the engines of a LIVE other server sharing the home', async () => {
    const other: ServerRunRecord = { pid: 3000, startedAt: T0, host: HOST };
    const procs: Proc[] = [
      ...base,
      { pid: 3000, ppid: 1, name: 'node.exe', created: T0 },
      { pid: 3100, ppid: 3000, name: 'claude.exe', created: T0 + 5_000 },
    ];
    await recordedBy(other, procs);
    seed([other]);
    const fake = win32Runner(procs);
    const result = await cleanupOrphanEngines({ run: fake.run, platform: 'win32', recordPath, self });
    expect(fake.kills).toEqual([]);
    expect(result.deadRuns).toBe(0);
    expect(runsOnRecord()).toEqual([other, self]);
  });

  it('never touches the current server pid', async () => {
    await recordedBy(deadRun, [deadServer, { pid: 9000, ppid: 1000, name: 'claude.exe', created: T0 + 60_000 }]);
    seed([deadRun]);
    const fake = win32Runner([{ pid: 9000, ppid: 1000, name: 'claude.exe', created: T0 + 60_000 }]);
    await cleanupOrphanEngines({ run: fake.run, platform: 'win32', recordPath, self });
    expect(fake.kills).toEqual([]);
  });

  // RU-15.1 v2 #12 — the dead run's pid recycled by an unrelated process that
  // spawned its own claude.exe and exited: name, start time and dead parent
  // pid all looked like an orphan, and it was killed.
  it("a claude.exe the dead run never launched is left alone, even under the dead run's recycled pid", async () => {
    await recordedBy(deadRun, [deadServer, engine]);
    seed([deadRun]);
    // The recorded engine ended; later an unrelated process got pid 1000,
    // launched the user's own claude.exe and exited first.
    const fake = win32Runner([...base, { pid: 2500, ppid: 1000, name: 'claude.exe', created: T0 + 1_900_000 }]);
    const result = await cleanupOrphanEngines({ run: fake.run, platform: 'win32', recordPath, self });
    expect(result.deadRuns).toBe(1);
    expect(fake.kills).toEqual([]);
  });

  it('a recorded pid now held by another process (another start time) is not the recorded engine', async () => {
    await recordedBy(deadRun, [deadServer, engine]);
    seed([deadRun]);
    const fake = win32Runner([...base, { ...engine, created: T0 + 1_900_000 }]);
    await cleanupOrphanEngines({ run: fake.run, platform: 'win32', recordPath, self });
    expect(fake.kills).toEqual([]);
  });

  it('a dead run with no engine record (it never launched one, or an older version) kills nothing', async () => {
    seed([deadRun]);
    const fake = win32Runner([...base, engine]);
    const result = await cleanupOrphanEngines({ run: fake.run, platform: 'win32', recordPath, self });
    expect(result.deadRuns).toBe(1);
    expect(fake.kills).toEqual([]);
    expect(runsOnRecord()).toEqual([self]);
  });

  it('background descendants follow the teardown policy (survival off → killed with the engine)', async () => {
    const procs: Proc[] = [
      ...base,
      engine,
      { pid: 2100, ppid: 2000, name: 'bash.exe', created: T0 + 61_000 },
    ];
    await recordedBy(deadRun, [deadServer, engine]);
    seed([deadRun]);
    const keep = win32Runner(procs);
    await cleanupOrphanEngines({ run: keep.run, platform: 'win32', recordPath, self, survival: async () => true });
    expect(keep.kills).toEqual([2000]);
    await recordedBy(deadRun, [deadServer, engine]);
    seed([deadRun]);
    const kill = win32Runner(procs);
    await cleanupOrphanEngines({ run: kill.run, platform: 'win32', recordPath, self, survival: async () => false });
    expect(kill.kills).toEqual([2000, 2100]);
  });

  it('with no other run on record it never reads the process table', async () => {
    const fake = win32Runner(base);
    await cleanupOrphanEngines({ run: fake.run, platform: 'win32', recordPath, self });
    expect(fake.calls).toEqual([]);
    expect(runsOnRecord()).toEqual([self]);
  });

  it('an unreadable process table keeps the dead run and its engine record for the next boot', async () => {
    await recordedBy(deadRun, [deadServer, engine]);
    seed([deadRun]);
    const run: CommandRunner = async () => '';
    const result = await cleanupOrphanEngines({ run, platform: 'win32', recordPath, self });
    expect(result.deadRuns).toBe(0);
    expect(runsOnRecord()).toEqual([deadRun, self]);
    expect(engineFiles()).toHaveLength(1);
  });

  it('a clean shutdown forgets the run and its engine record', async () => {
    await recordedBy(self, [...base, { pid: 9100, ppid: 9000, name: 'claude.exe', created: self.startedAt + 1_000 }]);
    seed([deadRun, self]);
    forgetServerRun(recordPath, self);
    expect(runsOnRecord()).toEqual([deadRun]);
    expect(engineFiles()).toEqual([]);
  });
});

describe('RU-15.1 v2 #12 — the engine census records only what this server launched', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("records its direct engine children and Codex under its cmd.exe wrapper — not an engine's own claude, not other tools", async () => {
    const fake = win32Runner([
      ...base,
      { pid: 9100, ppid: 9000, name: 'claude.exe', created: self.startedAt + 1_000 },
      { pid: 9200, ppid: 9000, name: 'cmd.exe', created: self.startedAt + 2_000 },
      { pid: 9201, ppid: 9200, name: 'codex.exe', created: self.startedAt + 2_100 },
      { pid: 9300, ppid: 9000, name: 'git.exe', created: self.startedAt + 3_000 },
      { pid: 9110, ppid: 9100, name: 'claude.exe', created: self.startedAt + 4_000 }, // a tool's `claude -p`
      { pid: 7000, ppid: 1, name: 'claude.exe', created: self.startedAt + 5_000 }, // the user's own CLI
    ]);
    const recorded = await recordLiveEngines({ run: fake.run, platform: 'win32', recordPath, self });
    expect(recorded?.map((e) => e.pid)).toEqual([9100, 9201]);
  });

  it('POSIX: the executable or the script a node shim runs names the engine', async () => {
    const fake = posixRunner([
      { pid: 9000, ppid: 1, name: 'node', created: self.startedAt, args: 'node server.js' },
      { pid: 9100, ppid: 9000, name: 'claude', created: self.startedAt + 1_000, args: '/x/claude-agent-sdk-linux-x64/claude --output-format stream-json' },
      { pid: 9200, ppid: 9000, name: 'node', created: self.startedAt + 2_000, args: 'node /usr/local/bin/claude --resume abc' },
      { pid: 9300, ppid: 9000, name: 'codex', created: self.startedAt + 3_000, args: '/home/u/.hammoc/codex/codex app-server' },
      { pid: 9400, ppid: 9000, name: 'git', created: self.startedAt + 4_000, args: 'git status' },
    ]);
    const recorded = await recordLiveEngines({ run: fake.run, platform: 'posix', recordPath, self });
    expect(recorded?.map((e) => e.pid)).toEqual([9100, 9200, 9300]);
  });

  it('RU-14.3 v2 #4 — POSIX kills (identity re-checked) only the engines the dead run recorded', async () => {
    const deadEngine: Proc = { pid: 2000, ppid: 1000, name: 'claude', created: T0 + 60_000, args: '/x/claude-agent-sdk-linux-x64/claude --output-format stream-json' };
    await recordedBy(deadRun, [{ pid: 1000, ppid: 1, name: 'node', created: T0, args: 'node server.js' }, deadEngine], 'posix');
    seed([deadRun]);
    const fake = posixRunner([
      { pid: 9000, ppid: 1, name: 'node', created: self.startedAt, args: 'node server.js' },
      { ...deadEngine, ppid: 1 }, // re-parented
      { pid: 2600, ppid: 1, name: 'claude', created: T0 + 70_000, args: '/usr/bin/claude' }, // not recorded
    ]);
    const result = await cleanupOrphanEngines({ run: fake.run, platform: 'posix', recordPath, self, survival: async () => true });
    expect(fake.kills).toEqual([2000]);
    expect(result).toMatchObject({ deadRuns: 1, killed: [2000] });
    expect(runsOnRecord()).toEqual([self]);
    expect(engineFiles()).toEqual([]);
  });

  // RU-13.1 v2 #46: a server killed under a parent that never reaps it is a zombie — its pid
  // and start time are still listed, but it runs nothing, so its run is dead and the engine
  // it left behind (re-parented, still running) is cleaned up.
  it('RU-13.1 v2 #46 — a run whose server is a zombie is dead: its recorded engine is killed', async () => {
    const deadEngine: Proc = { pid: 2000, ppid: 1000, name: 'claude', created: T0 + 60_000, args: '/x/claude-agent-sdk-linux-x64/claude --output-format stream-json' };
    await recordedBy(deadRun, [{ pid: 1000, ppid: 1, name: 'node', created: T0, args: 'node server.js' }, deadEngine], 'posix');
    seed([deadRun]);
    const fake = posixRunner([
      { pid: 1, ppid: 0, name: 'sleep', created: T0 - 60_000, args: 'sleep infinity' },
      { pid: 1000, ppid: 1, name: 'node', created: T0, args: '[node] <defunct>', stat: 'Z' },
      { pid: 9000, ppid: 1, name: 'node', created: self.startedAt, args: 'node server.js' },
      { ...deadEngine, ppid: 1 }, // re-parented to the pid 1 that never reaps
    ]);
    const result = await cleanupOrphanEngines({ run: fake.run, platform: 'posix', recordPath, self, survival: async () => true });
    expect(fake.kills).toEqual([2000]);
    expect(result).toMatchObject({ deadRuns: 1, killed: [2000] });
    expect(runsOnRecord()).toEqual([self]);
  });

  it('a launch records nothing before the boot enrolled the run, and takes a census after', async () => {
    vi.useFakeTimers();
    const procs: Proc[] = [...base, { pid: 9100, ppid: 9000, name: 'claude.exe', created: self.startedAt + 1_000 }];
    const fake = win32Runner(procs);
    noteEngineLaunched();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.calls).toEqual([]);
    expect(engineFiles()).toEqual([]);

    await cleanupOrphanEngines({ run: fake.run, platform: 'win32', recordPath, self });
    noteEngineLaunched();
    noteEngineLaunched(); // a burst shares one census
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.calls.filter((c) => c.includes('process get processid,parentprocessid'))).toHaveLength(1);
    expect(engineFiles()).toHaveLength(1);
  });
});

describe('RU-14.3 v2 #4 — the boot cleanup can be waited for', () => {
  it('orphanCleanupSettled settles only once the cleanup in flight has finished', async () => {
    await recordedBy(deadRun, [{ pid: 1000, ppid: 1, name: 'node.exe', created: T0 }, { pid: 2000, ppid: 1000, name: 'claude.exe', created: T0 + 60_000 }]);
    seed([deadRun]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fake = win32Runner([...base, { pid: 2000, ppid: 1000, name: 'claude.exe', created: T0 + 60_000 }]);
    const run: CommandRunner = async (cmd) => {
      await gate; // the process table read is slow
      return fake.run(cmd);
    };
    const cleanup = cleanupOrphanEngines({ run, platform: 'win32', recordPath, self, survival: async () => true });
    let settled = false;
    const waiting = orphanCleanupSettled().then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    release();
    await waiting;
    expect(fake.kills).toEqual([2000]); // the orphan is gone by the time the waiter goes on
    await cleanup;
  });
});

describe('RU-15 #3 — one run record per process', () => {
  it('currentServerRun is computed once, so the shutdown forget matches the boot write across a wall-clock step', () => {
    vi.useFakeTimers();
    try {
      const first = currentServerRun();
      // An NTP step (or manual clock change) during the server's life used to
      // shift the recomputed startedAt past sameRun's tolerance, leaving a
      // cleanly-ended run on record for the next boot to treat as dead.
      vi.setSystemTime(Date.now() + 60_000);
      expect(currentServerRun()).toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('RU-15 2회차 #5 — run-record cross-process lock', () => {
  it('a STALE lock is taken over: enrollment proceeds and the lock is released', async () => {
    mkdirSync(join(dir, '.hammoc'), { recursive: true });
    writeFileSync(`${recordPath}.lock`, JSON.stringify({ pid: 1, at: Date.now() - 60_000 }), 'utf8');
    const { run } = win32Runner(base);
    await cleanupOrphanEngines({ run, platform: 'win32', recordPath, self });
    expect(runsOnRecord()).toEqual([self]);
    expect(existsSync(`${recordPath}.lock`)).toBe(false);
  });

  it('a FRESH foreign lock delays but never blocks the boot past the wait bound (proceed-unlocked fallback)', { timeout: 15_000 }, async () => {
    mkdirSync(join(dir, '.hammoc'), { recursive: true });
    writeFileSync(`${recordPath}.lock`, JSON.stringify({ pid: 1, at: Date.now() }), 'utf8');
    const { run } = win32Runner(base);
    const started = Date.now();
    await cleanupOrphanEngines({ run, platform: 'win32', recordPath, self });
    // The enrollment still happened — a missed lock is never a missed record.
    expect(runsOnRecord()).toEqual([self]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_500);
  });

  it('forgetServerRun removes the run and leaves no lock behind', () => {
    seed([self]);
    forgetServerRun(recordPath, self);
    expect(runsOnRecord()).toEqual([]);
    expect(existsSync(`${recordPath}.lock`)).toBe(false);
  });

  // RU-15.1 v2 #11 — two servers judged one crashed lock stale; the slower
  // one removed the lock the faster one had just taken, and both entered.
  it('a server that judged a crashed lock stale late never removes the lock another server took meanwhile', () => {
    seed([self]);
    const lockPath = `${recordPath}.lock`;
    const crashed = JSON.stringify({ pid: 1, at: Date.now() - 60_000 });
    writeFileSync(lockPath, crashed, 'utf8');
    const other = JSON.stringify({ pid: 2, at: Date.now(), token: 'other-server' });
    let otherTook = false;
    let otherReleasedItsLock = false;
    fsHook.afterRead = (file, out) => {
      if (file !== lockPath) return;
      if (!otherTook && String(out) === crashed) {
        // Right after this server read the crashed stamp, the other server takes the lock first.
        otherTook = true;
        rmSync(lockPath);
        writeFileSync(lockPath, other, 'utf8');
      } else if (otherTook && !otherReleasedItsLock && String(out) === other) {
        // Still its lock when it finishes: the other server releases it.
        otherReleasedItsLock = true;
        rmSync(lockPath);
      }
    };
    try {
      forgetServerRun(recordPath, self);
    } finally {
      fsHook.afterRead = undefined;
    }
    expect(otherTook).toBe(true);
    expect(otherReleasedItsLock).toBe(true);
    expect(runsOnRecord()).toEqual([]);
    expect(existsSync(lockPath)).toBe(false);
    expect(readdirSync(join(dir, '.hammoc')).filter((n) => n.includes('takeover'))).toEqual([]);
  });
});
