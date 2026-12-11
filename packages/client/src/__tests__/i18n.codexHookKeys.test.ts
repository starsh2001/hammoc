/**
 * Codex hook approval i18n keys (Story BS-40, AC19): the hook panel's Codex
 * side and the overview notice resolve in all six locales with their values
 * filled in, and both subtrees carry the same key set everywhere (English
 * fallback would otherwise hide a partial locale). Plural suffixes differ by
 * language (ko/ja/zh-CN have only `_other`), so they are folded before comparing.
 */

import { describe, it, expect } from 'vitest';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

const CASES: Array<{ ns: string; key: string; vars?: Record<string, string | number> }> = [
  { ns: 'settings', key: 'harness.hook.engineSwitch.codex' },
  { ns: 'settings', key: 'harness.hook.codex.intro' },
  { ns: 'settings', key: 'harness.hook.codex.probeFailed', vars: { message: 'MSG-1' } },
  { ns: 'settings', key: 'harness.hook.codex.loadFailed', vars: { message: 'MSG-2' } },
  { ns: 'settings', key: 'harness.hook.codex.trust.untrusted' },
  { ns: 'settings', key: 'harness.hook.codex.status.modified' },
  { ns: 'settings', key: 'harness.hook.codex.card.source', vars: { source: 'project' } },
  { ns: 'settings', key: 'harness.hook.codex.card.timeout', vars: { seconds: 615 } },
  { ns: 'settings', key: 'harness.hook.codex.card.statusMessage', vars: { message: 'MSG-3' } },
  { ns: 'settings', key: 'harness.hook.codex.approveDialog.warning' },
  { ns: 'settings', key: 'harness.hook.codex.trustDialog.scope' },
  { ns: 'settings', key: 'harness.hook.codex.toast.approved' },
  { ns: 'common', key: 'overview.codexHookNotice.untrusted' },
  { ns: 'common', key: 'overview.codexHookNotice.pending', vars: { count: 1 } },
  { ns: 'common', key: 'overview.codexHookNotice.pending', vars: { count: 7 } },
  { ns: 'common', key: 'overview.codexHookNotice.review' },
];

function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') return leafKeys(value as Record<string, unknown>, path);
    return [path];
  });
}

const fold = (keys: string[]) => [...new Set(keys.map((k) => k.replace(/_(one|other)$/, '')))].sort();

describe('Codex hook approval i18n keys (Story BS-40)', () => {
  describe.each(LOCALES)('locale: %s', (lng) => {
    it('resolves every key, with every value it is given filled in', () => {
      for (const { ns, key, vars } of CASES) {
        const value = i18n.getFixedT(lng, ns)(key, vars);
        expect(value, `${lng}/${ns} ${key}`).not.toBe(key);
        expect(value, `${lng}/${ns} ${key}`).not.toContain('{{');
        for (const filled of Object.values(vars ?? {})) expect(value, `${lng}/${ns} ${key}`).toContain(String(filled));
      }
    });
  });

  it('keeps all six locales carrying the same panel and notice key sets', () => {
    for (const [ns, subtree] of [
      ['settings', 'harness.hook.codex'],
      ['settings', 'harness.hook.engineSwitch'],
      ['common', 'overview.codexHookNotice'],
    ] as const) {
      const keysOf = (lng: string) => fold(leafKeys(i18n.getResource(lng, ns, subtree) as Record<string, unknown>));
      const reference = keysOf('en');
      expect(reference.length).toBeGreaterThan(0);
      for (const lng of LOCALES) expect(keysOf(lng), `${lng}/${ns} ${subtree}`).toEqual(reference);
    }
  });
});
