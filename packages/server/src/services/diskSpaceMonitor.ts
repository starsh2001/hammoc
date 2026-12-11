/**
 * Disk-space monitor (2026-10-11).
 *
 * A full disk fails Hammoc's work silently: the engine drops conversation
 * record lines it cannot write — nothing reaches the stream — agents' shells
 * fail, and the runner then reads a finished turn as unfinished (incident
 * 2026-10-10: C: full 23:16–23:27 KST, a run stopped on "no completed answer
 * in transcript"). This watches the free space of every volume Hammoc's work
 * lands on and
 *  - pushes the volumes below the warning threshold to every browser (the
 *    banner) and sends one push/Telegram notice per escalation;
 *  - tells a script run which of its volumes are below the critical
 *    threshold, measured at that moment — the run holds its next turn until
 *    they clear it (productEngine.waitForDiskSpace);
 *  - remembers when a volume was below the critical threshold, so a run
 *    whose turn cannot be read back says the disk ran short during it.
 *
 * Watched: the conversation records (~/.claude/projects), Codex's records
 * (CODEX_HOME), Hammoc's data (~/.hammoc), the OS temp folder, and the
 * projects worked in lately — noted when a chat or runner turn starts there,
 * dropped after a day without one (a full project scan every 30 s would cost
 * more than the check itself). One fs.statfs per volume — well under a
 * millisecond — every 30 s; a threshold change checks at once. A volume
 * leaves a level only 10% above its threshold, so a disk hovering at the
 * line does not flap the banner or notify again. A threshold larger than a
 * share of the volume's size is lowered to that share for that volume
 * (smallVolumeThresholds), so a small volume — a tmpfs `/tmp` — can clear it.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DISK_SPACE_CRITICAL_GB,
  DISK_SPACE_WARN_GB,
  diskVolumeLabel,
  resolveDiskSpaceThresholds,
  type DiskSpaceLevel,
  type DiskSpaceStatus,
  type DiskSpaceVolume,
  type DiskSpaceWait,
} from '@hammoc/shared';
import { formatBytes, notificationService, type DiskSpaceNotificationInput } from './notificationService.js';
import { preferencesService } from './preferencesService.js';
import { createLogger } from '../utils/logger.js';
import { claudeConfigDir } from '../utils/claudeConfigDir.js';

const log = createLogger('diskSpaceMonitor');

const CHECK_INTERVAL_MS = 30_000;
/** How far above its threshold a volume must climb to leave a level. */
const HYSTERESIS = 0.1;
/** A project with no chat or runner turn for this long stops being watched. */
const PROJECT_PATH_TTL_MS = 24 * 60 * 60_000;
/** How long a finished shortage is remembered for the runner's error note. */
const SHORTAGE_TTL_MS = 24 * 60 * 60_000;
/** The banner's free-space figure is pushed again when it moves this much. */
const REPORT_STEP_BYTES = 50 * 1024 ** 2;

type Level = DiskSpaceLevel | 'ok';
const RANK: Record<Level, number> = { ok: 0, low: 1, critical: 2 };

interface Thresholds {
  warnBytes: number;
  criticalBytes: number;
}

interface VolumeState {
  mount: string;
  freeBytes: number;
  totalBytes: number;
  level: Level;
  /** When the volume reached `level` (epoch ms). */
  since: number;
}

/** A stretch of time a volume spent below the critical threshold. */
interface Shortage {
  mount: string;
  start: number;
  /** Absent while it lasts. */
  end?: number;
  lowestFreeBytes: number;
}

interface StatfsLike {
  bavail: number | bigint;
  bsize: number | bigint;
  blocks: number | bigint;
}

