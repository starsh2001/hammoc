/**
 * Guards the "desktop-only element" pattern against foreign CSS injected by browser
 * extensions.
 *
 * Root cause this defends (2026-07-28): Tailwind v4 emits every utility inside
 * `@layer utilities`. Per the CSS cascade, an *unlayered* declaration always beats a
 * layered one regardless of specificity or source order — and extension content scripts
 * inject their stylesheets unlayered. DeepL v1.96.0 shipped a bare, unscoped
 * `.hidden{display:none}` in its all-sites stylesheet, which therefore overrode every
 * `md:block` / `sm:inline` in the app. Result: the brand logo, all header action buttons,
 * the overflow menu, the session-name label and the usage-bar text vanished at every
 * viewport width — while the narrow-screen substitutes stayed hidden too, so it did not
 * even look like a responsive-layout bug.
 *
 * The fix is to mark the responsive *display* utility important (`md:block!`). An
 * important declaration inside a layer outranks unlayered CSS even when the foreign rule
 * is itself `!important`. This changes nothing about in-app behaviour: that utility was
 * already winning over `hidden` at its breakpoint, and below the breakpoint it does not
 * apply at all — so the computed display value is identical in every viewport condition.
 *
 * This test fails if the unarmored `hidden <breakpoint>:<display>` combination reappears.
 */

import { describe, it, expect } from 'vitest';

// Raw source text via Vite's glob import — the client test env is jsdom, so node's fs is
// not available here (same reason the i18n guards use `?raw` imports).
const SOURCES = import.meta.glob('../**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

const BREAKPOINTS = 'sm|md|lg|xl|2xl';
const DISPLAY = 'inline-flex|inline-block|inline|block|flex|grid|table|contents|flow-root';
/** `hidden md:block` with no trailing `!` — the vulnerable form. */
const UNARMORED = new RegExp(`\\bhidden\\s+(?:${BREAKPOINTS}):(?:${DISPLAY})(?![\\w:!-])`, 'g');

/** Shipped app source only — test files and test helpers are not part of the surface. */
const isAppSource = (file: string) => !file.includes('__tests__') && !file.includes('test-utils');

describe('responsive display hardening', () => {
  it('never ships an unarmored `hidden <breakpoint>:<display>` combination', () => {
    const offenders: string[] = [];

    for (const [file, source] of Object.entries(SOURCES)) {
      if (!isAppSource(file)) continue;
      source.split('\n').forEach((line, i) => {
        for (const match of line.match(UNARMORED) ?? []) {
          offenders.push(`${file.replace('../', '')}:${i + 1}  "${match}"`);
        }
      });
    }

    expect(
      offenders,
      offenders.length
        ? `Unarmored desktop-only elements found. An extension-injected \`.hidden{display:none}\` ` +
          `would hide these at every width. Mark the responsive display utility important ` +
          `(e.g. \`hidden md:block\` -> \`hidden md:block!\`):\n  ${offenders.join('\n  ')}`
        : undefined,
    ).toEqual([]);
  });

  it('actually scans the app source', () => {
    // Without this, an empty/broken glob would make the guard above pass forever.
    const appFiles = Object.keys(SOURCES).filter(isAppSource);
    expect(appFiles.length).toBeGreaterThan(200);
    // The armored pattern must be present — proof the scan reaches the files we just fixed.
    const armored = appFiles.filter((f) => /hidden\s+(?:sm|md):(?:block|flex|inline)!/.test(SOURCES[f]));
    expect(armored.length).toBeGreaterThanOrEqual(11);
  });

  it('still finds the armored form acceptable', () => {
    // Sanity check on the detector itself: the fixed form must not be flagged, and the
    // broken form must be — otherwise the guard above could silently pass forever.
    expect('hidden md:block!'.match(UNARMORED)).toBeNull();
    expect('hidden sm:inline-flex!'.match(UNARMORED)).toBeNull();
    expect('hidden md:block'.match(UNARMORED)).toHaveLength(1);
    expect('hidden sm:inline'.match(UNARMORED)).toHaveLength(1);
    // `sm:flex-1` is a flex-grow utility, not a display utility — must not be flagged.
    expect('hidden sm:flex-1'.match(UNARMORED)).toBeNull();
  });
});
