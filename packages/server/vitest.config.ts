import os from 'node:os';
import { defineConfig } from 'vitest/config';

/**
 * Test-worker fan-out cap.
 *
 * Vitest defaults to (cores - 1) workers and each worker is a separate Node
 * process with its own V8 heap. On a 24-core box that is ~23 processes for a
 * suite this size — enough commit charge to overrun the machine's limit, at
 * which point workers are killed mid-run ("Worker exited unexpectedly" / fatal
 * OOM) no matter what the tests contain. Half the cores, hard-capped at 8,
 * keeps the spike bounded; the floor of 2 keeps small CI boxes parallel.
 *
 * `minWorkers` must be set alongside it: vitest defaults BOTH bounds to
 * (cores - 1), so lowering only the ceiling makes min > max and the pool
 * refuses to start (RangeError: minThreads and maxThreads must not conflict).
 * Starting at 1 also means a single-file run spawns one process, not eight.
 */
const maxWorkers = Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2)));

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    minWorkers: 1,
    maxWorkers,
    // Home sandbox — see vitest.setup.ts for why this is not optional.
    setupFiles: ['./vitest.setup.ts'],
    include: ['src/**/*.test.ts', 'src/**/*.spec.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/**',
        'dist/**',
        '**/*.d.ts',
        '**/*.config.*',
      ],
    },
  },
});
