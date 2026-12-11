/**
 * Formatters Tests
 * [Source: Story 3.2 - Task 3]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { formatBytes, formatRelativeTime, formatProjectPath, formatDateTime, formatDate, formatTime, formatNumber } from '../formatters';
import i18n from '../../i18n';

describe('formatters', () => {
  describe('formatRelativeTime', () => {
    beforeEach(() => {
      // Mock current date to 2026-02-01T12:00:00Z
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-02-01T12:00:00Z'));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should return "방금 전" for less than a minute ago', () => {
      const date = new Date('2026-02-01T11:59:30Z').toISOString();
      expect(formatRelativeTime(date)).toBe('방금 전');
    });

    it('should return minutes for less than an hour ago', () => {
      const date = new Date('2026-02-01T11:30:00Z').toISOString();
      expect(formatRelativeTime(date)).toBe('30분 전');
    });

    it('should return "1분 전" for exactly 1 minute ago', () => {
      const date = new Date('2026-02-01T11:59:00Z').toISOString();
      expect(formatRelativeTime(date)).toBe('1분 전');
    });

    it('should return hours for less than a day ago', () => {
      const date = new Date('2026-02-01T09:00:00Z').toISOString();
      expect(formatRelativeTime(date)).toBe('3시간 전');
    });

    it('should return "1시간 전" for exactly 1 hour ago', () => {
      const date = new Date('2026-02-01T11:00:00Z').toISOString();
      expect(formatRelativeTime(date)).toBe('1시간 전');
    });

    it('should return days for more than a day ago', () => {
      const date = new Date('2026-01-29T12:00:00Z').toISOString();
      expect(formatRelativeTime(date)).toBe('3일 전');
    });

    it('should return "1일 전" for exactly 1 day ago', () => {
      const date = new Date('2026-01-31T12:00:00Z').toISOString();
      expect(formatRelativeTime(date)).toBe('1일 전');
    });
  });

  describe('formatProjectPath', () => {
    it('should replace Unix home directory with ~', () => {
      expect(formatProjectPath('/Users/john/projects/my-app')).toBe('~/projects/my-app');
    });

    it('should replace Windows home directory with ~', () => {
      expect(formatProjectPath('C:\\Users\\john\\projects\\my-app')).toBe('~\\projects\\my-app');
    });

    it('should not modify paths without home directory', () => {
      expect(formatProjectPath('/opt/projects/my-app')).toBe('/opt/projects/my-app');
    });

    // RU-04.2.2 v2 verify18 #29 — shortening is the card layout's job (it
    // folds the front only when the width runs out); a fixed character cut
    // here hid the head of every long path and left it nowhere in the DOM.
    it('keeps a long path whole (no fixed-length cut)', () => {
      const longPath = '/Users/john/very/long/path/that/exceeds/the/maximum/length/allowed/for/display/in/ui';
      const result = formatProjectPath(longPath);
      expect(result).toBe('~/very/long/path/that/exceeds/the/maximum/length/allowed/for/display/in/ui');
      expect(result.startsWith('...')).toBe(false);
    });

    it('keeps two long paths that differ only near the front distinguishable', () => {
      const a = formatProjectPath('D:\\work\\client-a\\projects\\2025\\deeply\\nested\\folder\\app');
      const b = formatProjectPath('D:\\work\\client-b\\projects\\2025\\deeply\\nested\\folder\\app');
      expect(a).toBe('D:\\work\\client-a\\projects\\2025\\deeply\\nested\\folder\\app');
      expect(a).not.toBe(b);
    });

    it('should not truncate short paths', () => {
      const shortPath = '/Users/john/app';
      const result = formatProjectPath(shortPath);
      expect(result).toBe('~/app');
      expect(result.startsWith('...')).toBe(false);
    });
  });

  describe('formatBytes', () => {
    it('reads 1024-based sizes the way the server notifications write them', () => {
      expect(formatBytes(0)).toBe('0 B');
      expect(formatBytes(512 * 1024 ** 2)).toBe('512 MB');
      expect(formatBytes(1.5 * 1024 ** 3)).toBe('1.5 GB');
      expect(formatBytes(23.26 * 1024 ** 3)).toBe('23 GB');
    });
  });
});

// RU-13.6 verify7 #25: dates and numbers follow the app language, not the browser locale.
describe('app-language date and number formatting', () => {
  const at = new Date('2026-11-04T13:00:38Z');
  const utc = { timeZone: 'UTC' } as const;

  afterEach(async () => {
    await i18n.changeLanguage('ko');
  });

  it.each(['en', 'ko', 'ja', 'es'])('formats in the app language: %s', async (lng) => {
    await i18n.changeLanguage(lng);
    expect(formatDateTime(at, utc)).toBe(at.toLocaleString(lng, utc));
    expect(formatDate(at.getTime(), utc)).toBe(at.toLocaleDateString(lng, utc));
    expect(formatTime(at.toISOString(), utc)).toBe(at.toLocaleTimeString(lng, utc));
    expect(formatNumber(1234567.5)).toBe((1234567.5).toLocaleString(lng));
  });

  it('switching the app language changes the format', async () => {
    await i18n.changeLanguage('en');
    const en = formatDateTime(at, utc);
    await i18n.changeLanguage('ko');
    expect(formatDateTime(at, utc)).not.toBe(en);
  });

  /** Shipped app source — a bare `toLocale*String()` or `Intl.*Format(undefined)` follows the browser. */
  it('no app source formats a date or number without a locale', () => {
    const sources = import.meta.glob('../../**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
    const BARE = /\.toLocale(?:Date|Time)?String\(\s*(?:\)|undefined\b)|new Intl\.(?:DateTimeFormat|NumberFormat)\(\s*(?:\)|undefined\b)/;
    const offending = Object.entries(sources)
      .filter(([file]) => !file.includes('__tests__') && !file.includes('test-utils'))
      .flatMap(([file, source]) => source.split('\n').map((line, i) => [file, i + 1, line] as const))
      .filter(([, , line]) => BARE.test(line))
      .map(([file, n, line]) => `${file}:${n}: ${line.trim()}`);
    expect(Object.keys(sources).length).toBeGreaterThan(500);
    expect(offending).toEqual([]);
  });
});
