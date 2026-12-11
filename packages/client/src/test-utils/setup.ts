import '@testing-library/jest-dom';
import { SUPPORTED_LANGUAGES } from '@hammoc/shared';
import i18n, { i18nReady } from '../i18n'; // Initialize i18n for tests (Epic 22) — forces ko via import.meta.env.MODE

// Korean is a lazy locale chunk now (Story BS-28) — let it load before any test renders.
await i18nReady;
// The six-locale key-parity tests read every language straight from the i18n store, so load
// the others too. The active language stays ko.
await i18n.loadLanguages([...SUPPORTED_LANGUAGES]);

// Mock scrollIntoView which is not supported in jsdom
Element.prototype.scrollIntoView = () => {};

// Canvas contexts are not supported in jsdom (no `canvas` package): its getContext logs a
// "Not implemented" error to the console and returns null. Return the same null quietly —
// xterm's colour helper probes a 2d context when the module is first imported, and that
// console line during collection crashes `vitest list` (RU-12.2 v2 verify34 new-A).
HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;

// Mock ResizeObserver which is not supported in jsdom
global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

// Mock window.matchMedia which is not supported in jsdom
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});
