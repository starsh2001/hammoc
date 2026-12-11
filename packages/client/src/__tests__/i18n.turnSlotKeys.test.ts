/**
 * RU-14.1 v2 #13 — the turn-slot wait's i18n keys: the hub/detail/Hami row
 * note and its hint, and the conversation banner's long text and status,
 * resolve in all six locales with the cap filled in (English fallback would
 * otherwise hide a partial locale — the diskSpaceKeys idiom).
 */

import { describe, it, expect } from 'vitest';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

const CASES: Array<{ ns: string; key: string; vars?: Record<string, string | number> }> = [
  { ns: 'common', key: 'runnerHub.detail.waitingForTurnSlot', vars: { cap: 7 } },
  { ns: 'common', key: 'runnerHub.detail.waitingForTurnSlotHint', vars: { cap: 7 } },
  { ns: 'chat', key: 'runnerLock.waitingForTurnSlot', vars: { cap: 7 } },
  { ns: 'chat', key: 'runnerLock.bannerStatus.waitingForTurnSlot' },
];

describe('turn-slot wait i18n keys (RU-14.1 v2 #13)', () => {
  it.each(LOCALES)('locale %s resolves every key, with the cap filled in', (lng) => {
    for (const { ns, key, vars } of CASES) {
      expect(i18n.exists(key, { lng, ns, fallbackLng: false }), `${lng}/${ns} ${key}`).toBe(true);
      const value = i18n.getFixedT(lng, ns)(key, vars);
      expect(value, `${lng}/${ns} ${key}`).not.toBe('');
      expect(value, `${lng}/${ns} ${key}`).not.toContain('{{');
      for (const filled of Object.values(vars ?? {})) {
        expect(value, `${lng}/${ns} ${key}`).toContain(String(filled));
      }
    }
  });

  // RU-14.1 v2 verify9 new-A — the wait knows only that this run's prompt
  // stands in line, not who holds the slots: one run's own parallel turns
  // fill the cap as well (the server test pins it). The texts name no cause.
  const OTHER_RUNS: Record<(typeof LOCALES)[number], string> = {
    en: 'other run',
    ko: '다른 실행',
    ja: '他の実行',
    'zh-CN': '其他运行',
    es: 'otras ejecuciones',
    pt: 'outras execuções',
  };
  it.each(LOCALES)('locale %s does not blame other runs for the wait', (lng) => {
    for (const { ns, key, vars } of CASES) {
      expect(i18n.getFixedT(lng, ns)(key, vars), `${lng}/${ns} ${key}`).not.toContain(OTHER_RUNS[lng]);
    }
  });
});
