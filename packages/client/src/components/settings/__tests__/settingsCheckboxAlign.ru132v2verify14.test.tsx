/**
 * RU-13.2 v2 verify13 #24 — every checkbox that carries a description sits on
 * its label's first line (items-start + mt-1), not beside the vertical middle
 * of the label + description block. Covers the two list-rendered panels.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CliModeSettingsPanel } from '../CliModeSettingsPanel';
import { DebugSettingsPanel } from '../DebugSettingsPanel';
import { usePreferencesStore } from '../../../stores/preferencesStore';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

function expectFirstLineAligned(boxes: HTMLElement[]) {
  expect(boxes.length).toBeGreaterThan(0);
  for (const box of boxes) {
    const row = box.closest('label')!;
    expect(row).toHaveClass('items-start');
    expect(row).not.toHaveClass('items-center');
    expect(box).toHaveClass('mt-1');
  }
}

describe('described checkboxes — first-line alignment (#24)', () => {
  beforeEach(() => {
    usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
  });

  it('CLI mode panel (list render)', () => {
    render(<CliModeSettingsPanel />);
    expectFirstLineAligned(screen.getAllByRole('checkbox'));
  });

  it('debug panel (session toggles + test endpoints)', () => {
    render(<DebugSettingsPanel />);
    expectFirstLineAligned(screen.getAllByRole('checkbox'));
  });
});
