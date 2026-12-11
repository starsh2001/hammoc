/**
 * RU-12.2 v2 #30 — the PC quick panel's narrowest width must fit its header row. The row
 * cannot shrink (five 36px tabs, three action buttons — 313px with padding and border),
 * so the old four-tab floor of 280 pushed the close button out of the panel. The panel
 * hands the resize handle the shared floor, and Home / drag stop there.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import { QuickPanel } from '../QuickPanel';
import { QUICK_PANEL_MIN_WIDTH } from '../../../stores/panelStore';

vi.mock('../PanelTabSwitcher', () => ({
  PanelTabSwitcher: () => <div data-testid="panel-tab-switcher" />,
}));
vi.mock('../../SessionQuickAccessPanel', () => ({
  SessionQuickAccessPanel: () => <div />,
}));
vi.mock('../../files/QuickFileExplorer', () => ({
  QuickFileExplorer: () => <div />,
}));
vi.mock('../../git/QuickGitPanel', () => ({
  QuickGitPanel: () => <div />,
}));
vi.mock('../../terminal/QuickTerminal', () => ({
  QuickTerminal: () => <div />,
}));
vi.mock('../../representative/HamiTabContent', () => ({
  HamiTabContent: () => <div />,
}));

const renderPanel = (onWidthChange = vi.fn()) => {
  Object.defineProperty(window, 'innerWidth', { value: 1440, writable: true, configurable: true });
  render(
    <QuickPanel
      activePanel="sessions"
      onSwitchPanel={vi.fn()}
      projectSlug="test-project"
      panelWidth={400}
      onWidthChange={onWidthChange}
      isMobile={false}
      panelSide="right"
      onToggleSide={vi.fn()}
      swipeFrom={null}
    />,
  );
  return onWidthChange;
};

describe('PC quick panel minimum width fits the header (RU-12.2 v2 #30)', () => {
  afterEach(() => cleanup());

  it('hands the resize handle the header-fitting floor, not the old 280', () => {
    renderPanel();
    expect(QUICK_PANEL_MIN_WIDTH).toBe(320);
    expect(screen.getByTestId('panel-resize-handle')).toHaveAttribute('aria-valuemin', '320');
  });

  it('Home on the handle shrinks the panel only to that floor', () => {
    const onWidthChange = renderPanel();
    fireEvent.keyDown(screen.getByTestId('panel-resize-handle'), { key: 'Home' });
    expect(onWidthChange).toHaveBeenCalledWith(320);
  });
});
