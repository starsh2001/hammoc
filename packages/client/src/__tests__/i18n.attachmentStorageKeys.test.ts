/**
 * Attachment-storage i18n key parity (Story BS-22, AC21)
 *
 * The runtime silently falls back to English for a missing key
 * (`fallbackLng: 'en'` — src/i18n.ts), so a locale that misses part of the new
 * `settings.attachmentStorage` surface still renders a working screen and the
 * gap is invisible to eyeball QA. This suite is the only thing that catches it:
 * every key the panel consumes must resolve in ALL SIX locales, and the six
 * locales must carry the exact same key set (the BS-18 loginKeys idiom,
 * widened from en/ko to the full locale list because this section seeds all
 * six from birth).
 */

import { describe, it, expect } from 'vitest';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

// Keys consumed by AttachmentStoragePanel.tsx / ProjectSettingsPage.tsx.
const ATTACHMENT_STORAGE_KEYS = [
  'attachmentStorage.nav.title',
  'attachmentStorage.title',
  'attachmentStorage.subtitle',
  'attachmentStorage.noAutoCleanup',
  'attachmentStorage.fileCount',
  'attachmentStorage.totalSize',
  'attachmentStorage.refresh',
  'attachmentStorage.refreshAriaLabel',
  'attachmentStorage.sortLabel',
  'attachmentStorage.sortSize',
  'attachmentStorage.sortName',
  'attachmentStorage.sortModified',
  'attachmentStorage.empty',
  'attachmentStorage.loadError',
  'attachmentStorage.selectAll',
  'attachmentStorage.selectFileAriaLabel',
  'attachmentStorage.selectedSummary',
  'attachmentStorage.deleteSelected',
  'attachmentStorage.confirmTitle',
  'attachmentStorage.confirmMessage',
  'attachmentStorage.warnIrreversible',
  'attachmentStorage.warnSharedReferences',
  'attachmentStorage.partialFailure',
  'attachmentStorage.openAriaLabel',
  'attachmentStorage.downloadAriaLabel',
];

/** Flatten a nested resource object into dot-joined leaf keys. */
function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([key, value]) => {
    // A plural form beside its plain key (`x_one` next to `x`) is a language's own grammar, not an extra key.
    if (/_(zero|one|two|few|many)$/.test(key) && key.replace(/_[a-z]+$/, '') in obj) return [];
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') {
      return leafKeys(value as Record<string, unknown>, path);
    }
    return [path];
  });
}

describe('attachmentStorage i18n key surface (BS-22)', () => {
  describe.each(LOCALES)('locale: %s', (lng) => {
    it('resolves every AttachmentStoragePanel key to a non-empty string', () => {
      const t = i18n.getFixedT(lng, 'settings');
      for (const key of ATTACHMENT_STORAGE_KEYS) {
        const value = t(key);
        expect(typeof value, `${lng}/settings ${key}`).toBe('string');
        expect(value, `${lng}/settings ${key}`).not.toBe('');
        // No raw-key passthrough (i18next echoes the key when it can't resolve).
        expect(value, `${lng}/settings ${key}`).not.toBe(key);
      }
    });
  });

  it('keeps all six locales carrying the SAME attachmentStorage key set', () => {
    // Per-key English fallback makes a partial locale indistinguishable on
    // screen — only strict set equality across all carriers holds the line.
    const keysOf = (lng: string) =>
      leafKeys(i18n.getResource(lng, 'settings', 'attachmentStorage') as Record<string, unknown>).sort();
    const reference = keysOf('en');
    expect(reference.length).toBeGreaterThan(0);
    for (const lng of LOCALES) {
      expect(keysOf(lng), `locale ${lng} diverges from en`).toEqual(reference);
    }
  });
});
