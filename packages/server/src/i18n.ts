/**
 * Server i18n Initialization (Epic 22 - Story 22.1)
 * Configures i18next for server-side translation with 'server' namespace.
 */

import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import i18next from 'i18next';
import { SUPPORTED_LANGUAGES } from '@hammoc/shared';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadLocale(lang: string): Record<string, unknown> {
  try {
    const filePath = path.join(__dirname, 'locales', lang, 'server.json');
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return {};
  }
}

const resources: Record<string, { server: Record<string, unknown> }> = {};
for (const lang of SUPPORTED_LANGUAGES) {
  resources[lang] = { server: loadLocale(lang) };
}

i18next.init({
  fallbackLng: 'en',
  supportedLngs: [...SUPPORTED_LANGUAGES],
  ns: ['server'],
  defaultNS: 'server',
  resources,
  // Messages go out as JSON (rendered as text by React), push payloads and
  // log lines — never as raw HTML. The one HTML sink (Telegram) escapes what
  // it inserts itself; i18next's default HTML-escaping of interpolated values
  // made API errors read `unknown parameter &quot;story&quot;` and double-
  // escaped the Telegram text.
  interpolation: { escapeValue: false },
});

export default i18next;
