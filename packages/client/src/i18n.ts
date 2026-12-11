/**
 * Client i18n Initialization (Epic 22 - Story 22.1, Story BS-28)
 * Configures i18next with react-i18next and browser language detection.
 * Only English is bundled statically; the other languages are lazy chunks loaded per
 * language × namespace when that language becomes active (boot or runtime switch).
 */

import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import type { BackendModule, InitOptions, PostProcessorModule, ResourceKey } from 'i18next';
import { SUPPORTED_LANGUAGES } from '@hammoc/shared';
import { loadChunk } from './utils/chunkReload';
import { isKoreanLanguage, joinParticleAfterBracket } from './utils/koreanParticleJoin';

// EN
import enCommon from './locales/en/common.json';
import enSettings from './locales/en/settings.json';
import enBoard from './locales/en/board.json';
import enChat from './locales/en/chat.json';
import enAuth from './locales/en/auth.json';
import enNotification from './locales/en/notification.json';

// Every other language: one lazy chunk per language × namespace, fetched only for the active
// language (Story BS-28). English stays static — it is the fallback every user needs anyway,
// and having it in the entry chunk means a locale chunk that fails to load still leaves a
// readable UI.
type LocaleLoaders = Record<string, () => Promise<{ default: ResourceKey }>>;
const lazyLocales: LocaleLoaders = import.meta.glob<{ default: ResourceKey }>(['./locales/*/*.json', '!./locales/en/*.json']);

/** i18next backend over the per-language × namespace chunks (loaders injectable for tests). */
export function createLazyLocaleBackend(loaders: LocaleLoaders = lazyLocales): BackendModule {
  return {
    type: 'backend',
    init() {},
    read(lng, ns, callback) {
      const load = loaders[`./locales/${lng}/${ns}.json`];
      if (!load) {
        callback(null, {});
        return;
      }
      // A stale chunk reloads the page once (the promise then never settles); a second failure
      // reports the error, and i18next falls back to English for that language.
      loadChunk(`locale:${lng}/${ns}`, load).then(
        (mod) => callback(null, mod.default),
        (err: unknown) => callback(err instanceof Error ? err : new Error(String(err)), null),
      );
    },
  };
}

/**
 * Korean only: keeps a particle on the line of the closing bracket it follows
 * (RU-13.2 v2 verify22 #29). Runs after interpolation, so values ending in a bracket
 * are covered too. A string leaving the screen (clipboard, request body, file, a
 * message seed) skips it with `t(key, { applyPostProcessor: false })` — e.g. the
 * Hami hand-off seed (HamiUnreadList).
 */
export const KOREAN_PARTICLE_JOIN = 'koreanParticleJoin';
export const koreanParticleJoinProcessor: PostProcessorModule = {
  type: 'postProcessor',
  name: KOREAN_PARTICLE_JOIN,
  process(value, _key, options, translator) {
    const lng = (options as { lng?: string }).lng ?? (translator as { language?: string } | undefined)?.language;
    return typeof value === 'string' && isKoreanLanguage(lng) ? joinParticleAfterBracket(value) : value;
  },
};

export const i18nInitOptions: InitOptions = {
  resources: {
    en: { common: enCommon, settings: enSettings, board: enBoard, chat: enChat, auth: enAuth, notification: enNotification },
  },
  // English is bundled; the backend fills in every other language on demand.
  partialBundledLanguages: true,
  fallbackLng: 'en',
  // Force Korean in test environment (existing tests assume Korean UI)
  ...(import.meta.env?.MODE === 'test' ? { lng: 'ko' } : {}),
  supportedLngs: [...SUPPORTED_LANGUAGES],
  ns: ['common', 'settings', 'board', 'chat', 'auth', 'notification'],
  defaultNS: 'common',
  interpolation: { escapeValue: false }, // React already escapes
  postProcess: [KOREAN_PARTICLE_JOIN],
  // Off on purpose: the async load is awaited once at boot (i18nReady) and changeLanguage
  // switches only after the new language has loaded, so components never suspend on it.
  react: { useSuspense: false },
  detection: {
    order: ['localStorage', 'navigator'],
    lookupLocalStorage: 'i18nextLng',
    caches: ['localStorage'],
  },
};

// `<html lang>` follows the app language (RU-13.6 verify7 #24) — screen readers, the browser's
// translate offer, spell-check and CJK glyph choice all read it. Registered before init so the
// first resolution (boot detection) is covered as well as every later switch.
i18n.on('languageChanged', (lng) => {
  if (typeof document !== 'undefined') document.documentElement.lang = i18n.resolvedLanguage ?? lng;
});

/**
 * Resolves once the active language (plus the English fallback) is loaded — main.tsx renders
 * only after it, so every `t()` still finds its resources at render time (no Suspense needed).
 * Never rejects: a failed locale load leaves i18next on the English fallback.
 */
export const i18nReady: Promise<unknown> = i18n
  .use(LanguageDetector)
  .use(createLazyLocaleBackend())
  .use(koreanParticleJoinProcessor)
  .use(initReactI18next)
  .init(i18nInitOptions)
  .catch(() => undefined);

export default i18n;