/** Injection seam — tests drive `checkNow()` with fake volumes and a fake clock. */
export interface DiskSpaceMonitorDeps {
  statfs?: (mount: string) => Promise<StatfsLike>;
  /** A path's device id — the POSIX mount-point walk. */
  stat?: (p: string) => Promise<{ dev: number | bigint }>;
  /** A path with junctions and symbolic links resolved — the Windows volume lookup. */
  realpath?: (p: string) => Promise<string>;
  platform?: NodeJS.Platform;
  /** The always-watched paths: records, Hammoc's data, temp. */
  systemPaths?: () => string[];
  readThresholds?: () => Promise<Thresholds>;
  notify?: (input: DiskSpaceNotificationInput) => Promise<void>;
  now?: () => number;
}

/** The largest share of a volume's size the warning threshold may take there —
 * half, well below the line where free space can no longer clear it (the 10%
 * band on top, and the blocks a file system keeps for itself). */
const WARN_SHARE_OF_VOLUME = 0.5;
/** The critical threshold's share keeps the defaults' ratio (0.5 GB : 2 GB). */
const CRITICAL_SHARE_OF_VOLUME = WARN_SHARE_OF_VOLUME * (DISK_SPACE_CRITICAL_GB / DISK_SPACE_WARN_GB);

/**
 * The thresholds a volume of `totalBytes` is judged against: each one at most its
 * share of the volume's size (RU-13.3 v2 #17). A volume smaller than a threshold
 * could never free up past it — a 1 GB tmpfs `/tmp` under the 2 GB warning showed
 * the banner forever, and under a 0.5 GB+ critical held every run for good. A
 * threshold well below the volume's size applies unchanged.
 */
export function smallVolumeThresholds(t: Thresholds, totalBytes: number): Thresholds {
  if (!Number.isFinite(totalBytes) || totalBytes < 0) return t;
  return {
    warnBytes: Math.min(t.warnBytes, Math.round(totalBytes * WARN_SHARE_OF_VOLUME)),
    criticalBytes: Math.min(t.criticalBytes, Math.round(totalBytes * CRITICAL_SHARE_OF_VOLUME)),
  };
}

/** The level after a reading. Coming from a level, the band 10% above its
 * threshold still counts as that level. */
export function nextDiskSpaceLevel(prev: Level, freeBytes: number, t: Thresholds): Level {
  const below = (threshold: number, wasBelow: boolean) =>
    threshold > 0 && freeBytes < (wasBelow ? threshold * (1 + HYSTERESIS) : threshold);
  if (below(t.criticalBytes, prev === 'critical')) return 'critical';
  if (below(t.warnBytes, prev !== 'ok')) return 'low';
  return 'ok';
}

function defaultSystemPaths(): string[] {
  const override = process.env.HAMMOC_HOME_OVERRIDE;
  return [
    // projectService.getClaudeProjectsDir() — where the engine writes conversation records.
    path.join(claudeConfigDir(), 'projects'),
    process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    path.join(override && override.length > 0 ? override : os.homedir(), '.hammoc'),
    os.tmpdir(),
  ];
}

function windowsMountOf(p: string): string | null {
  const root = path.win32.parse(path.win32.resolve(p)).root;
  if (!root) return null;
  return /^[a-z]:/.test(root) ? root[0].toUpperCase() + root.slice(1) : root;
}

function clock(ms: number): string {
  return new Date(ms).toTimeString().slice(0, 5);
}

let changeEmitter: ((status: DiskSpaceStatus) => void) | undefined;

/** The socket layer registers its all-sockets push here — services never
 * import the socket layer. */
export function setDiskSpaceChangeEmitter(emitter: ((status: DiskSpaceStatus) => void) | undefined): void {
  changeEmitter = emitter;
}

