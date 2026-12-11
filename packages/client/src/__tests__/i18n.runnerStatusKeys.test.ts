/**
 * 2026-10-21 i18n keys — the overview's stopped-runs notice, Hami's runs chip,
 * page and branch: every key resolves in all six locales with its values filled
 * in, and the new subtrees carry the same key set everywhere.
 */

import { describe, it, expect } from 'vitest';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

const CASES: Array<{ key: string; vars?: Record<string, string | number> }> = [
  { key: 'overview.runnerStops.title', vars: { count: 3 } },
  { key: 'overview.runnerStops.stoppedAt', vars: { time: '3m' } },
  { key: 'overview.runnerStops.memberOf', vars: { name: 'bmad-auto #2' } },
  { key: 'overview.runnerStops.more', vars: { count: 2 } },
  { key: 'overview.runnerStops.open' },
  { key: 'dashboard.representativeRuns', vars: { count: 4 } },
  { key: 'hami.runs.title' },
  { key: 'hami.runs.empty' },
  { key: 'hami.runs.loadFailed' },
  { key: 'hami.runs.groupStopped' },
  { key: 'hami.runs.groupRunning' },
  { key: 'hami.runs.groupEnded' },
  { key: 'hami.runs.endedOmitted', vars: { count: 5 } },
  { key: 'hami.runs.stoppedAt', vars: { time: '3m' } },
  { key: 'hami.runs.startedAt', vars: { time: '3m' } },
  { key: 'hami.runs.endedAt', vars: { time: '3m' } },
  { key: 'hami.runs.memberOf', vars: { name: 'bmad-auto #2' } },
  { key: 'hami.runs.stoppedMembers', vars: { count: 2 } },
  { key: 'hami.runs.open', vars: { name: 'bmad-auto #2' } },
];

function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([key, value]) => {
    // A plural form beside its plain key (`x_one` next to `x`) is a language's own grammar, not an extra key.
    if (/_(zero|one|two|few|many)$/.test(key) && key.replace(/_[a-z]+$/, '') in obj) return [];
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') return leafKeys(value as Record<string, unknown>, path);
    return [path];
  });
}

describe('runner status i18n keys (2026-10-21)', () => {
  it.each(LOCALES)('%s resolves every key, with every value filled in', (lng) => {
    const t = i18n.getFixedT(lng, 'common');
    for (const { key, vars } of CASES) {
      const value = t(key, vars);
      expect(value, `${lng} ${key}`).not.toBe(key);
      expect(value, `${lng} ${key}`).not.toContain('{{');
      for (const filled of Object.values(vars ?? {})) expect(value, `${lng} ${key}`).toContain(String(filled));
    }
  });

  it.each(['overview.runnerStops', 'hami.runs'])('%s carries the same keys in all six locales', (path) => {
    const keysOf = (lng: string) => leafKeys(i18n.getResource(lng, 'common', path) as Record<string, unknown>).sort();
    const reference = keysOf('en');
    expect(reference.length).toBeGreaterThan(0);
    for (const lng of LOCALES) expect(keysOf(lng), lng).toEqual(reference);
  });

  it('the retired app-wide error-stop banner left no keys behind', () => {
    for (const lng of LOCALES) expect(i18n.exists('runnerErrorStop', { lng, ns: 'common' }), lng).toBe(false);
  });
});
