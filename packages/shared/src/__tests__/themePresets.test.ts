import { describe, expect, it } from 'vitest';
import {
  THEME_PRESETS,
  DEFAULT_THEME_PRESET,
  resolveThemePresetId,
} from '../constants/themePresets.js';

describe('theme preset registry (Story 56.2)', () => {
  it('has no duplicate ids', () => {
    const ids = THEME_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('each mode default exists in the registry with a matching baseMode', () => {
    for (const mode of ['light', 'dark'] as const) {
      const preset = THEME_PRESETS.find((p) => p.id === DEFAULT_THEME_PRESET[mode]);
      expect(preset?.baseMode).toBe(mode);
    }
  });

  it('swatchVars are CSS custom-property names, not color values', () => {
    for (const preset of THEME_PRESETS) {
      expect(preset.swatchVars.length).toBeGreaterThan(0);
      for (const name of preset.swatchVars) {
        expect(name).toMatch(/^--swatch-[a-z0-9-]+$/);
      }
    }
  });
});

describe('resolveThemePresetId', () => {
  it('keeps a registered id of the matching mode', () => {
    expect(resolveThemePresetId('light', 'warm-paper')).toBe('warm-paper');
    expect(resolveThemePresetId('dark', 'navy')).toBe('navy');
  });

  it('falls back to the mode default for an unknown id', () => {
    expect(resolveThemePresetId('light', 'bogus')).toBe(DEFAULT_THEME_PRESET.light);
    expect(resolveThemePresetId('dark', 'bogus')).toBe(DEFAULT_THEME_PRESET.dark);
  });

  it('falls back for empty and non-string values', () => {
    for (const raw of ['', null, undefined, 42, {}, ['navy']]) {
      expect(resolveThemePresetId('dark', raw)).toBe(DEFAULT_THEME_PRESET.dark);
    }
  });

  it('falls back when the id belongs to the other mode', () => {
    expect(resolveThemePresetId('light', 'navy')).toBe(DEFAULT_THEME_PRESET.light);
    expect(resolveThemePresetId('dark', 'warm-paper')).toBe(DEFAULT_THEME_PRESET.dark);
  });
});

describe('preset set (Story 56.3)', () => {
  const NEW_IDS = { light: ['cool-minimal', 'sage'], dark: ['oled', 'charcoal'] } as const;

  it('registers three presets per mode', () => {
    for (const mode of ['light', 'dark'] as const) {
      expect(THEME_PRESETS.filter((p) => p.baseMode === mode)).toHaveLength(3);
    }
  });

  it('keeps each new id in its own mode and falls back in the other', () => {
    for (const mode of ['light', 'dark'] as const) {
      const other = mode === 'light' ? 'dark' : 'light';
      for (const id of NEW_IDS[mode]) {
        expect(resolveThemePresetId(mode, id)).toBe(id);
        expect(resolveThemePresetId(other, id)).toBe(DEFAULT_THEME_PRESET[other]);
      }
    }
  });
});

describe('picker strings (Story 56.4)', () => {
  it('every preset has a unique description key sharing its label segment', () => {
    const keys = THEME_PRESETS.map((p) => p.descriptionKey);
    expect(new Set(keys).size).toBe(keys.length);
    for (const preset of THEME_PRESETS) {
      expect(preset.descriptionKey).toMatch(/^theme\.presetDesc\.[A-Za-z0-9]+$/);
      const labelSegment = preset.labelKey.replace(/^theme\.preset\./, '');
      expect(preset.descriptionKey).toBe(`theme.presetDesc.${labelSegment}`);
    }
  });
});
