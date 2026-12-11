/**
 * RU-13.2 v2 verify2 #16 — the turn assembly only carries Claude turn limits in
 * their accepted range. A stored value outside it (saved before the range was
 * checked, or restored from a backup) used to reach the SDK as is: the SDK drops
 * `maxTurns: 0`, so a cap the user meant as "stop" ran without any limit.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../preferencesService.js', () => ({ preferencesService: {} }));
vi.mock('../projectService.js', () => ({ projectService: {} }));
vi.mock('../sessionService.js', () => ({ sessionService: {} }));
vi.mock('../streamHandler.js', () => ({ resolveLedgerHoldInactivityMs: () => 1000 }));

import { claudeTurnConfig } from '../claudeTurnSettings.js';

const LEGACY_MODEL = 'claude-sonnet-4-5';

describe('claudeTurnConfig — Claude turn limits', () => {
  it('carries in-range limits', () => {
    const { options } = claudeTurnConfig({ maxTurns: 1, maxBudgetUsd: 0.01, maxThinkingTokens: 1024 }, false, LEGACY_MODEL, undefined);
    expect(options).toMatchObject({ maxTurns: 1, maxBudgetUsd: 0.01, maxThinkingTokens: 1024 });
  });

  it('drops stored values outside the range instead of passing them to the SDK', () => {
    for (const prefs of [
      { maxTurns: 0, maxBudgetUsd: 999, maxThinkingTokens: 100 },
      { maxTurns: -5, maxBudgetUsd: 0, maxThinkingTokens: 0 },
      { maxTurns: 2.5, maxBudgetUsd: 0.001, maxThinkingTokens: 2048.5 },
    ]) {
      const { options } = claudeTurnConfig(prefs, false, LEGACY_MODEL, undefined);
      expect(options.maxTurns, JSON.stringify(prefs)).toBeUndefined();
      expect(options.maxBudgetUsd, JSON.stringify(prefs)).toBeUndefined();
      expect(options.maxThinkingTokens, JSON.stringify(prefs)).toBeUndefined();
    }
  });
});
