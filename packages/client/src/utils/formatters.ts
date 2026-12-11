/**
 * Formatters - Utility functions for formatting display values
 * [Source: Story 3.2 - Task 3]
 */

import i18n from '../i18n';

/**
 * Format a date string to relative time (e.g., "2시간 전", "3일 전")
 * Uses i18n for localized time strings
 */
export function formatRelativeTime(isoDate: string): string {
  const date = new Date(isoDate);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSecs = Math.floor(diffMs / 1000);
  const diffMins = Math.floor(diffSecs / 60);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffDays > 0) return i18n.t('common:time.daysAgo', { count: diffDays });
  if (diffHours > 0) return i18n.t('common:time.hoursAgo', { count: diffHours });
  if (diffMins > 0) return i18n.t('common:time.minutesAgo', { count: diffMins });
  return i18n.t('common:time.justNow');
}

/**
 * Format project path for display (replace home directory with ~).
 *
 * Returns the whole path: shortening is the layout's job, because only the
 * layout knows the width. A fixed character cut here dropped the head of every
 * long path even with room to spare, and left the full path nowhere in the DOM
 * (RU-04.2.2 v2 verify18 #29).
 */
export function formatProjectPath(path: string): string {
  // Replace home directory with ~
  let formatted = path;

  // Unix/Mac style
  if (path.includes('/Users/')) {
    formatted = path.replace(/^\/Users\/[^/]+/, '~');
  }
  // Windows style
  else if (path.includes('C:\\Users\\')) {
    formatted = path.replace(/^C:\\Users\\[^\\]+/, '~');
  }

  return formatted;
}

/** A byte size people read — "0 B", "512 MB", "1.5 GB" (1024-based, like
 * Windows Explorer). The server's notifications format sizes the same way. */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/**
 * Dates, times and numbers in the app language the user picked — not the browser's locale
 * (RU-13.6 verify7 #25). A bare `toLocaleString()` follows the browser, so an English UI in a
 * Korean browser printed "2026. 11. 4. 오후 1:00:38" next to English text.
 */
export function appLocale(): string {
  return i18n.resolvedLanguage ?? i18n.language;
}

export function formatDateTime(value: Date | string | number, options?: Intl.DateTimeFormatOptions): string {
  return new Date(value).toLocaleString(appLocale(), options);
}

export function formatDate(value: Date | string | number, options?: Intl.DateTimeFormatOptions): string {
  return new Date(value).toLocaleDateString(appLocale(), options);
}

export function formatTime(value: Date | string | number, options?: Intl.DateTimeFormatOptions): string {
  return new Date(value).toLocaleTimeString(appLocale(), options);
}

export function formatNumber(value: number, options?: Intl.NumberFormatOptions): string {
  return value.toLocaleString(appLocale(), options);
}

/** Format a minor-unit amount ("12537" cents + exponent 2) as localized currency ("$125.37"). */
export function formatMinorCurrency(amountMinor: number, currency: string, exponent: number): string {
  // Clamp a malformed API exponent: toFixed throws outside [0,100], and that throw would happen
  // INSIDE the catch below (escaping it) — a display formatter must never crash the section.
  const safeExponent = Number.isInteger(exponent) && exponent >= 0 && exponent <= 8 ? exponent : 2;
  const amount = amountMinor / 10 ** safeExponent;
  try {
    return new Intl.NumberFormat(appLocale(), { style: 'currency', currency }).format(amount);
  } catch {
    // Unknown currency code from the API — fall back to a plain decimal with the raw code.
    return `${amount.toFixed(safeExponent)} ${currency}`;
  }
}
