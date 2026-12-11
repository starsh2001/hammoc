/**
 * Disk-space warning i18n keys (2026-10-11): the banner, the runner's wait
 * note and banner status, and the settings rows resolve in all six locales
 * with their values filled in — English fallback would otherwise hide a
 * partial locale from eyeball QA (the attachmentStorageKeys idiom).
 */

import { describe, it, expect } from 'vitest';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

const CASES: Array<{ ns: string; key: string; vars?: Record<string, string | number> }> = [
  { ns: 'common', key: 'diskSpace.low.title', vars: { drive: 'Q:', free: '1.5 GB' } },
  { ns: 'common', key: 'diskSpace.low.detail', vars: { threshold: '2.0 GB' } },
  { ns: 'common', key: 'diskSpace.critical.title', vars: { drive: 'Q:', free: '120 MB' } },
  { ns: 'common', key: 'diskSpace.critical.detail', vars: { threshold: '512 MB' } },
  { ns: 'common', key: 'diskSpace.dismiss' },
  { ns: 'common', key: 'diskSpace.scaledThreshold', vars: { configured: '2.0 GB', total: '1.0 GB' } },
  { ns: 'common', key: 'runnerHub.detail.waitingForDisk', vars: { drives: 'Q:' } },
  { ns: 'common', key: 'runnerHub.detail.waitingForDiskHint', vars: { drives: 'Q:', threshold: '512 MB' } },
  { ns: 'common', key: 'runnerHub.detail.waitingForDiskHintEach', vars: { volumes: 'Q: < 256 MB, R: < 512 MB' } },
  { ns: 'chat', key: 'runnerLock.waitingForDisk', vars: { drives: 'Q:' } },
  { ns: 'chat', key: 'runnerLock.bannerStatus.waitingForDisk' },
  { ns: 'settings', key: 'global.diskSpace.title' },
  { ns: 'settings', key: 'global.diskSpace.description' },
  { ns: 'settings', key: 'global.diskSpace.warn' },
  { ns: 'settings', key: 'global.diskSpace.warnDesc', vars: { default: 7 } },
  { ns: 'settings', key: 'global.diskSpace.critical' },
  { ns: 'settings', key: 'global.diskSpace.criticalDesc', vars: { default: 0.25 } },
];

/** Flatten a nested resource object into dot-joined leaf keys. */
function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') return leafKeys(value as Record<string, unknown>, path);
    return [path];
  });
}

describe('disk-space warning i18n keys (2026-10-11)', () => {
  describe.each(LOCALES)('locale: %s', (lng) => {
    it('resolves every key, with every value it is given filled in', () => {
      for (const { ns, key, vars } of CASES) {
        const value = i18n.getFixedT(lng, ns)(key, vars);
        expect(value, `${lng}/${ns} ${key}`).not.toBe('');
        expect(value, `${lng}/${ns} ${key}`).not.toBe(key);
        expect(value, `${lng}/${ns} ${key}`).not.toContain('{{');
        for (const filled of Object.values(vars ?? {})) {
          expect(value, `${lng}/${ns} ${key}`).toContain(String(filled));
        }
      }
    });
  });

  it('keeps all six locales carrying the same banner and settings key sets', () => {
    for (const [ns, subtree] of [['common', 'diskSpace'], ['settings', 'global.diskSpace']] as const) {
      const keysOf = (lng: string) => leafKeys(i18n.getResource(lng, ns, subtree) as Record<string, unknown>).sort();
      const reference = keysOf('en');
      expect(reference.length).toBeGreaterThan(0);
      for (const lng of LOCALES) expect(keysOf(lng), `${lng}/${ns} ${subtree}`).toEqual(reference);
    }
  });
});
