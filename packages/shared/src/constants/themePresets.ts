/**
 * Theme preset registry (Epic 56).
 *
 * A preset is a named bundle of CSS custom-property overrides applied through
 * `:root[data-theme="<id>"]` blocks in the client's index.css. Each mode
 * (light / dark) has its own preset slot, so a preset declares the base mode
 * it belongs to.
 *
 * NO color values live here: the CSS is the single source of every preset
 * color. `swatchVars` holds CSS custom-property NAMES only (defined as literal
 * values in index.css's "Theme presets" section) for picker previews.
 */

export type ThemePresetMode = 'light' | 'dark';

export interface ThemePresetDefinition {
  id: string;
  /** i18n key (settings namespace) for the preset's display label */
  labelKey: string;
  /** i18n key (settings namespace) for the picker card's one-line description */
  descriptionKey: string;
  baseMode: ThemePresetMode;
  /** CSS custom-property names for the preview swatch (page · surface · accent) */
  swatchVars: readonly string[];
}

export const THEME_PRESETS: readonly ThemePresetDefinition[] = [
  {
    id: 'warm-paper',
    labelKey: 'theme.preset.warmPaper',
    descriptionKey: 'theme.presetDesc.warmPaper',
    baseMode: 'light',
    swatchVars: ['--swatch-warm-paper-page', '--swatch-warm-paper-surface', '--swatch-warm-paper-accent'],
  },
  {
    id: 'cool-minimal',
    labelKey: 'theme.preset.coolMinimal',
    descriptionKey: 'theme.presetDesc.coolMinimal',
    baseMode: 'light',
    swatchVars: ['--swatch-cool-minimal-page', '--swatch-cool-minimal-surface', '--swatch-cool-minimal-accent'],
  },
  {
    id: 'sage',
    labelKey: 'theme.preset.sage',
    descriptionKey: 'theme.presetDesc.sage',
    baseMode: 'light',
    swatchVars: ['--swatch-sage-page', '--swatch-sage-surface', '--swatch-sage-accent'],
  },
  {
    id: 'navy',
    labelKey: 'theme.preset.navy',
    descriptionKey: 'theme.presetDesc.navy',
    baseMode: 'dark',
    swatchVars: ['--swatch-navy-page', '--swatch-navy-surface', '--swatch-navy-accent'],
  },
  {
    id: 'oled',
    labelKey: 'theme.preset.oled',
    descriptionKey: 'theme.presetDesc.oled',
    baseMode: 'dark',
    swatchVars: ['--swatch-oled-page', '--swatch-oled-surface', '--swatch-oled-accent'],
  },
  {
    id: 'charcoal',
    labelKey: 'theme.preset.charcoal',
    descriptionKey: 'theme.presetDesc.charcoal',
    baseMode: 'dark',
    swatchVars: ['--swatch-charcoal-page', '--swatch-charcoal-surface', '--swatch-charcoal-accent'],
  },
];

/** Per-mode default preset — both carry zero overrides (current look = default). */
export const DEFAULT_THEME_PRESET: Readonly<Record<ThemePresetMode, string>> = {
  light: 'warm-paper',
  dark: 'navy',
};

/**
 * Normalize a stored/received preset id for a mode slot: a registered id whose
 * baseMode matches is kept; anything else (unknown, corrupt, non-string, or a
 * preset of the other mode) silently falls back to that mode's default.
 */
export function resolveThemePresetId(mode: ThemePresetMode, raw: unknown): string {
  if (typeof raw === 'string') {
    const preset = THEME_PRESETS.find((p) => p.id === raw);
    if (preset && preset.baseMode === mode) return preset.id;
  }
  return DEFAULT_THEME_PRESET[mode];
}
