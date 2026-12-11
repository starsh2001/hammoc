import { describe, it, expect } from 'vitest';
import { DEFAULT_BOARD_CONFIG, validateBoardConfig } from '../board.js';

describe('validateBoardConfig', () => {
  it('accepts the default config', () => {
    expect(validateBoardConfig(DEFAULT_BOARD_CONFIG)).toEqual([]);
  });

  // RU-09.1.2 v2 #23: a hand-broken column list is reported, never thrown — the board falls
  // back to its default config instead of failing to load.
  it('reports a null or non-object column instead of throwing', () => {
    for (const bad of [null, 'Open', 3]) {
      const config = { columns: [...DEFAULT_BOARD_CONFIG.columns, bad], badgeToColumn: DEFAULT_BOARD_CONFIG.badgeToColumn };
      expect(() => validateBoardConfig(config)).not.toThrow();
      expect(validateBoardConfig(config)).not.toEqual([]);
    }
  });
});
