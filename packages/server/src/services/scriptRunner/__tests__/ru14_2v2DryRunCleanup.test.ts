/**
 * RU-14.2 v2 #7 (docs/code-review/RU-14.2.verdict.v2.md): deleting the dry
 * run's disposable root is cleanup — when it throws (a Windows scanner or
 * indexer holding a just-written file: EBUSY / EPERM), the finished preview
 * must still come back. The fs module is mocked so the delete of that root
 * fails every time; everything else stays real.
 */
import { describe, expect, it, vi } from 'vitest';

const failing = vi.hoisted(() => ({ roots: [] as string[] }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const rmSync: typeof real.rmSync = (target, options) => {
    if (String(target).includes('hs-dryrun-')) {
      failing.roots.push(String(target));
      throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${String(target)}'`), { code: 'EBUSY' });
    }
    return real.rmSync(target, options);
  };
  return { ...real, rmSync, default: { ...real, rmSync } };
});

const { rmSync: realRmSync } = await vi.importActual<typeof import('node:fs')>('node:fs');
const { dryRunScript } = await import('../dryRun.js');

describe('#7 — a temp root that will not delete does not turn a finished preview into an error', () => {
  it('the outcome stands; the root is left behind and logged', { timeout: 60_000 }, async () => {
    const result = await dryRunScript(`const s = await api.session(); return await s.prompt('hi');`);
    // Pre-fix the delete's EBUSY thrown from `finally` replaced this result.
    expect(result.outcome.status).toBe('completed');
    expect(failing.roots).toEqual([result.tempRoot]);
    realRmSync(result.tempRoot, { recursive: true, force: true });
  });
});
