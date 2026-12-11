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
 * history delivery).
 */

import { monitorEventLoopDelay, type IntervalHistogram } from 'perf_hooks';
import os from 'os';
import { createLogger } from './logger.js';

const log = createLogger('systemHealth');

const SAMPLE_INTERVAL_MS = 10_000;
/** A single loop stall this long gets its own warn line — it means the
 *  Hammoc process itself froze, which no external load can explain away. */
const LOOP_STALL_WARN_MS = 1_000;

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

  start(): void {
    if (this.timer) return;
    this.histogram.enable();
    this.timer = setInterval(() => this.sample(), SAMPLE_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.histogram.disable();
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
