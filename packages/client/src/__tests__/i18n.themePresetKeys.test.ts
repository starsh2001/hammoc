/**
 * Theme picker i18n key parity (Story 56.4, Task 2.2)
 *
 * The settings:theme subtree must carry the SAME key set in all six locales,
 * every registry preset must have its label and description strings, and the
 * header toggle's aria keys must survive — a second top-level "theme" object
 * in a locale file would silently drop them (last duplicate key wins).
 */

import { describe, it, expect } from 'vitest';
import { THEME_PRESETS } from '@hammoc/shared';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

function leaves(obj: Record<string, unknown>, prefix = ''): Array<[string, string]> {
  return Object.entries(obj).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') return leaves(value as Record<string, unknown>, path);
    return [[path, String(value)] as [string, string]];
  });
}

const variables = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();

describe('theme picker i18n key surface (Story 56.4)', () => {
  const reference = new Map(leaves(i18n.getResource('en', 'settings', 'theme') as Record<string, unknown>));

  describe.each(LOCALES)('locale: %s', (lng) => {
    it('has the same theme key set as en, each non-empty with the same variables', () => {
      const own = new Map(leaves(i18n.getResource(lng, 'settings', 'theme') as Record<string, unknown>));
      expect([...own.keys()].sort()).toEqual([...reference.keys()].sort());
      for (const [key, en] of reference) {
        const value = own.get(key)!;
        expect(value.trim(), `${lng} theme.${key}`).not.toBe('');
        expect(variables(value), `${lng} theme.${key}`).toEqual(variables(en));
      }
    });

    it('labels and describes every registry preset', () => {
      for (const preset of THEME_PRESETS) {
        for (const key of [preset.labelKey, preset.descriptionKey]) {
          expect(i18n.exists(key, { lng, ns: 'settings', fallbackLng: false }), `${lng} ${key}`).toBe(true);
        }
      }
    });

    it('keeps the header theme toggle aria keys', () => {
      for (const key of ['theme.lightAria', 'theme.darkAria']) {
        expect(i18n.exists(key, { lng, ns: 'settings', fallbackLng: false }), `${lng} ${key}`).toBe(true);
      }
    });
  });
});
