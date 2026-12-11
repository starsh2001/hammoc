/**
 * Guards the home-screen web-app meta in the entry HTML (RU-16 v2 verify9 #18).
 *
 * Chromium reads `mobile-web-app-capable` as the standard switch and treats the
 * Apple-only `apple-mobile-web-app-capable` as deprecated: a page that carries only
 * the Apple name logs a deprecation warning on every load (every route, since this
 * is a single-page app). iOS still reads the Apple name for home-screen launch, so
 * the entry HTML must carry both.
 */

import { describe, it, expect } from 'vitest';
import indexHtml from '../../index.html?raw';

function headMetaContent(name: string): string | null {
  const doc = new DOMParser().parseFromString(indexHtml, 'text/html');
  return doc.head.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? null;
}

describe('entry HTML web-app capable meta', () => {
  it('declares the standard mobile-web-app-capable name', () => {
    expect(headMetaContent('mobile-web-app-capable')).toBe('yes');
  });

  it('keeps the Apple name for iOS home-screen launch', () => {
    expect(headMetaContent('apple-mobile-web-app-capable')).toBe('yes');
  });
});
