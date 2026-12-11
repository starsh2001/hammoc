/**
 * Backup NAS-destination i18n key parity (Story BS-23, AC22)
 *
 * The runtime silently falls back to English for a missing key (`fallbackLng: 'en'` —
 * src/i18n.ts), so a locale that misses part of the new destination/connector surface still
 * renders a working screen and the gap is invisible to eyeball QA. Every key the screen
 * consumes must resolve in ALL SIX locales, and the `backup.destination` / `backup.connector`
 * subtrees must carry the exact same key set (the BS-22 attachmentStorage idiom).
 */

import { describe, it, expect } from 'vitest';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

// Keys consumed by BackupSettingsSection.tsx (BS-23 additions) and BackupCapacitySection.tsx.
const BACKUP_NAS_KEYS = [
  'backup.destination.local',
  'backup.destination.localHint',
  'backup.destination.s3',
  'backup.destination.s3Hint',
  'backup.destination.nas',
  'backup.destination.nasHint',
  'backup.destination.endpointPlaceholder',
  'backup.destination.endpointHint',
  'backup.destination.regionPlaceholder',
  'backup.destination.regionHint',
  'backup.destination.bucketPlaceholder',
  'backup.destination.bucketHint',
  'backup.destination.prefixPlaceholder',
  'backup.destination.prefixHint',
  'backup.destination.accessKeyIdPlaceholder',
  'backup.destination.secretAccessKeyPlaceholder',
  'backup.destination.accessKeyHint',
  'backup.destination.nasProtocol',
  'backup.destination.nasProtocols.ftp',
  'backup.destination.nasProtocols.sftp',
  'backup.destination.nasProtocols.webdav',
  'backup.destination.nasProtocolHint',
  'backup.destination.nasAddress',
  'backup.destination.nasAddressPlaceholder',
  'backup.destination.nasUrl',
  'backup.destination.nasUrlPlaceholder',
  'backup.destination.nasPort',
  'backup.destination.nasPortHint',
  'backup.destination.nasUser',
  'backup.destination.nasUserPlaceholder',
  'backup.destination.nasUserHint',
  'backup.destination.nasPassword',
  'backup.destination.nasPasswordPlaceholder',
  'backup.destination.nasPasswordHint',
  'backup.destination.nasPath',
  'backup.destination.nasPathPlaceholder',
  'backup.destination.nasPathHint',
  'backup.destination.nasFtpPlaintext',
  'backup.connector.title',
  'backup.connector.missing',
  'backup.connector.install',
  'backup.connector.installing',
  'backup.connector.installed',
  'backup.appendOnly.noGuaranteeTitle',
  'backup.appendOnly.noGuaranteeBody',
  'backup.verify.connectorMissing',
  'backup.run.blocked.connectorMissing',
  'backup.capacity.maintenance.step.envNas',
  // RU-13.5 v2 #15: the action-neutral line for an unknown cause (capacity · run · restore).
  'backup.unknownFailure',
];

/** Flatten a nested resource object into dot-joined leaf keys. */
function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') {
      return leafKeys(value as Record<string, unknown>, path);
    }
    return [path];
  });
}

describe('backup NAS destination i18n key surface (BS-23)', () => {
  describe.each(LOCALES)('locale: %s', (lng) => {
    it('resolves every new backup key to a non-empty string', () => {
      const t = i18n.getFixedT(lng, 'settings');
      for (const key of BACKUP_NAS_KEYS) {
        const value = t(key);
        expect(typeof value, `${lng}/settings ${key}`).toBe('string');
        expect(value, `${lng}/settings ${key}`).not.toBe('');
        expect(value, `${lng}/settings ${key}`).not.toBe(key);
      }
    });
  });

  // The fallback to English hides a missing key from the resolve check above, so the
  // RU-13.5 v2 #15 line is looked up in each locale's own resource.
  it.each(LOCALES)('%s carries its own backup.unknownFailure line', (lng) => {
    const value = i18n.getResource(lng, 'settings', 'backup.unknownFailure');
    expect(typeof value).toBe('string');
    expect(value).not.toBe('');
  });

  it.each(['backup.destination', 'backup.connector', 'backup.appendOnly'])(
    'keeps all six locales carrying the SAME %s key set',
    (subtree) => {
      const keysOf = (lng: string) =>
        leafKeys(i18n.getResource(lng, 'settings', subtree) as Record<string, unknown>).sort();
      const reference = keysOf('en');
      expect(reference.length).toBeGreaterThan(0);
      for (const lng of LOCALES) {
        expect(keysOf(lng), `locale ${lng} diverges from en`).toEqual(reference);
      }
    },
  );
});
