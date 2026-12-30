/**
 * HeaderOverflowMenu Component Tests
 * Story 17.4 - Task 4.4
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen } from '@testing-library/react';
import { HeaderOverflowMenu } from '../HeaderOverflowMenu';

// Mock useTheme hook
vi.mock('../../hooks/useTheme', () => ({
  useTheme: () => ({
    theme: 'light',
    resolvedTheme: 'light',
    toggleTheme: vi.fn(),
  }),
}));

describe('HeaderOverflowMenu', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  const openMenu = () => {
    const btn = screen.getByRole('button', { name: '더보기 메뉴' });
    fireEvent.click(btn);
  };

  // TC-HOM-1: Shows terminal menu item when onShowTerminal is provided
  it('shows terminal menu item when onShowTerminal is provided', () => {
    const onShowTerminal = vi.fn();
    render(<HeaderOverflowMenu onShowTerminal={onShowTerminal} />);
    openMenu();

    const menuItem = screen.getByRole('menuitem', { name: /터미널/i });
    expect(menuItem).toBeDefined();
  });

  // TC-HOM-2: Calls onShowTerminal and closes menu when clicked
  it('calls onShowTerminal and closes menu when terminal item is clicked', () => {
    const onShowTerminal = vi.fn();
    render(<HeaderOverflowMenu onShowTerminal={onShowTerminal} />);
    openMenu();

    const menuItem = screen.getByRole('menuitem', { name: /터미널/i });
    fireEvent.click(menuItem);

    expect(onShowTerminal).toHaveBeenCalledTimes(1);
    // Menu should be closed (no menuitems visible)
    expect(screen.queryByRole('menuitem')).toBeNull();
  });

  // TC-HOM-3: Does not show terminal menu item when onShowTerminal is not provided
  it('does not show terminal menu item when onShowTerminal is not provided', () => {
    render(<HeaderOverflowMenu />);
    openMenu();

    const menuItems = screen.queryAllByRole('menuitem');
    const terminalItem = menuItems.find((item) => item.textContent?.includes('터미널'));
    expect(terminalItem).toBeUndefined();
  });

  // BS-21: session-scoped schedule entry (mobile path)
  it('shows the schedule item when onSchedulePrompt is provided, calls it and closes the menu', () => {
    const onSchedulePrompt = vi.fn();
    render(<HeaderOverflowMenu onSchedulePrompt={onSchedulePrompt} />);
    openMenu();

    fireEvent.click(screen.getByTestId('header-menu-schedule'));

    expect(onSchedulePrompt).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menuitem')).toBeNull();
  });

  it('does not show the schedule item when onSchedulePrompt is not provided', () => {
    render(<HeaderOverflowMenu />);
    openMenu();

    expect(screen.queryByTestId('header-menu-schedule')).toBeNull();
  });

  // Story 60.1: representative note (mobile path)
  it('shows the note item when onOpenNote is provided, calls it and closes the menu', () => {
    const onOpenNote = vi.fn();
    render(<HeaderOverflowMenu onOpenNote={onOpenNote} assistantName="Hami" />);
    openMenu();

    const item = screen.getByTestId('header-menu-representative-note');
    expect(item).toHaveTextContent('Hami 노트');
    fireEvent.click(item);

    expect(onOpenNote).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menuitem')).toBeNull();
  });

  it('does not show the note item when onOpenNote is not provided', () => {
    render(<HeaderOverflowMenu />);
    openMenu();

    expect(screen.queryByTestId('header-menu-representative-note')).toBeNull();
  });

  // Hide intermediate steps (mobile path of the header toggle)
  it('shows the hide-steps item as a checkable item, calls the handler and closes the menu', () => {
    const onToggleIntermediateSteps = vi.fn();
    render(<HeaderOverflowMenu onToggleIntermediateSteps={onToggleIntermediateSteps} />);
    openMenu();

    const item = screen.getByRole('menuitemcheckbox', { name: '중간 과정 숨기기' });
    expect(item).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(item);

    expect(onToggleIntermediateSteps).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menuitemcheckbox')).toBeNull();
  });

  it('marks the hide-steps item checked while steps are hidden', () => {
    render(<HeaderOverflowMenu onToggleIntermediateSteps={vi.fn()} intermediateStepsHidden />);
    openMenu();

    expect(screen.getByTestId('header-menu-hide-steps')).toHaveAttribute('aria-checked', 'true');
  });

  it('does not show the hide-steps item when the handler is not provided', () => {
    render(<HeaderOverflowMenu />);
    openMenu();

    expect(screen.queryByTestId('header-menu-hide-steps')).toBeNull();
  });

  // ISSUE-192: apply MCP / harness changes to the conversation's engine
  it('shows the engine items when given, calls each and closes the menu', () => {
    const onReloadMcp = vi.fn();
    const onRestartEngine = vi.fn();
    render(<HeaderOverflowMenu onReloadMcp={onReloadMcp} onRestartEngine={onRestartEngine} />);
    openMenu();
    expect(screen.getByTestId('header-menu-reload-mcp')).toHaveTextContent('MCP 다시 붙이기');
    fireEvent.click(screen.getByTestId('header-menu-reload-mcp'));
    expect(onReloadMcp).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menuitem')).toBeNull();
    openMenu();
    fireEvent.click(screen.getByTestId('header-menu-restart-engine'));
    expect(onRestartEngine).toHaveBeenCalledTimes(1);
  });

  it('does not show the engine items without their callbacks', () => {
    render(<HeaderOverflowMenu />);
    openMenu();
    expect(screen.queryByTestId('header-menu-reload-mcp')).toBeNull();
    expect(screen.queryByTestId('header-menu-restart-engine')).toBeNull();
  });
});
