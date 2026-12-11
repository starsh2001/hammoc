/**
 * Story 62.2 (AC 6): the "changed outside Hammoc — apply / discard" notice resolves in all
 * six locales, and the notice subtrees carry the same key set everywhere (an English
 * fallback would otherwise hide a partial locale).
 */

import { describe, it, expect } from 'vitest';
import { PROTECTED_PROJECT_SETTINGS_KEYS } from '@hammoc/shared';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

const KEYS = [
  'externalChange.title',
  'externalChange.description',
  'externalChange.accept',
  'externalChange.discard',
  'externalChange.accepted',
  'externalChange.discarded',
  'externalChange.failed',
  'externalChange.stale',
  'externalChange.removed',
  'externalChange.on',
  'externalChange.off',
  'externalChange.field.sessionPermission',
  ...PROTECTED_PROJECT_SETTINGS_KEYS.map((k) => `externalChange.field.${k}`),
  'harness.contextBuilder.externalChange.waiting',
  'harness.contextBuilder.externalChange.state',
  'harness.contextBuilder.externalChange.files',
  'harness.contextBuilder.externalChange.commands',
  'harness.contextBuilder.externalChange.deleted',
  'harness.contextBuilder.externalChange.banner',
];

function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') return leafKeys(value as Record<string, unknown>, path);
    return [path];
  });
}

describe('external-change notice i18n keys (Story 62.2)', () => {
  describe.each(LOCALES)('locale: %s', (lng) => {
    it('resolves every key', () => {
      const t = i18n.getFixedT(lng, 'settings');
      for (const key of KEYS) expect(t(key), `${lng} ${key}`).not.toBe(key);
    });
  });

  it('keeps all six locales carrying the same key sets', () => {
    for (const subtree of ['externalChange', 'harness.contextBuilder.externalChange']) {
      const keysOf = (lng: string) => leafKeys(i18n.getResource(lng, 'settings', subtree) as Record<string, unknown>).sort();
      const reference = keysOf('en');
      expect(reference.length).toBeGreaterThan(0);
      for (const lng of LOCALES) expect(keysOf(lng), `${lng} ${subtree}`).toEqual(reference);
    }
  });
});
