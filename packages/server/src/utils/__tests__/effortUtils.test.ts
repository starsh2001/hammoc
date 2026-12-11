/**
 * Effort Utilities Tests
 */

import { describe, it, expect } from 'vitest';
import { clampEffortForModel, supportsAdaptiveThinking } from '../effortUtils.js';

describe('clampEffortForModel', () => {
  describe('undefined / empty inputs', () => {
    it('returns undefined when effort is undefined', () => {
      expect(clampEffortForModel(undefined, 'sonnet-4-6')).toBeUndefined();
    });

    it('returns the effort unchanged when model is undefined (cannot clamp without capability info)', () => {
      expect(clampEffortForModel('high', undefined)).toBe('high');
    });

    // No model = the engine's own default (current-gen, full effort range) —
    // clamping here silently downgraded max/xhigh on every model-less send.
    it('keeps max when model is undefined (engine default model supports it)', () => {
      expect(clampEffortForModel('max', undefined)).toBe('max');
    });

    it('keeps xhigh when model is undefined (engine default model supports it)', () => {
      expect(clampEffortForModel('xhigh', undefined)).toBe('xhigh');
    });

    it('keeps max when model is empty string (chain items may carry model: "")', () => {
      expect(clampEffortForModel('max', '')).toBe('max');
    });
  });

  describe('passthrough levels (none/low/medium/high)', () => {
    it.each(['none', 'low', 'medium', 'high'] as const)('passes %s through regardless of model', (effort) => {
      expect(clampEffortForModel(effort, 'haiku')).toBe(effort);
      expect(clampEffortForModel(effort, 'opus')).toBe(effort);
      expect(clampEffortForModel(effort, 'some-unknown-model')).toBe(effort);
    });
  });

  describe('max effort capability matrix', () => {
    it.each([
      'opus',
      'sonnet',
      'claude-opus-5-5',
      'claude-opus-5-5[1m]',
      'claude-opus-5',
      'claude-opus-5[1m]',
      'claude-opus-4-6',
      'claude-opus-4-7',
      'claude-opus-4-8',
      'claude-sonnet-4-6',
      'claude-opus-4-6-20250914',
      'claude-opus-4-8[1m]',
      'claude-sonnet-4-6[1m]',
      'claude-sonnet-5',
      'claude-sonnet-5[1m]',
      'claude-fable-5',
      'claude-fable-5[1m]',
      'claude-haiku-5-5',
      'haiku',
    ])('keeps max for supporting model %s', (model) => {
      expect(clampEffortForModel('max', model)).toBe('max');
    });

    it.each([
      'claude-haiku-4-5',
      'claude-sonnet-4-5',
      'claude-opus-4-5',
      'gpt-4',
    ])('clamps max → high for unsupporting model %s', (model) => {
      expect(clampEffortForModel('max', model)).toBe('high');
    });
  });

  describe('xhigh effort capability matrix', () => {
    it.each([
      'opus',
      'claude-opus-5-5',
      'claude-opus-5-5[1m]',
      'claude-opus-5',
      'claude-opus-5[1m]',
      'claude-opus-4-7',
      'claude-opus-4-7[1m]',
      'claude-opus-4-8',
      'claude-opus-4-8[1m]',
      'claude-sonnet-5',
      'claude-sonnet-5[1m]',
      'claude-fable-5',
      'claude-fable-5[1m]',
      'claude-haiku-5-5',
    ])('keeps xhigh for supporting model %s', (model) => {
      expect(clampEffortForModel('xhigh', model)).toBe('xhigh');
    });

    it.each([
      'claude-sonnet-4-6',
      'claude-opus-4-6',
      'claude-haiku-4-5',
    ])('clamps xhigh → high for unsupporting model %s', (model) => {
      expect(clampEffortForModel('xhigh', model)).toBe('high');
    });

    // The bare aliases resolve to the Claude 5.x generation in the pinned engine binary
    // (opus -> claude-opus-5-5, sonnet -> claude-sonnet-5-5, haiku -> claude-haiku-5-5 since
    // the 0.3.310 engine), which supports xhigh.
    it.each(['opus', 'sonnet', 'haiku'])('keeps xhigh for the bare alias %s', (model) => {
      expect(clampEffortForModel('xhigh', model)).toBe('xhigh');
    });
  });
});

describe('supportsAdaptiveThinking', () => {
  // No model = engine default model (adaptive-capable). Returning false here
  // dropped the thinking.display opt-in → empty thinking blocks streamed on
  // every model-less send (browser Default model / queue runs without @model).
  it('returns true when model is undefined (engine default model is adaptive-capable)', () => {
    expect(supportsAdaptiveThinking(undefined)).toBe(true);
  });

  it('returns true when model is empty string', () => {
    expect(supportsAdaptiveThinking('')).toBe(true);
  });

  it.each([
    'opus',
    'sonnet',
    'claude-opus-5-5',
    'claude-opus-5',
    'claude-opus-4-6',
    'claude-opus-4-7',
    'claude-opus-4-8',
    'claude-opus-4-8[1m]',
    'claude-sonnet-4-6',
    'claude-sonnet-5',
    'claude-fable-5',
    'claude-haiku-5-5',
    'haiku',
  ])('returns true for adaptive-capable model %s', (model) => {
    expect(supportsAdaptiveThinking(model)).toBe(true);
  });

  // `haiku` is adaptive: the 0.3.310 engine resolves the alias to Haiku 5.5.
  it.each([
    'claude-haiku-4-5-20251001',
    'claude-sonnet-4-5-20250929',
    'claude-opus-4-5-20251101',
    'claude-sonnet-4-20250514',
  ])('returns false for legacy maxThinkingTokens-path model %s', (model) => {
    expect(supportsAdaptiveThinking(model)).toBe(false);
  });
});
