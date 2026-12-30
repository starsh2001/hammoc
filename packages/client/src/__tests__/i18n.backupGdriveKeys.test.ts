/**
 * Backup Google Drive destination i18n key parity (Story BS-50, AC17).
 *
 * The runtime falls back to English for a missing key, so each locale's OWN resource is read:
 * the `backup.gdrive` subtree must carry the same key set in all six locales, and every other
 * new key must exist in each of them.
 */

import { describe, it, expect } from 'vitest';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

const SETTINGS_KEYS = [
  'backup.destination.gdrive',
  'backup.destination.gdriveHint',
  'backup.verify.gdriveSignedOut',
  'backup.capacity.maintenance.step.envGdrive',
];

const CHAT_KEYS = [
  'backupSetupCard.gdrive.title',
  'backupSetupCard.gdrive.why',
  'backupSetupCard.gdrive.connectorMissing',
  'backupSetupCard.message.googleDriveSaved',
];

function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return value !== null && typeof value === 'object' ? leafKeys(value as Record<string, unknown>, path) : [path];
  });
}

describe('backup Google Drive destination i18n key surface (BS-50)', () => {
  it.each(LOCALES)('%s carries every new key in its own resources', (lng) => {
    for (const key of SETTINGS_KEYS) {
      const value = i18n.getResource(lng, 'settings', key);
      expect(typeof value, `${lng}/settings ${key}`).toBe('string');
      expect(value, `${lng}/settings ${key}`).not.toBe('');
    }
    for (const key of CHAT_KEYS) {
      const value = i18n.getResource(lng, 'chat', key);
      expect(typeof value, `${lng}/chat ${key}`).toBe('string');
      expect(value, `${lng}/chat ${key}`).not.toBe('');
    }
  });

  it('keeps all six locales carrying the SAME backup.gdrive key set', () => {
    const keysOf = (lng: string) => leafKeys(i18n.getResource(lng, 'settings', 'backup.gdrive') as Record<string, unknown>).sort();
    const reference = keysOf('en');
    expect(reference.length).toBeGreaterThan(10);
    for (const lng of LOCALES) expect(keysOf(lng), `locale ${lng} diverges from en`).toEqual(reference);
  });
});
