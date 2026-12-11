/**
 * RU-13.2 v2 verify17 new-E — kept by verify27 (owner answer Q52 took the 44px rule back,
 * not this): the column name input keeps its ~180px intrinsic width unless it may shrink,
 * so a column row (dot, name, id, arrows, delete) overflowed a 360px phone by 13px even
 * before the touch rule. `min-w-0` lets the input give way only when the row is short of
 * room. jsdom does not lay out — the class is asserted; Z-layout I-board measures the row.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DEFAULT_BOARD_CONFIG } from '@hammoc/shared';
import { BoardConfigDialog } from '../BoardConfigDialog';

describe('BoardConfigDialog column row', () => {
  it('the column name input can shrink below its intrinsic width', () => {
    render(
      <BoardConfigDialog
        open
        config={DEFAULT_BOARD_CONFIG}
        onClose={vi.fn()}
        onSave={vi.fn(async () => {})}
        onReset={vi.fn(async () => {})}
      />,
    );
    const inputs = screen.getAllByDisplayValue(DEFAULT_BOARD_CONFIG.columns[0].label).filter((el) => el.getAttribute('type') === 'text');
    expect(inputs.length).toBeGreaterThan(0);
    for (const input of inputs) {
      expect(input).toHaveClass('flex-1');
      expect(input).toHaveClass('min-w-0');
    }
  });
});
