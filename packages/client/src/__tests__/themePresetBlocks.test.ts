/**
 * Guards the theme preset CSS blocks against the registry (Story 56.3).
 *
 * Every non-default preset in the shared registry is applied through exactly one
 * `:root[data-theme="<id>"]` block in index.css; the per-mode defaults carry zero
 * overrides and so have no block. Blocks may restyle neutrals, the accent and the
 * graphic params, but never the status-color ramps (error/warning/success keep one
 * meaning in every preset), and never mix `.dark` into the selector (see the
 * "Theme presets" header comment in index.css for the specificity rule).
 */

import { describe, it, expect } from 'vitest';
import { THEME_PRESETS, DEFAULT_THEME_PRESET } from '@hammoc/shared';
import indexCss from '../index.css?raw';

const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** id → body of each `:root[data-theme="<id>"] { … }` block (a list, so duplicates show up). */
function presetBlocks(css: string): Array<{ id: string; body: string }> {
  return [...stripComments(css).matchAll(/:root\[data-theme="([^"]+)"\]\s*\{([^}]*)\}/g)].map((m) => ({ id: m[1], body: m[2] }));
}

/** Every rule selector that mentions data-theme. */
function dataThemeSelectors(css: string): string[] {
  return [...stripComments(css).matchAll(/([^{}]*data-theme[^{}]*)\{/g)].map((m) => m[1].trim());
}

const STATUS_RAMP = /--color-(red|amber|yellow|green|emerald|orange)-\d/;
const DEFAULT_IDS: readonly string[] = Object.values(DEFAULT_THEME_PRESET);
const GRAPHIC_PARAMS = [
  '--radius-md', '--radius-lg', '--radius-xl', '--radius-2xl',
  '--color-accent-mid', '--color-accent-alt', '--scrollbar-thumb', '--scrollbar-thumb-hover',
];

describe('theme preset blocks', () => {
  const blocks = presetBlocks(indexCss);

  it('has exactly one block per non-default preset and none for the defaults', () => {
    for (const preset of THEME_PRESETS) {
      const count = blocks.filter((b) => b.id === preset.id).length;
      expect(count, preset.id).toBe(DEFAULT_IDS.includes(preset.id) ? 0 : 1);
    }
    const unregistered = blocks.filter((b) => !THEME_PRESETS.some((p) => p.id === b.id)).map((b) => b.id);
    expect(unregistered).toEqual([]);
  });

  it('defines every registry swatch var', () => {
    const missing = THEME_PRESETS.flatMap((p) => p.swatchVars).filter((name) => !indexCss.includes(`${name}:`));
    expect(missing).toEqual([]);
  });

  it('never overrides a status-color ramp', () => {
    const offenders = blocks.filter((b) => STATUS_RAMP.test(b.body)).map((b) => b.id);
    expect(offenders).toEqual([]);
  });

  it('never mixes .dark into a preset selector', () => {
    const selectors = dataThemeSelectors(indexCss);
    expect(selectors.length).toBeGreaterThan(0);
    expect(selectors.filter((s) => s.includes('.dark'))).toEqual([]);
  });

  it('gives every non-default preset its own graphic params', () => {
    for (const { id, body } of blocks) {
      const missing = GRAPHIC_PARAMS.filter((name) => !body.includes(`${name}:`));
      expect(missing, id).toEqual([]);
    }
  });

  it('restyles the light header in every non-default light preset', () => {
    // Without it the default navy header would be left alone on the new surfaces.
    for (const preset of THEME_PRESETS.filter((p) => p.baseMode === 'light' && !DEFAULT_IDS.includes(p.id))) {
      const body = blocks.find((b) => b.id === preset.id)?.body ?? '';
      expect(body, preset.id).toContain('--color-surface-header:');
    }
  });

  it('detects the forbidden forms', () => {
    // Assembled at runtime so Tailwind's source scan never sees them whole.
    const ramp = ['--color', 'amber', '400'].join('-');
    const sample = `:root[data-theme="x"] { ${ramp}: #fff; }\n.dark:root[data-theme="y"] { --radius-lg: 0; }`;
    expect(presetBlocks(sample).filter((b) => STATUS_RAMP.test(b.body)).map((b) => b.id)).toEqual(['x']);
    expect(dataThemeSelectors(sample).filter((s) => s.includes('.dark'))).toHaveLength(1);
  });
});