export class DiskSpaceMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;
  private queued: Promise<void> | null = null;
  private checked = false;
  private thresholds: Thresholds = resolveDiskSpaceThresholds({});
  private readonly volumes = new Map<string, VolumeState>();
  /** Path → the mount it lives on. */
  private readonly mounts = new Map<string, string>();
  /** Project path → when a turn last started there (epoch ms). */
  private readonly projectPaths = new Map<string, number>();
  private shortages: Shortage[] = [];
  private lastReport = '';

  constructor(private readonly deps: DiskSpaceMonitorDeps = {}) {}

  start(): void {
    if (this.timer) return;
    void this.checkNow();
    this.timer = setInterval(() => void this.checkNow(), CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Measure every watched volume — the timer's tick, and a threshold change.
   * One check at a time (a share that hangs must not stack them up); a call
   * during one runs once more after it, so a threshold changed meanwhile is
   * not judged on the old reading.
   */
  checkNow(): Promise<void> {
    if (this.inFlight) {
      this.queued ??= this.inFlight.then(() => {
        this.queued = null;
        return this.checkNow();
      });
      return this.queued;
    }
    this.inFlight = this.check()
      .catch((err) => log.warn(`disk-space check failed: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  /** The current status — measured first if nothing has been checked yet. */
  async getStatus(): Promise<DiskSpaceStatus> {
    if (!this.checked) await this.checkNow();
    return this.snapshot();
  }

  /** A chat or runner turn starts in `projectPath`: watch its volume for a day. */
  noteProjectPath(projectPath: string): void {
    if (projectPath) this.projectPaths.set(projectPath, this.now());
  }

  /**
   * The volumes below the critical threshold among those a run in
   * `projectPath` writes to — measured now, not at the last tick: a run must
   * not start a turn on a disk that filled 29 s ago, nor wait on one that
   * just cleared.
   */
  async criticalVolumesFor(projectPath: string): Promise<DiskSpaceWait[]> {
    this.noteProjectPath(projectPath);
    this.thresholds = await this.readThresholds();
    const waits: DiskSpaceWait[] = [];
    for (const mount of await this.mountsOf([projectPath, ...this.systemPaths()])) {
      const state = await this.measure(mount);
      if (state?.level === 'critical') {
        waits.push({ mount, freeBytes: state.freeBytes, criticalBytes: this.appliedThreshold(state.totalBytes, 'critical') });
      }
    }
    this.report();
    return waits;
  }

  /**
   * For a run whose turn cannot be read back: the volumes it writes to that
   * were below the critical threshold at some point since `sinceMs`, phrased
   * to append to the runner's error. Empty when none — then the disk is not
   * why. A shortage's `end` is its first reading back above the threshold, so
   * one that ended at or before `sinceMs` had already cleared when the turn
   * started (RU-13.3 v2 #35): the pre-turn gate re-measures and closes the
   * shortage in the same millisecond the turn's start is stamped.
   */
  async describeShortageSince(sinceMs: number, projectPath: string): Promise<string> {
    const mounts = await this.mountsOf([projectPath, ...this.systemPaths()]);
    const hits = this.shortages.filter(
      (s) => mounts.has(s.mount) && (s.end === undefined || s.end > sinceMs),
    );
    if (hits.length === 0) return '';
    const spans = hits.map(
      (s) =>
        `${diskVolumeLabel(s.mount)} ${clock(s.start)}–${s.end === undefined ? 'now' : clock(s.end)}, lowest ${formatBytes(s.lowestFreeBytes)} free`,
    );
    return ` — free disk space fell below the critical threshold during this turn (${spans.join('; ')}), so its conversation record may be missing lines`;
  }

  // ── the check ──

  private async check(): Promise<void> {
    const now = this.now();
    this.thresholds = await this.readThresholds();
    for (const [p, seen] of this.projectPaths) {
      if (now - seen > PROJECT_PATH_TTL_MS) this.projectPaths.delete(p);
    }
    const mounts = await this.mountsOf([...this.systemPaths(), ...this.projectPaths.keys()]);
    for (const mount of mounts) await this.measure(mount);
    for (const mount of [...this.volumes.keys()]) {
      if (!mounts.has(mount)) this.forget(mount, now);
    }
    this.shortages = this.shortages.filter((s) => s.end === undefined || now - s.end <= SHORTAGE_TTL_MS);
    this.checked = true;
    this.report();
  }

  /**
   * Measure one volume. Answers its reading as of now, or undefined when it could
   * not be measured. A volume that cannot be read (a share gone away) keeps its last
   * figures for the banner, but they are judged against the CURRENT thresholds — a
   * threshold of 0 turns the warning off whether or not the volume answers — and
   * they are never handed out as a fresh reading (RU-13.3 v2 #10): a run held on a
   * volume's old `critical` waited forever while the volume stayed unreadable, even
   * after the space was freed or the protection was turned off.
   */
  private async measure(mount: string): Promise<VolumeState | undefined> {
    let st: StatfsLike;
    try {
      st = await this.statfs(mount);
    } catch (err) {
      log.debug(`statfs ${mount} failed: ${err instanceof Error ? err.message : String(err)}`);
      const last = this.volumes.get(mount);
      if (last) this.settle(mount, last.freeBytes, last.totalBytes);
      return undefined;
    }
    return this.settle(mount, Number(st.bavail) * Number(st.bsize), Number(st.blocks) * Number(st.bsize));
  }

  /** Judge a volume's figures against the thresholds and record the result. */
  private settle(mount: string, freeBytes: number, totalBytes: number): VolumeState {
    const now = this.now();
    const prev = this.volumes.get(mount);
    const prevLevel = prev?.level ?? 'ok';
    const level = nextDiskSpaceLevel(prevLevel, freeBytes, smallVolumeThresholds(this.thresholds, totalBytes));
    const state: VolumeState = {
      mount,
      freeBytes,
      totalBytes,
      level,
      since: prev && prevLevel === level ? prev.since : now,
    };
    this.volumes.set(mount, state);
    this.trackShortage(mount, level, freeBytes, now);
    if (level !== prevLevel) this.announce(state, prevLevel);
    return state;
  }

  private trackShortage(mount: string, level: Level, freeBytes: number, now: number): void {
    const open = this.shortages.find((s) => s.mount === mount && s.end === undefined);
    if (level === 'critical') {
      if (open) open.lowestFreeBytes = Math.min(open.lowestFreeBytes, freeBytes);
      else this.shortages.push({ mount, start: now, lowestFreeBytes: freeBytes });
    } else if (open) {
      open.end = now;
    }
  }

  private forget(mount: string, now: number): void {
    this.volumes.delete(mount);
    const open = this.shortages.find((s) => s.mount === mount && s.end === undefined);
    if (open) open.end = now;
  }

  /** Log every level change; notify on the way down only. */
  private announce(state: VolumeState, prevLevel: Level): void {
    const label = diskVolumeLabel(state.mount);
    const free = formatBytes(state.freeBytes);
    if (state.level === 'ok' || RANK[state.level] < RANK[prevLevel]) {
      log.info(`disk ${label} recovered to ${state.level}: ${free} free`);
      return;
    }
    const level = state.level;
    const thresholdBytes = this.appliedThreshold(state.totalBytes, level);
    log.warn(`disk ${label} ${level}: ${free} free (threshold ${formatBytes(thresholdBytes)})`);
    this.notify({ label, level, freeBytes: state.freeBytes, thresholdBytes }).catch((err) =>
      log.warn(`disk-space notification failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  /** Push the status to every browser when what the banner shows changed —
   * a level, a threshold, or the free figure by REPORT_STEP_BYTES. */
  private report(): void {
    const status = this.snapshot();
    const key = JSON.stringify([
      status.warnBytes,
      status.criticalBytes,
      status.volumes.map((v) => [v.mount, v.level, v.since, Math.round(v.freeBytes / REPORT_STEP_BYTES)]),
    ]);
    if (key === this.lastReport) return;
    this.lastReport = key;
    try {
      changeEmitter?.(status);
    } catch (err) {
      log.warn(`disk-space push failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private snapshot(): DiskSpaceStatus {
    const volumes: DiskSpaceVolume[] = [];
    for (const v of this.volumes.values()) {
      if (v.level === 'ok') continue;
      volumes.push({
        mount: v.mount,
        freeBytes: v.freeBytes,
        totalBytes: v.totalBytes,
        level: v.level,
        thresholdBytes: this.appliedThreshold(v.totalBytes, v.level),
        since: new Date(v.since).toISOString(),
      });
    }
    volumes.sort((a, b) => RANK[b.level] - RANK[a.level] || a.mount.localeCompare(b.mount));
    return { volumes, ...this.thresholds };
  }

  /** The threshold of `level` a volume of `totalBytes` is judged against. */
  private appliedThreshold(totalBytes: number, level: DiskSpaceLevel): number {
    const t = smallVolumeThresholds(this.thresholds, totalBytes);
    return level === 'critical' ? t.criticalBytes : t.warnBytes;
  }

  // ── volumes ──

  private async mountsOf(paths: readonly string[]): Promise<Set<string>> {
    const mounts = new Set<string>();
    for (const p of paths) {
      const mount = await this.mountOf(p);
      if (mount) mounts.add(mount);
    }
    return mounts;
  }

  private async mountOf(p: string): Promise<string | null> {
    const cached = this.mounts.get(p);
    if (cached !== undefined) return cached;
    const mount = this.platform() === 'win32' ? windowsMountOf(await this.windowsRealPath(p)) : await this.posixMountOf(p);
    if (mount) this.mounts.set(p, mount);
    return mount;
  }

  /**
   * Where `p` really lives on Windows: its nearest existing ancestor with junctions and
   * symbolic links resolved, plus the not-yet-existing rest. The drive letter of the
   * path as written is not the volume the writes land on (RU-13.3 v2 #18: a `.claude`
   * moved to D: behind a junction was watched on C:). Unresolvable → the path as written.
   */
  private async windowsRealPath(p: string): Promise<string> {
    let cur = path.win32.resolve(p);
    const rest: string[] = [];
    for (;;) {
      try {
        return path.win32.join(await this.realpath(cur), ...rest);
      } catch {
        const up = path.win32.dirname(cur);
        if (up === cur) return path.win32.resolve(p);
        rest.unshift(path.win32.basename(cur));
        cur = up;
      }
    }
  }

  /** The mount point holding `p`: from its nearest existing ancestor, walk up
   * while the device stays the same. */
  private async posixMountOf(p: string): Promise<string | null> {
    let cur = path.posix.resolve(p);
    let dev: number | bigint;
    for (;;) {
      try {
        dev = (await this.stat(cur)).dev;
        break;
      } catch {
        const up = path.posix.dirname(cur);
        if (up === cur) return null;
        cur = up;
      }
    }
    for (;;) {
      const up = path.posix.dirname(cur);
      if (up === cur) return cur;
      try {
        if ((await this.stat(up)).dev !== dev) return cur;
      } catch {
        return cur;
      }
      cur = up;
    }
  }

  // ── seams ──

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  private systemPaths(): string[] {
    return (this.deps.systemPaths ?? defaultSystemPaths)();
  }

  private statfs(mount: string): Promise<StatfsLike> {
    return this.deps.statfs ? this.deps.statfs(mount) : fs.statfs(mount);
  }

  private stat(p: string): Promise<{ dev: number | bigint }> {
    return this.deps.stat ? this.deps.stat(p) : fs.stat(p);
  }

  private realpath(p: string): Promise<string> {
    return this.deps.realpath ? this.deps.realpath(p) : fs.realpath(p);
  }

  private async readThresholds(): Promise<Thresholds> {
    if (this.deps.readThresholds) return this.deps.readThresholds();
    // readPreferences never throws — an unreadable file reads as the defaults.
    return resolveDiskSpaceThresholds(await preferencesService.readPreferences());
  }

  private notify(input: DiskSpaceNotificationInput): Promise<void> {
    return this.deps.notify ? this.deps.notify(input) : notificationService.notifyDiskSpace(input);
  }
}

export const diskSpaceMonitor = new DiskSpaceMonitor();
