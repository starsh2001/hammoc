/**
 * RU-14.1 v2 verdict #10 — readProjectFile's boundary holds for the file it
 * actually OPENS: a path swapped for a link between the boundary check and
 * the open must not read outside the project (docs/code-review/RU-14.1.verdict.v2.md).
 * The swap is injected at the host's open call — the race's exact window.
 */
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const race = vi.hoisted(() => ({ beforeOpen: null as ((target: string) => void) | null }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const hook = race.beforeOpen;
      if (hook && typeof args[0] === 'string' && args[0].endsWith('config.txt')) {
        race.beforeOpen = null;
        hook(args[0]);
      }
      return actual.openSync(...args);
    },
  };
});

const { MockScriptEngine } = await import('../mockEngine.js');
const { SessionOwnershipLedger } = await import('../sessionOwnership.js');
const { makeRunner, useTempHammocHome } = await import('./testUtils.js');

const home = useTempHammocHome();

describe('v2 #10 — the opened handle is what the boundary judges', () => {
  it('a directory swapped for an outside link right before the open is refused', { timeout: 60_000 }, async () => {
    const projectRoot = join(home(), 'proj');
    const outside = join(home(), 'outside');
    mkdirSync(join(projectRoot, 'data'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(projectRoot, 'data', 'config.txt'), 'INSIDE', 'utf8');
    writeFileSync(join(outside, 'config.txt'), 'SECRET', 'utf8');
    race.beforeOpen = () => {
      renameSync(join(projectRoot, 'data'), join(projectRoot, 'data-old'));
      symlinkSync(outside, join(projectRoot, 'data'), 'junction');
    };
    const { runner } = makeRunner('v2-read-race', new MockScriptEngine(), {
      ownershipLedger: new SessionOwnershipLedger(),
      projectRoot,
    });
    const out = await runner.start(`
      try { return await api.readProjectFile('data/config.txt'); } catch (e) { return 'refused:' + e.code; }
    `);
    expect(race.beforeOpen).toBeNull(); // the swap really ran
    expect(out.status === 'completed' ? out.value : out).toBe('refused:SCRIPT_RUNNER_PROJECT_FILE_OUTSIDE_ROOT');
  });
});
