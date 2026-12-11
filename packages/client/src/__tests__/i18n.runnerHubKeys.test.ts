/**
 * Runner hub i18n key parity (Story 54.3, Task 8.7)
 *
 * The hub/detail surface (common:runnerHub.* + the runner tab label) must
 * carry the SAME key set in all six locales, with every interpolation
 * variable of the English string present — a partial locale would otherwise
 * fall back to English and hide from eyeball QA (i18n.runnerLockKeys idiom).
 */

import { describe, it, expect } from 'vitest';
import { HAMMOC_SCRIPT_API_MEMBERS, HAMMOC_SCRIPT_HANDLE_MEMBERS } from '@hammoc/shared';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

function leaves(obj: Record<string, unknown>, prefix = ''): Array<[string, string]> {
  return Object.entries(obj).flatMap(([key, value]) => {
    // A plural form beside its plain key (`x_one` next to `x`) is a language's own grammar, not an extra key.
    if (/_(zero|one|two|few|many)$/.test(key) && key.replace(/_[a-z]+$/, '') in obj) return [];
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') return leaves(value as Record<string, unknown>, path);
    return [[path, String(value)] as [string, string]];
  });
}

const variables = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();

describe('runner hub i18n key surface (Story 54.3)', () => {
  const reference = new Map(leaves(i18n.getResource('en', 'common', 'runnerHub') as Record<string, unknown>));

  it('the English subtree is populated', () => {
    expect(reference.size).toBeGreaterThan(50);
  });

  describe.each(LOCALES)('locale: %s', (lng) => {
    it('has the same runnerHub key set as en, each non-empty with the same variables', () => {
      const own = new Map(leaves(i18n.getResource(lng, 'common', 'runnerHub') as Record<string, unknown>));
      expect([...own.keys()].sort()).toEqual([...reference.keys()].sort());
      for (const [key, en] of reference) {
        const value = own.get(key)!;
        expect(value.trim(), `${lng} runnerHub.${key}`).not.toBe('');
        expect(value, `${lng} runnerHub.${key} has damaged text`).not.toMatch(/\?{2,}/);
        expect(variables(value), `${lng} runnerHub.${key}`).toEqual(variables(en));
      }
    });

    // Story 54.5 (SM Decision 2): every member of the shared API definition
    // has a description here — a member added to the definition without one
    // fails, so the editor's reference panel never shows a raw key.
    it('describes every HammocScript API definition member', () => {
      const t = i18n.getFixedT(lng, 'common');
      const keys = [
        ...HAMMOC_SCRIPT_API_MEMBERS.map((m) => `runnerHub.editor.api.${m.name}`),
        ...HAMMOC_SCRIPT_HANDLE_MEMBERS.map((m) => `runnerHub.editor.api.handle.${m.name}`),
      ];
      for (const key of keys) {
        expect(i18n.exists(key, { lng, ns: 'common', fallbackLng: false }), `${lng} ${key}`).toBe(true);
        expect(t(key).trim(), `${lng} ${key}`).not.toBe('');
      }
    });

    it('labels the runner tab', () => {
      const label = i18n.getFixedT(lng, 'common')('tabs.runner');
      expect(label).not.toBe('tabs.runner');
      expect(label.trim()).not.toBe('');
    });
  });
});
