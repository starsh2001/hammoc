import { describe, it, expect, afterEach } from 'vitest';
import { systemHealthMonitor } from '../systemHealthMonitor.js';

describe('systemHealthMonitor', () => {
  afterEach(() => {
    systemHealthMonitor.stop();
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
});
