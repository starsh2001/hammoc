/**
 * RU-14.2 v2 #8 (docs/code-review/RU-14.2.verdict.v2.md): the host's gap
 * watch arms on the container's FIRST heartbeat, and the container beats only
 * once its isolate is built — a boot that never finishes used to leave the
 * instance `running` with no script line run, forever. The fork is redirected
 * to a container that takes the start message and never beats.
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const silent = fileURLToPath(new URL('./fixtures/silentContainer.cjs', import.meta.url));

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const fork = ((modulePath: string, args: readonly string[], options: import('node:child_process').ForkOptions) =>
    /containerRuntime\.(ts|js)$/.test(String(modulePath))
      ? real.fork(silent, [], { ...options, execArgv: [] })
      : real.fork(modulePath, args, options)) as typeof real.fork;
  return { ...real, fork, default: { ...real, fork } };
});

const { MockScriptEngine } = await import('../mockEngine.js');
const { SessionOwnershipLedger } = await import('../sessionOwnership.js');
const { makeRunner, useTempHammocHome } = await import('./testUtils.js');

useTempHammocHome();

describe('#8 — a container boot that never ends error-pauses at the boot deadline', () => {
  it('the instance stops instead of sitting `running` forever', { timeout: 30_000 }, async () => {
    const { runner } = makeRunner('boot-hang', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
      containerBootLimitMs: 300,
    });
    const outcome = runner.start('return 1;');
    // Pre-fix nothing ever settled the run — the race below timed out.
    const settled = await Promise.race([
      outcome,
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 10_000)),
    ]);
    expect(settled).toEqual({
      status: 'error-paused',
      reason: 'container did not finish starting within 300ms (no first heartbeat — script isolation boot hung)',
    });
    expect(runner.state).toBe('error-paused');
  });
});
