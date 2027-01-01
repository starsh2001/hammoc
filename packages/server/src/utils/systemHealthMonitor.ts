/**
 * System health monitor — event-loop lag + CPU/memory sampling.
 *
 * Purpose (2026-09-11 incident forensics): browser sockets and the codex
 * app-server's upstream connection were observed dropping simultaneously
 * during Codex activity windows, but nothing measured WHERE the stall was —
 * the Hammoc process (blocked event loop) vs the machine (CPU/disk/network
 * saturation). This monitor separates the two:
 *
 *  - Event-loop delay says whether THIS process was blocked.
 *  - System-wide CPU (os.cpus() deltas) says whether the MACHINE was busy.
 *
 * A stall with low loop delay but high system CPU = external contention
 * (e.g. a Codex task hammering the box). High loop delay = our own code.
 *
 * Sampling is passive (one histogram + two counters every 10s, timer
 * unref'd) — safe to run always. Consumers call describe() to append the
 * latest picture to diagnostic log lines (abnormal disconnects, suppressed
 * history delivery). A 100 ms stall tick (Story 66.3) keeps the recent
 * stretches the loop stood still, for the slow-request lines
 * (utils/requestTiming.ts — stallsBetween()).
 */

import { monitorEventLoopDelay, type IntervalHistogram } from 'perf_hooks';
import os from 'os';
import { createLogger } from './logger.js';

const log = createLogger('systemHealth');

const SAMPLE_INTERVAL_MS = 10_000;
/** A single loop stall this long gets its own warn line — it means the
 *  Hammoc process itself froze, which no external load can explain away. */
const LOOP_STALL_WARN_MS = 1_000;

/**
 * The stall tick (Story 66.3): a short timer whose lateness marks when the event loop stood
 * still, so a slow request can say how much of its time overlapped a stall. The histogram
 * above cannot — it is reset every 10 s and has no times.
 */
const STALL_TICK_MS = 100;
/** A tick later than this was held up — its late part is kept as a stall. */
const STALL_LATE_MS = 100;
/** How long stalls are kept: longer than any request a slow-request line reports. */
const STALL_KEEP_MS = 5 * 60_000;
/** At most this many stalls are kept (a ring: the oldest goes first). */
const STALL_KEEP_COUNT = 1_000;

/** A stretch the event loop stood still, in `performance.now()` milliseconds. */
interface Stall {
  from: number;
  to: number;
}

interface CpuTimes {
  busy: number;
  total: number;
}

function readCpuTimes(): CpuTimes {
  let busy = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const { user, nice, sys, idle, irq } = cpu.times;
    busy += user + nice + sys + irq;
    total += user + nice + sys + idle + irq;
  }
  return { busy, total };
}

class SystemHealthMonitor {
  private histogram: IntervalHistogram = monitorEventLoopDelay({ resolution: 20 });
  private timer: NodeJS.Timeout | null = null;
  private lastCpu: CpuTimes = readCpuTimes();
  private lastProcCpu = process.cpuUsage();
  private lastSampleAt = Date.now();
  /** Human-readable summary of the last COMPLETED window. */
  private lastWindowSummary = 'no sample yet';
  private stallTimer: NodeJS.Timeout | null = null;
  /** When the running stall tick is due. */
  private stallTickDue = 0;
  /** Recent stalls, oldest first. */
  private stalls: Stall[] = [];

  start(): void {
    if (this.timer) return;
    this.histogram.enable();
    this.timer = setInterval(() => this.sample(), SAMPLE_INTERVAL_MS);
    this.timer.unref();
    this.scheduleStallTick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.stallTimer) {
      clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
    this.stalls = [];
    this.histogram.disable();
  }

  private scheduleStallTick(): void {
    this.stallTickDue = performance.now() + STALL_TICK_MS;
    this.stallTimer = setTimeout(() => {
      const now = performance.now();
      if (now - this.stallTickDue > STALL_LATE_MS) this.noteStall({ from: this.stallTickDue, to: now });
      this.scheduleStallTick();
    }, STALL_TICK_MS);
    this.stallTimer.unref();
  }

  private noteStall(stall: Stall): void {
    this.stalls.push(stall);
    const keepFrom = stall.to - STALL_KEEP_MS;
    let drop = 0;
    while (drop < this.stalls.length && (this.stalls[drop].to < keepFrom || this.stalls.length - drop > STALL_KEEP_COUNT)) drop++;
    if (drop > 0) this.stalls = this.stalls.slice(drop);
  }

  /**
   * How long, and in how many stretches, the event loop stood still between `from` and `to`
   * (`performance.now()` milliseconds) — a stall still going on at `to` (the tick overdue now)
   * included. Nothing while the monitor is not running.
   */
  stallsBetween(from: number, to: number): { ms: number; count: number } {
    let ms = 0;
    let count = 0;
    const ongoing = this.stallTimer && to - this.stallTickDue > STALL_LATE_MS ? [{ from: this.stallTickDue, to }] : [];
    for (const stall of [...this.stalls, ...ongoing]) {
      const overlap = Math.min(stall.to, to) - Math.max(stall.from, from);
      if (overlap > 0) {
        ms += overlap;
        count++;
      }
    }
    return { ms, count };
  }

  private sample(): void {
    const now = Date.now();
    const elapsedMs = now - this.lastSampleAt;

    // Event-loop delay over the window (histogram values are nanoseconds).
    const loopP50Ms = this.histogram.percentile(50) / 1e6;
    const loopMaxMs = this.histogram.max / 1e6;

    // System-wide CPU% from os.cpus() tick deltas.
    const cpu = readCpuTimes();
    const busyDelta = cpu.busy - this.lastCpu.busy;
    const totalDelta = cpu.total - this.lastCpu.total;
    const sysCpuPct = totalDelta > 0 ? Math.round((busyDelta / totalDelta) * 100) : 0;

    // This process's CPU% (single-core basis: 100% = one full core).
    const procCpu = process.cpuUsage(this.lastProcCpu);
    const procCpuPct = elapsedMs > 0
      ? Math.round(((procCpu.user + procCpu.system) / 1000 / elapsedMs) * 100)
      : 0;

    const rssMb = Math.round(process.memoryUsage.rss() / 1024 / 1024);
    const freeMemMb = Math.round(os.freemem() / 1024 / 1024);

    this.lastWindowSummary =
      `loopMax=${loopMaxMs.toFixed(0)}ms loopP50=${loopP50Ms.toFixed(1)}ms ` +
      `sysCpu=${sysCpuPct}% procCpu=${procCpuPct}% rss=${rssMb}MB freeMem=${freeMemMb}MB`;

    if (loopMaxMs >= LOOP_STALL_WARN_MS) {
      log.warn(`event-loop stall detected: ${this.lastWindowSummary} (window=${Math.round(elapsedMs / 1000)}s)`);
    }

    this.lastCpu = cpu;
    this.lastProcCpu = process.cpuUsage();
    this.lastSampleAt = now;
    this.histogram.reset();
  }

  /**
   * One-line health picture for diagnostic log lines. Combines the last
   * completed window with the loop delay accumulated in the CURRENT partial
   * window (the freshest signal at the moment something went wrong).
   */
  describe(): string {
    const currentMaxMs = this.histogram.max / 1e6;
    return `health[${this.lastWindowSummary}; currentLoopMax=${currentMaxMs.toFixed(0)}ms]`;
  }
}

export const systemHealthMonitor = new SystemHealthMonitor();
