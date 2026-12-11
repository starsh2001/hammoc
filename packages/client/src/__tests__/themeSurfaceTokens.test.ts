/**
 * Guards the surface-token layer of the theme system (Story 56.1).
 *
 * Dark surfaces used to be arbitrary hex utilities (`dark:bg-` + `[#hex]`), which a CSS
 * variable override can never reach — so a theme preset could not restyle them. They
 * were rewritten 1:1 to `surface-*` tokens backed by `--color-surface-*` variables in
 * index.css. This test fails if an arbitrary hex utility comes back, or if a token the
 * classes rely on loses its definition.
 */

import { describe, it, expect } from 'vitest';
import indexCss from '../index.css?raw';

// Raw source text via Vite's glob import — the client test env is jsdom, so node's fs is
// not available here (same idiom as responsiveDisplayHardening.test.ts).
const SOURCES = import.meta.glob('../**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

/** Arbitrary hex utility — `bg-` / `dark:border-` followed by `[#hex]` (optionally `/50`), ... */
const ARBITRARY_HEX = /-\[#[0-9a-f]{3,8}\]/gi;

/** Deliberate exceptions. Every entry must still occur in its file, or the test fails. */
const ALLOWED: ReadonlyArray<{ file: string; value: string; reason: string }> = [
  {
    file: 'components/representative/HamiAvatar.tsx',
    value: '-[#070b1d]',
    reason: "Hami's tile is the face picture's own navy ground (hami-avatar.webp) — a preset repainting it would split the tile from the picture",
  },
];

/** Every surface token the class names use — each needs a `--color-surface-<name>` definition. */
const SURFACE_TOKENS = [
  'page', 'chrome', 'sunken', 'subtle', 'raised', 'hover', 'line-subtle', 'line', 'line-strong', 'header',
  'emphasis', 'inset', 'line-card', 'card', 'line-card-hover', 'line-hover', 'teal', 'well', 'hover-alt',
  'row-hover', 'field', 'palette', 'tray', 'deep', 'code', 'term', 'term-bar', 'term-input', 'term-key',
] as const;

/** Shipped app source only — test files and test helpers are not part of the surface. */
const isAppSource = (file: string) => !file.includes('__tests__') && !file.includes('test-utils');

describe('theme surface tokens', () => {
  it('ships no arbitrary hex utility outside the allow list', () => {
    const offenders: string[] = [];
    const allowedHits = new Set<number>();

    for (const [file, source] of Object.entries(SOURCES)) {
      if (!isAppSource(file)) continue;
      const rel = file.replace('../', '');
      source.split('\n').forEach((line, i) => {
        for (const match of line.match(ARBITRARY_HEX) ?? []) {
          const allowIndex = ALLOWED.findIndex((a) => a.file === rel && a.value.toLowerCase() === match.toLowerCase());
          if (allowIndex >= 0) allowedHits.add(allowIndex);
          else offenders.push(`${rel}:${i + 1}  "${match}"`);
        }
      });
    }

    expect(
      offenders,
      offenders.length
        ? `Arbitrary hex utilities found — a theme preset cannot restyle these. Use a ` +
          `\`surface-*\` token (defined in index.css \`@theme\`) instead:\n  ${offenders.join('\n  ')}`
        : undefined,
    ).toEqual([]);

    const dead = ALLOWED.filter((_, i) => !allowedHits.has(i)).map((a) => `${a.file} ${a.value}`);
    expect(dead, dead.length ? `Allow-list entries no longer in the source — remove them:\n  ${dead.join('\n  ')}` : undefined).toEqual([]);
  });

  it('defines every surface token in index.css', () => {
    const missing = SURFACE_TOKENS.filter((name) => !indexCss.includes(`--color-surface-${name}:`));
    expect(missing).toEqual([]);
  });

  it('actually scans the app source and its surface classes', () => {
    // Without this, an empty/broken glob would make the guard above pass forever.
    const appFiles = Object.keys(SOURCES).filter(isAppSource);
    expect(appFiles.length).toBeGreaterThan(200);
    const tokenized = appFiles.filter((f) => /-surface-[a-z]/.test(SOURCES[f]));
    expect(tokenized.length).toBeGreaterThanOrEqual(166);
  });

  it('detects the arbitrary hex form', () => {
    // Samples are assembled at runtime: written out whole, Tailwind's source scan would
    // pick them up as class candidates and ship their rules in the production CSS.
    const open = '[';
    expect(`dark:hover:bg-${open}#253040]/60`.match(ARBITRARY_HEX)).toHaveLength(1);
    expect(`border-${open}#3A4D5E]`.match(ARBITRARY_HEX)).toHaveLength(1);
    expect('dark:hover:bg-surface-subtle/60'.match(ARBITRARY_HEX)).toBeNull();
    // Variable fallbacks are not surface utilities.
    expect('bg-[var(--accent,#3b82f6)]'.match(ARBITRARY_HEX)).toBeNull();
  });
});
