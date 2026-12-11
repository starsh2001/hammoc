/**
 * Runner-lock i18n key parity (Story 53.3, Task 5.2)
 *
 * The runner-ownership surface keys (session-list chip title, chat banner
 * wording) must resolve in ALL SIX
 * locales with the same key set — English fallback would otherwise hide a
 * partial locale from eyeball QA (the attachmentStorageKeys idiom).
 */

import { describe, it, expect } from 'vitest';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

// Keys consumed by SessionListItem / RunnerOwnershipBanner.
const RUNNER_LOCK_KEYS = [
  'sessionListItem.runnerChipTitle',
  // The bar shows the name and the status apart (a long name truncates, the
  // status never does): the name rides `scriptName`, the statuses carry none.
  'runnerLock.scriptName',
];
const RUNNER_LOCK_STATUS_KEYS = [
  'runnerLock.driving',
  'runnerLock.holding',
  'runnerLock.userRespondingConversationOnly',
  'runnerLock.pause',
  // Story 59.3: why an interjection stops the run (the {cause} ones interpolate).
  'runnerLock.interjection.pendingDirect',
  'runnerLock.interjection.pendingQueued',
  'runnerLock.interjection.paused',
  'runnerLock.interjection.errorPaused',
  'runnerLock.interjection.heldBelow',
  // 2026-10-21: the run took up another conversation after this one.
  'runnerLock.movedOn',
  'runnerLock.bannerStatus.movedOn',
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

describe('runner-lock i18n key surface (Story 53.3)', () => {
  describe.each(LOCALES)('locale: %s', (lng) => {
    it('resolves every runner-lock key to a non-empty interpolating string', () => {
      const t = i18n.getFixedT(lng, 'chat');
      for (const key of RUNNER_LOCK_KEYS) {
        const value = t(key, { name: 'probe-name' });
        expect(typeof value, `${lng}/chat ${key}`).toBe('string');
        expect(value, `${lng}/chat ${key}`).not.toBe('');
        expect(value, `${lng}/chat ${key}`).not.toBe(key);
        expect(value, `${lng}/chat ${key} has damaged text`).not.toMatch(/\?{2,}/);
        // Every runner-lock string names the instance ({{name}} interpolation).
        expect(value, `${lng}/chat ${key}`).toContain('probe-name');
      }
      for (const key of RUNNER_LOCK_STATUS_KEYS) {
        const value = t(key);
        expect(value, `${lng}/chat ${key}`).not.toBe('');
        expect(value, `${lng}/chat ${key}`).not.toBe(key);
        expect(value, `${lng}/chat ${key} has damaged text`).not.toMatch(/\?{2,}/);
      }
    });
  });

  it('keeps all six locales carrying the SAME runnerLock key set', () => {
    const keysOf = (lng: string) =>
      leafKeys(i18n.getResource(lng, 'chat', 'runnerLock') as Record<string, unknown>).sort();
    const reference = keysOf('en');
    expect(reference.length).toBeGreaterThan(0);
    for (const lng of LOCALES) {
      expect(keysOf(lng), `locale ${lng} diverges from en`).toEqual(reference);
    }
  });
});
