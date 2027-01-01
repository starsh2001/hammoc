import { describe, it, expect, afterEach } from 'vitest';
import { systemHealthMonitor } from '../systemHealthMonitor.js';

describe('systemHealthMonitor', () => {
  afterEach(() => {
    systemHealthMonitor.stop(); // also forgets the stalls kept
  });

  it('describe() returns a one-line health picture before and after start', () => {
    // Before start: histogram idle, still must not throw (diagnostic call sites
    // run regardless of monitor state).
    expect(systemHealthMonitor.describe()).toMatch(/^health\[/);

    systemHealthMonitor.start();
    const line = systemHealthMonitor.describe();
    expect(line).toContain('currentLoopMax=');
    expect(line).toMatch(/ms\]$/);
  });

  it('start() is idempotent and stop() cleans up without throwing', () => {
    systemHealthMonitor.start();
    systemHealthMonitor.start();
    systemHealthMonitor.stop();
    systemHealthMonitor.stop();
  });

  describe('stall tick (Story 66.3)', () => {
    type Stall = { from: number; to: number };
    const monitor = systemHealthMonitor as unknown as { stallTimer: NodeJS.Timeout | null; noteStall(stall: Stall): void };

    function block(ms: number): void {
      const until = performance.now() + ms;
      while (performance.now() < until) {
        // busy
      }
    }

    it('the tick does not hold the process; stop() ends it, and a stopped monitor counts no stall', () => {
      systemHealthMonitor.start();
      expect(monitor.stallTimer).not.toBeNull();
      expect(monitor.stallTimer!.hasRef()).toBe(false);

      systemHealthMonitor.stop();
      expect(monitor.stallTimer).toBeNull();
      const from = performance.now();
      block(250);
      expect(systemHealthMonitor.stallsBetween(from, performance.now())).toEqual({ ms: 0, count: 0 });
    });

    it('a stall still going on when asked is counted: the tick overdue now', () => {
      systemHealthMonitor.start();
      const from = performance.now();
      block(300);
      const { ms, count } = systemHealthMonitor.stallsBetween(from, performance.now());
      expect(count).toBe(1);
      expect(ms).toBeGreaterThan(100);
    });

    it('only the part of a stall inside the stretch asked about is counted', () => {
      monitor.noteStall({ from: 100, to: 200 });
      monitor.noteStall({ from: 300, to: 340 });
      expect(systemHealthMonitor.stallsBetween(150, 320)).toEqual({ ms: 70, count: 2 });
      expect(systemHealthMonitor.stallsBetween(200, 300)).toEqual({ ms: 0, count: 0 });
    });

    it('the stalls kept are a ring: at most 1,000, none from five minutes before the newest', () => {
      for (let i = 0; i < 1500; i++) monitor.noteStall({ from: i * 10, to: i * 10 + 5 });
      expect(systemHealthMonitor.stallsBetween(0, 1e9).count).toBe(1000);
      expect(systemHealthMonitor.stallsBetween(0, 5000).count).toBe(0); // the oldest went first

      monitor.noteStall({ from: 400_000, to: 400_005 });
      expect(systemHealthMonitor.stallsBetween(0, 1e9)).toEqual({ ms: 5, count: 1 });
    });
  });
});
