/**
 * Server locale key parity (RU-13.6 v2 #11, #14): every en server key exists in the other five
 * languages (a missing key answers in English), and keys the code reads with only an English
 * defaultValue exist in the locale files.
 */

import { describe, it, expect } from 'vitest';
import i18next from '../i18n.js';

const LOCALES = ['ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

function keys(obj: unknown, prefix = ''): string[] {
  return Object.entries(obj as Record<string, unknown>).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') return keys(value, path);
    return [path.replace(/_(zero|one|two|few|many|other)$/, '')];
  });
}

describe('server locale key parity with en', () => {
  const reference = keys(i18next.getResourceBundle('en', 'server'));

  it.each(LOCALES)('%s has every en server key', (lng) => {
    const own = new Set(keys(i18next.getResourceBundle(lng, 'server')));
    expect(reference.filter((k) => !own.has(k))).toEqual([]);
  });

  it.each([
    'session.error.cleanupError',
    'session.error.exportError',
    'session.error.notFound',
    'ws.error.resumeSessionAtRequiresResume',
  ])('en carries %s (was a code-only defaultValue)', (key) => {
    expect(i18next.exists(key, { lng: 'en', ns: 'server', fallbackLng: false })).toBe(true);
  });
});

// RU-13.6 verify20 new-C (#33): every harness controller maps HARNESS_FORBIDDEN to this one key,
// whatever the cause (unacknowledged secret, plugin entry, rename, Codex trust, OS access
// denial) — the message must not assert a read-only environment.
describe('harness forbidden message names no single cause', () => {
  const READ_ONLY = /read-only|solo lectura|somente leitura|読み取り専用|只读|읽기 전용/i;

  it.each(['en', ...LOCALES])('%s', (lng) => {
    expect(i18next.getResource(lng, 'server', 'harness.error.forbidden')).not.toMatch(READ_ONLY);
  });
});

// RU-13.6 verify7 #22: the block fires when git does not ignore the file (an untracked file, or
// a folder that is not a git repository, included) — the reason must not say "tracked by git".
describe('secret-on-shared guidance gives the rule the block enforces', () => {
  const TRACKED: Record<string, RegExp> = {
    en: /tracked/i,
    ko: /추적/,
    ja: /追跡/,
    'zh-CN': /跟踪/,
    es: /rastrea/i,
    pt: /rastread/i,
  };

  it.each(Object.keys(TRACKED))('%s', (lng) => {
    const text = i18next.getResource(lng, 'server', 'harness.error.secretOnShared') as string;
    expect(text).toContain('*.local.*');
    expect(text).not.toMatch(TRACKED[lng]);
  });
});
