/**
 * Lazy locale loading (Story BS-28, AC 15–18).
 *
 * Each test builds a fresh i18next instance from the app's own backend and init options, so
 * what gets loaded is observable (the shared app instance has every language preloaded by the
 * test setup for the key-parity suites).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import i18next, { type ResourceKey } from 'i18next';
import appI18n, { createLazyLocaleBackend, i18nInitOptions, i18nReady } from '../i18n';
import { __resetChunkReloadForTests } from '../utils/chunkReload';

type Loaders = Record<string, () => Promise<{ default: ResourceKey }>>;
const NAMESPACES = ['common', 'settings', 'board', 'chat', 'auth', 'notification'];

// Real locale files behind a recording loader map
const realLoaders = import.meta.glob<{ default: ResourceKey }>(['../locales/*/*.json', '!../locales/en/*.json']);
function recordingLoaders(requested: string[], override?: (lng: string) => (() => Promise<{ default: ResourceKey }>) | undefined): Loaders {
  const loaders: Loaders = {};
  for (const [key, load] of Object.entries(realLoaders)) {
    const [, lng, ns] = key.match(/locales\/([^/]+)\/([^/]+)\.json$/)!;
    loaders[`./locales/${lng}/${ns}.json`] = () => {
      requested.push(`${lng}/${ns}`);
      return override?.(lng)?.() ?? load();
    };
  }
  return loaders;
}

// i18next's store adopts `resources` by reference and adds loaded bundles into it, so every
// instance needs its own copy holding just the bundled English.
const freshOptions = (lng: string) => ({
  ...i18nInitOptions,
  resources: { en: { ...i18nInitOptions.resources!.en } },
  lng,
  detection: undefined,
});

async function makeInstance(lng: string, loaders: Loaders) {
  const instance = i18next.createInstance();
  await instance.use(createLazyLocaleBackend(loaders)).init(freshOptions(lng));
  return instance;
}

const originalLocation = window.location;
let reloadMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  sessionStorage.clear();
  __resetChunkReloadForTests();
  reloadMock = vi.fn();
  Object.defineProperty(window, 'location', { value: { ...originalLocation, reload: reloadMock }, writable: true });
});
afterEach(() => {
  Object.defineProperty(window, 'location', { value: originalLocation, writable: true });
});

describe('lazy locale loading', () => {
  it('a Korean user loads Korean only (English is bundled)', async () => {
    const requested: string[] = [];
    const i18n = await makeInstance('ko', recordingLoaders(requested));
    expect(requested.sort()).toEqual(NAMESPACES.map((ns) => `ko/${ns}`).sort());
    expect(i18n.hasResourceBundle('ko', 'chat')).toBe(true);
    expect(i18n.hasResourceBundle('ja', 'chat')).toBe(false);
    expect(i18n.t('settings:global.theme')).toBe('테마');
  });

  it('an English user loads no locale chunk at all', async () => {
    const requested: string[] = [];
    const i18n = await makeInstance('en', recordingLoaders(requested));
    expect(requested).toEqual([]);
    expect(i18n.t('settings:global.theme')).toBe('Theme');
  });

  it('a runtime switch keeps the old language until the new one has fully loaded — no keys, no blanks', async () => {
    const i18n = await makeInstance('ko', recordingLoaders([]));
    const switching = i18n.changeLanguage('ja');
    // Mid-switch: still Korean, never the raw key or an empty string
    expect(i18n.language).toBe('ko');
    expect(i18n.t('settings:global.theme')).toBe('테마');
    await switching;
    expect(i18n.language).toBe('ja');
    expect(i18n.t('settings:global.theme')).toBe(i18n.getResource('ja', 'settings', 'global.theme'));
    expect(i18n.t('settings:global.theme')).not.toBe('settings:global.theme');
  });

  it('a stale locale chunk reloads the page once instead of rendering', async () => {
    const failing = () => () => Promise.reject(new TypeError('Failed to fetch dynamically imported module: /assets/ko-chat.js'));
    const instance = i18next.createInstance();
    let ready = false;
    void instance
      .use(createLazyLocaleBackend(recordingLoaders([], (lng) => (lng === 'ko' ? failing() : undefined))))
      .init(freshOptions('ko'))
      .then(() => (ready = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(ready).toBe(false); // the page is going away — nothing renders on half a language
  });

  it('a locale chunk still failing after the reload falls back to English — no reload loop, no error screen', async () => {
    sessionStorage.setItem('chunk-reload-attempted', JSON.stringify(NAMESPACES.map((ns) => `locale:ko/${ns}`)));
    const failing = () => () => Promise.reject(new TypeError('Failed to fetch dynamically imported module: /assets/ko-chat.js'));
    const i18n = await makeInstance('ko', recordingLoaders([], (lng) => (lng === 'ko' ? failing() : undefined)));
    expect(reloadMock).not.toHaveBeenCalled();
    expect(i18n.t('settings:global.theme')).toBe('Theme');
  });
});

// RU-13.6 verify7 #24: the document language is what screen readers, the browser's translate
// offer and CJK glyph choice read — it must follow the app language, not stay at the HTML default.
describe('document language follows the app language', () => {
  afterEach(async () => {
    await appI18n.changeLanguage('ko');
  });

  it('matches the language resolved at boot (the test environment forces ko)', async () => {
    await i18nReady;
    expect(document.documentElement.lang).toBe('ko');
  });

  it.each(['en', 'ja', 'zh-CN', 'es', 'pt'])('follows a switch to %s', async (lng) => {
    await appI18n.changeLanguage(lng);
    expect(document.documentElement.lang).toBe(lng);
  });
});
