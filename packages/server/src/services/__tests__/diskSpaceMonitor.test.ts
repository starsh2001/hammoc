/**
 * Disk-space monitor (2026-10-11): levels with a 10% band, one notice per
 * escalation, pushes when what the banner shows moves, project volumes
 * watched for a day, readings taken at the moment a run asks, and the note a
 * run's error gets when the disk ran short during its turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiskSpaceStatus } from '@hammoc/shared';
import { DiskSpaceMonitor, nextDiskSpaceLevel, setDiskSpaceChangeEmitter } from '../diskSpaceMonitor.js';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

function harness(opts: { platform?: NodeJS.Platform; systemPaths?: string[]; devs?: Record<string, number>; realpaths?: Record<string, string> } = {}) {
  const free = new Map<string, number>();
  /** A volume's size — 100 GB unless set. */
  const totals = new Map<string, number>();
  const thresholds = { warnBytes: 2 * GB, criticalBytes: 0.5 * GB };
  let now = Date.parse('2026-10-10T14:00:00Z');
  const notify = vi.fn(async () => {});
  const monitor = new DiskSpaceMonitor({
    platform: opts.platform ?? 'win32',
    systemPaths: () => opts.systemPaths ?? ['C:\\Users\\me\\.claude\\projects', 'C:\\Users\\me\\.hammoc'],
    statfs: async (mount) => {
      const bytes = free.get(mount);
      if (bytes === undefined) throw new Error(`no volume at ${mount}`);
      return { bavail: bytes / 4096, bsize: 4096, blocks: (totals.get(mount) ?? 100 * GB) / 4096 };
    },
    stat: async (p) => {
      const dev = opts.devs?.[p];
      if (dev === undefined) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
      return { dev };
    },
    // Windows lookup: paths resolve to themselves unless a junction is set up.
    realpath: async (p) => opts.realpaths?.[p] ?? p,
    readThresholds: async () => ({ ...thresholds }),
    notify,
    now: () => now,
  });
  return {
    monitor,
    free,
    totals,
    thresholds,
    notify,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('nextDiskSpaceLevel', () => {
  const t = { warnBytes: 2 * GB, criticalBytes: 0.5 * GB };

  it('reads below a threshold as its level', () => {
    expect(nextDiskSpaceLevel('ok', 3 * GB, t)).toBe('ok');
    expect(nextDiskSpaceLevel('ok', 1 * GB, t)).toBe('low');
    expect(nextDiskSpaceLevel('ok', 100 * MB, t)).toBe('critical');
  });

  it('leaves a level only 10% above its threshold', () => {
    expect(nextDiskSpaceLevel('critical', 0.52 * GB, t)).toBe('critical');
    expect(nextDiskSpaceLevel('critical', 0.6 * GB, t)).toBe('low');
    expect(nextDiskSpaceLevel('low', 2.1 * GB, t)).toBe('low');
    expect(nextDiskSpaceLevel('low', 2.3 * GB, t)).toBe('ok');
    expect(nextDiskSpaceLevel('ok', 2.1 * GB, t)).toBe('ok');
  });

  it('a threshold of 0 is off', () => {
    expect(nextDiskSpaceLevel('ok', 0, { warnBytes: 0, criticalBytes: 0 })).toBe('ok');
    expect(nextDiskSpaceLevel('ok', 0, { warnBytes: 2 * GB, criticalBytes: 0 })).toBe('low');
  });
});

describe('DiskSpaceMonitor', () => {
  let pushed: DiskSpaceStatus[];
  beforeEach(() => {
    pushed = [];
    setDiskSpaceChangeEmitter((status) => pushed.push(status));
  });
  afterEach(() => setDiskSpaceChangeEmitter(undefined));

  it('reports the volumes below the warning threshold and notifies once per escalation', async () => {
    const h = harness();
    h.free.set('C:\\', 10 * GB);
    await h.monitor.checkNow();
    expect((await h.monitor.getStatus()).volumes).toEqual([]);

    h.free.set('C:\\', 1.5 * GB);
    await h.monitor.checkNow();
    expect((await h.monitor.getStatus()).volumes).toEqual([
      expect.objectContaining({ mount: 'C:\\', level: 'low', freeBytes: 1.5 * GB }),
    ]);
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenLastCalledWith({ label: 'C:', level: 'low', freeBytes: 1.5 * GB, thresholdBytes: 2 * GB });

    h.free.set('C:\\', 1.4 * GB);
    await h.monitor.checkNow();
    expect(h.notify).toHaveBeenCalledTimes(1);

    h.free.set('C:\\', 0);
    await h.monitor.checkNow();
    expect(h.notify).toHaveBeenCalledTimes(2);
    expect(h.notify).toHaveBeenLastCalledWith(expect.objectContaining({ level: 'critical', thresholdBytes: 0.5 * GB }));

    h.free.set('C:\\', 10 * GB);
    await h.monitor.checkNow();
    expect(h.notify).toHaveBeenCalledTimes(2);
    expect(pushed.at(-1)?.volumes).toEqual([]);
  });

  it('pushes only when a level, a threshold or the free figure (by 50 MB) moves', async () => {
    const h = harness();
    h.free.set('C:\\', 1.5 * GB);
    await h.monitor.checkNow();
    const count = pushed.length;

    h.free.set('C:\\', 1.5 * GB - 10 * MB);
    await h.monitor.checkNow();
    expect(pushed.length).toBe(count);

    h.free.set('C:\\', 1.5 * GB - 200 * MB);
    await h.monitor.checkNow();
    expect(pushed.length).toBe(count + 1);

    h.thresholds.warnBytes = 5 * GB;
    await h.monitor.checkNow();
    expect(pushed.length).toBe(count + 2);
    expect(pushed.at(-1)?.warnBytes).toBe(5 * GB);
  });

  it('a check asked for during one runs once more after it — a threshold change is not judged on the old reading', async () => {
    const h = harness();
    h.free.set('C:\\', 1.5 * GB);
    const first = h.monitor.checkNow();
    h.thresholds.warnBytes = 1 * GB;
    const second = h.monitor.checkNow();
    await Promise.all([first, second]);
    expect((await h.monitor.getStatus()).volumes).toEqual([]);
    expect(pushed.at(-1)?.warnBytes).toBe(1 * GB);
  });

  it("watches a project's volume for a day after a turn there", async () => {
    const h = harness();
    h.free.set('C:\\', 10 * GB);
    h.free.set('D:\\', 1 * GB);
    await h.monitor.checkNow();
    expect((await h.monitor.getStatus()).volumes).toEqual([]);

    h.monitor.noteProjectPath('D:\\repo\\app');
    await h.monitor.checkNow();
    expect((await h.monitor.getStatus()).volumes.map((v) => v.mount)).toEqual(['D:\\']);

    h.advance(25 * 60 * 60_000);
    await h.monitor.checkNow();
    expect((await h.monitor.getStatus()).volumes).toEqual([]);
  });

  it("measures a run's volumes at the moment it asks", async () => {
    const h = harness();
    h.free.set('C:\\', 10 * GB);
    h.free.set('D:\\', 100 * MB);
    expect(await h.monitor.criticalVolumesFor('D:\\repo\\app')).toEqual([
      { mount: 'D:\\', freeBytes: 100 * MB, criticalBytes: 0.5 * GB },
    ]);
    h.free.set('D:\\', 5 * GB);
    expect(await h.monitor.criticalVolumesFor('D:\\repo\\app')).toEqual([]);
  });

  it('RU-13.3 v2 #10: an unreadable volume\'s old critical never holds a run, and a threshold of 0 clears it', async () => {
    const h = harness();
    h.free.set('C:\\', 10 * GB);
    h.free.set('D:\\', 100 * MB);
    expect(await h.monitor.criticalVolumesFor('D:\\repo\\app')).toHaveLength(1);

    h.free.delete('D:\\'); // the share went away — statfs fails from now on
    expect(await h.monitor.criticalVolumesFor('D:\\repo\\app')).toEqual([]);
    // The banner keeps the last figures …
    expect((await h.monitor.getStatus()).volumes.map((v) => [v.mount, v.level])).toEqual([['D:\\', 'critical']]);
    // … judged on the current thresholds: turning the protection off clears it.
    h.thresholds.warnBytes = 0;
    h.thresholds.criticalBytes = 0;
    await h.monitor.checkNow();
    expect((await h.monitor.getStatus()).volumes).toEqual([]);
  });

  it('RU-13.3 v2 #17: a volume smaller than a threshold is judged against its share of its size, and can clear it', async () => {
    // A 1 GB tmpfs `/tmp`, 600 MB free, under the default 2 GB / 0.5 GB thresholds.
    const h = harness({ platform: 'linux', systemPaths: ['/tmp'], devs: { '/tmp': 2, '/': 1 } });
    h.totals.set('/tmp', 1 * GB);
    h.free.set('/tmp', 600 * MB);
    await h.monitor.checkNow();
    // Half its size (512 MB) for the warning — 600 MB free is fine; the old rule kept it low forever.
    expect((await h.monitor.getStatus()).volumes).toEqual([]);
    expect(await h.monitor.criticalVolumesFor('/tmp')).toEqual([]);

    h.free.set('/tmp', 300 * MB);
    await h.monitor.checkNow();
    expect((await h.monitor.getStatus()).volumes).toEqual([
      expect.objectContaining({ mount: '/tmp', level: 'low', thresholdBytes: 512 * MB }),
    ]);
    expect(h.notify).toHaveBeenLastCalledWith({ label: '/tmp', level: 'low', freeBytes: 300 * MB, thresholdBytes: 512 * MB });

    // An eighth of its size (128 MB) for the stop, keeping the defaults' 4 : 1.
    h.free.set('/tmp', 100 * MB);
    expect(await h.monitor.criticalVolumesFor('/tmp')).toEqual([{ mount: '/tmp', freeBytes: 100 * MB, criticalBytes: 128 * MB }]);
    // Space coming back clears the hold (the old rule needed 550 MB free on a 1 GB volume: never once in use).
    h.free.set('/tmp', 200 * MB);
    expect(await h.monitor.criticalVolumesFor('/tmp')).toEqual([]);
    const status = await h.monitor.getStatus();
    // The configured thresholds stay as set; only this volume's applied one is lower.
    expect(status).toMatchObject({ warnBytes: 2 * GB, criticalBytes: 0.5 * GB });
    expect(status.volumes).toEqual([expect.objectContaining({ level: 'low', thresholdBytes: 512 * MB })]);
  });

  it('RU-13.3 v2 #17: a threshold well below the volume size applies unchanged', async () => {
    const h = harness();
    h.thresholds.warnBytes = 40 * GB; // under half of the 100 GB volume
    h.free.set('C:\\', 30 * GB);
    await h.monitor.checkNow();
    expect((await h.monitor.getStatus()).volumes).toEqual([
      expect.objectContaining({ mount: 'C:\\', level: 'low', thresholdBytes: 40 * GB }),
    ]);
  });

  it('RU-13.3 v2 #18: on Windows a junction is followed to the volume the writes land on', async () => {
    // `.claude` was moved to D: and left a junction behind.
    const h = harness({ realpaths: { 'C:\\Users\\me\\.claude\\projects': 'D:\\moved\\.claude\\projects' } });
    h.free.set('C:\\', 10 * GB);
    h.free.set('D:\\', 100 * MB);
    expect(await h.monitor.criticalVolumesFor('C:\\repo\\app')).toEqual([
      { mount: 'D:\\', freeBytes: 100 * MB, criticalBytes: 0.5 * GB },
    ]);
  });

  it('names the shortage a turn ran into — only one that overlapped it, on a volume the run uses', async () => {
    const h = harness();
    h.free.set('C:\\', 10 * GB);
    h.free.set('D:\\', 10 * GB);
    h.monitor.noteProjectPath('D:\\repo\\app');
    await h.monitor.checkNow();
    const turnStart = h.now();

    h.advance(60_000);
    h.free.set('C:\\', 0);
    await h.monitor.checkNow();
    h.advance(11 * 60_000);
    h.free.set('C:\\', 10 * GB);
    await h.monitor.checkNow();

    const note = await h.monitor.describeShortageSince(turnStart, 'D:\\repo\\app');
    expect(note).toMatch(/^ — free disk space fell below the critical threshold during this turn \(C: \d\d:\d\d–\d\d:\d\d, lowest 0 B free\)/);
    expect(note).toContain('conversation record may be missing lines');
    // A turn that started after the shortage ended ran into none.
    expect(await h.monitor.describeShortageSince(h.now() + 1, 'D:\\repo\\app')).toBe('');
  });

  it('RU-13.3 v2 #35: a shortage the pre-turn gate closed in the turn-start millisecond is not its cause', async () => {
    const h = harness();
    h.free.set('C:\\', 10 * GB);
    h.free.set('D:\\', 0);
    h.monitor.noteProjectPath('D:\\repo\\app');
    await h.monitor.checkNow(); // the shortage opens
    h.advance(45_000);
    h.free.set('D:\\', 10 * GB);
    // The gate's re-measure sees the space back and closes the shortage now …
    expect(await h.monitor.criticalVolumesFor('D:\\repo\\app')).toEqual([]);
    // … and the turn it lets through is stamped in the same millisecond.
    const turnStart = h.now();
    expect(await h.monitor.describeShortageSince(turnStart, 'D:\\repo\\app')).toBe('');
    // A turn that started a millisecond earlier did run into it.
    expect(await h.monitor.describeShortageSince(turnStart - 1, 'D:\\repo\\app')).toContain('D: ');
  });

  it('a shortage on a volume the run never touches is not its cause', async () => {
    const h = harness({ systemPaths: ['C:\\Users\\me\\.claude\\projects'] });
    h.free.set('C:\\', 10 * GB);
    h.free.set('E:\\', 10 * GB);
    h.monitor.noteProjectPath('E:\\other');
    await h.monitor.checkNow();
    const turnStart = h.now();
    h.free.set('E:\\', 0);
    await h.monitor.checkNow();
    expect(await h.monitor.describeShortageSince(turnStart, 'D:\\repo\\app')).toBe('');
    expect(await h.monitor.describeShortageSince(turnStart, 'E:\\other')).toContain('E: ');
  });

  it('finds a POSIX mount point by walking up while the device stays the same', async () => {
    const h = harness({
      platform: 'linux',
      systemPaths: ['/home/me/.claude/projects'],
      devs: { '/': 1, '/home': 2, '/home/me': 2, '/home/me/.claude': 2, '/home/me/.claude/projects': 2, '/data': 3, '/data/repo': 3 },
    });
    h.free.set('/home', 100 * MB);
    h.free.set('/data', 10 * GB);
    expect(await h.monitor.criticalVolumesFor('/data/repo/new-project')).toEqual([
      { mount: '/home', freeBytes: 100 * MB, criticalBytes: 0.5 * GB },
    ]);
  });
});
