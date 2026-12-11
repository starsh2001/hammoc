/**
 * Backup setup assistant i18n keys (Story BS-39, AC23): the settings chip and the chat input
 * card resolve in all six locales with their values filled in, and both subtrees carry the
 * same key set everywhere (English fallback would otherwise hide a partial locale).
 *
 * The card's progress messages are what the conversation receives, so they are also pinned
 * to carry no value besides the fixed reason enum.
 */

import { describe, it, expect } from 'vitest';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

const CASES: Array<{ ns: string; key: string; vars?: Record<string, string> }> = [
  { ns: 'settings', key: 'backup.assistant.title', vars: { name: 'Hami' } },
  { ns: 'settings', key: 'backup.assistant.subtitle' },
  { ns: 'settings', key: 'backup.assistant.hamiOff', vars: { name: 'Hami' } },
  { ns: 'settings', key: 'backup.assistant.hamiOffLink' },
  { ns: 'settings', key: 'backup.assistant.toolsOffLink', vars: { name: 'Hami' } },
  { ns: 'chat', key: 'backupSetupCard.storage.title' },
  { ns: 'chat', key: 'backupSetupCard.storage.nasTarget', vars: { user: 'alice', address: 'nas.local' } },
  { ns: 'chat', key: 'backupSetupCard.storage.s3Target', vars: { bucket: 'bk', endpoint: 'https://s3.test' } },
  { ns: 'chat', key: 'backupSetupCard.storage.failed', vars: { reason: 'REASON' } },
  { ns: 'chat', key: 'backupSetupCard.password.copy', vars: { label: 'LABEL' } },
  { ns: 'chat', key: 'backupSetupCard.message.credentialsFailed', vars: { reason: 'credentials-rejected' } },
];

function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') return leafKeys(value as Record<string, unknown>, path);
    return [path];
  });
}

describe('backup setup assistant i18n keys (Story BS-39)', () => {
  describe.each(LOCALES)('locale: %s', (lng) => {
    it('resolves every key, with every value it is given filled in', () => {
      for (const { ns, key, vars } of CASES) {
        const value = i18n.getFixedT(lng, ns)(key, vars);
        expect(value, `${lng}/${ns} ${key}`).not.toBe(key);
        expect(value, `${lng}/${ns} ${key}`).not.toContain('{{');
        for (const filled of Object.values(vars ?? {})) expect(value, `${lng}/${ns} ${key}`).toContain(filled);
      }
    });

    it('progress messages take no interpolation but the reason enum', () => {
      const messages = i18n.getResource(lng, 'chat', 'backupSetupCard.message') as Record<string, string>;
      for (const [name, text] of Object.entries(messages)) {
        const vars = text.match(/\{\{\s*(\w+)\s*\}\}/g) ?? [];
        expect(vars, `${lng} ${name}`).toEqual(name === 'credentialsFailed' ? ['{{reason}}'] : []);
      }
    });
  });

  it('keeps all six locales carrying the same chip and card key sets', () => {
    for (const [ns, subtree] of [['settings', 'backup.assistant'], ['chat', 'backupSetupCard']] as const) {
      const keysOf = (lng: string) => leafKeys(i18n.getResource(lng, ns, subtree) as Record<string, unknown>).sort();
      const reference = keysOf('en');
      expect(reference.length).toBeGreaterThan(0);
      for (const lng of LOCALES) expect(keysOf(lng), `${lng}/${ns} ${subtree}`).toEqual(reference);
    }
  });
});
