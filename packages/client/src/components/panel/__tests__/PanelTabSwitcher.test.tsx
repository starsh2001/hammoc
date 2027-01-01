/**
 * PanelTabSwitcher Component Tests
 * [Source: Story 19.2 - Task 6]
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import type { RepresentativeSummary } from '@hammoc/shared';
import type { QuickPanelType } from '../../../stores/panelStore';

// Story 66.5: Hami's tab reads the summary through the shared Hami feed (the real one) and
// joins the dashboard room — only the socket and the representative API are the test's.
const { socket, api } = vi.hoisted(() => {
  const listeners = new Map<string, Set<(data?: unknown) => void>>();
  return {
    socket: {
      connected: true,
      on: vi.fn((event: string, fn: (data?: unknown) => void) => {
        listeners.set(event, (listeners.get(event) ?? new Set()).add(fn));
      }),
      off: vi.fn((event: string, fn?: (data?: unknown) => void) => {
        if (fn) listeners.get(event)?.delete(fn);
      }),
      emit: vi.fn(),
      fire: (event: string, data?: unknown) => {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(data);
      },
    },
    api: { summary: vi.fn() },
  };
});
vi.mock('../../../services/socket', () => ({ getSocket: () => socket }));
vi.mock('../../../services/api/representative', () => ({ representativeApi: api }));

// Mock content components to prevent xterm.js and socket.io import errors
vi.mock('../../SessionQuickAccessPanel', () => ({
  SessionQuickAccessPanel: () => <div data-testid="session-panel-content" />,
}));
vi.mock('../../files/QuickFileExplorer', () => ({
  QuickFileExplorer: () => <div data-testid="file-explorer-content" />,
}));
vi.mock('../../git/QuickGitPanel', () => ({
  QuickGitPanel: () => <div data-testid="git-panel-content" />,
}));
vi.mock('../../terminal/QuickTerminal', () => ({
  QuickTerminal: () => <div data-testid="terminal-panel-content" />,
}));

import { PanelTabSwitcher } from '../PanelTabSwitcher';
import { PANEL_TYPES, panelTypes } from '../QuickPanel';

describe('PanelTabSwitcher', () => {
  const defaultProps = {
    types: PANEL_TYPES,
    activePanel: 'sessions' as const,
    onSwitchPanel: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // A summary read that never answers — the tabs as they are before the summary comes.
    api.summary.mockReturnValue(new Promise(() => {}));
  });

  // TC-PTS-1: Renders 4 tab buttons (AC: 1)
  it('renders 4 tab buttons with correct test ids', () => {
    render(<PanelTabSwitcher {...defaultProps} />);

    expect(screen.getByTestId('panel-tab-sessions')).toBeInTheDocument();
    expect(screen.getByTestId('panel-tab-files')).toBeInTheDocument();
    expect(screen.getByTestId('panel-tab-git')).toBeInTheDocument();
    expect(screen.getByTestId('panel-tab-terminal')).toBeInTheDocument();
  });

  // TC-PTS-2: Each tab has role="tab" (AC: 1)
  it('renders tabs with role="tab"', () => {
    render(<PanelTabSwitcher {...defaultProps} />);

    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(4);
  });

  // TC-PTS-3: Container has role="tablist" (AC: 1)
  it('has tablist container with aria-label', () => {
    render(<PanelTabSwitcher {...defaultProps} />);

    const tablist = screen.getByRole('tablist');
    expect(tablist).toBeInTheDocument();
    expect(tablist).toHaveAttribute('aria-label', '패널 탭');
  });

  // TC-PTS-4: Active tab highlight (AC: 2)
  it('highlights active tab with aria-selected', () => {
    render(<PanelTabSwitcher {...defaultProps} activePanel="sessions" />);

    expect(screen.getByTestId('panel-tab-sessions')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('panel-tab-files')).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByTestId('panel-tab-git')).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByTestId('panel-tab-terminal')).toHaveAttribute('aria-selected', 'false');
  });

  // TC-PTS-5: Active tab changes with prop (AC: 2)
  it('highlights git tab when activePanel is git', () => {
    render(<PanelTabSwitcher {...defaultProps} activePanel="git" />);

    expect(screen.getByTestId('panel-tab-git')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('panel-tab-sessions')).toHaveAttribute('aria-selected', 'false');
  });

  // TC-PTS-6: Tab click calls onSwitchPanel (AC: 3)
  it('calls onSwitchPanel when a tab is clicked', () => {
    const onSwitchPanel = vi.fn();
    render(<PanelTabSwitcher {...defaultProps} onSwitchPanel={onSwitchPanel} />);

    fireEvent.click(screen.getByTestId('panel-tab-files'));
    expect(onSwitchPanel).toHaveBeenCalledWith('files');
  });

  // TC-PTS-7: Active tab click also calls onSwitchPanel (no-op)
  it('calls onSwitchPanel when active tab is clicked', () => {
    const onSwitchPanel = vi.fn();
    render(<PanelTabSwitcher {...defaultProps} onSwitchPanel={onSwitchPanel} activePanel="sessions" />);

    fireEvent.click(screen.getByTestId('panel-tab-sessions'));
    expect(onSwitchPanel).toHaveBeenCalledWith('sessions');
  });

  // TC-PTS-8: Terminal disabled when not accessible (AC: 5)
  it('disables terminal tab when terminalAccessible is false', () => {
    render(<PanelTabSwitcher {...defaultProps} terminalAccessible={false} />);

    const terminalTab = screen.getByTestId('panel-tab-terminal');
    expect(terminalTab).toBeDisabled();
    expect(terminalTab).toHaveAttribute('aria-disabled', 'true');
  });

  // TC-PTS-9: Disabled terminal tab click does not call onSwitchPanel (AC: 5)
  it('does not call onSwitchPanel when disabled terminal tab is clicked', () => {
    const onSwitchPanel = vi.fn();
    render(<PanelTabSwitcher {...defaultProps} onSwitchPanel={onSwitchPanel} terminalAccessible={false} />);

    fireEvent.click(screen.getByTestId('panel-tab-terminal'));
    expect(onSwitchPanel).not.toHaveBeenCalled();
  });

  // TC-PTS-10: Terminal tab enabled by default (AC: 5)
  it('enables terminal tab by default', () => {
    render(<PanelTabSwitcher {...defaultProps} />);

    const terminalTab = screen.getByTestId('panel-tab-terminal');
    expect(terminalTab).not.toBeDisabled();
  });

  // TC-PTS-11: Disabled terminal has tooltip with "(접근 불가)" (AC: 5)
  it('shows inaccessible tooltip on disabled terminal tab', () => {
    render(<PanelTabSwitcher {...defaultProps} terminalAccessible={false} />);

    const terminalTab = screen.getByTestId('panel-tab-terminal');
    expect(terminalTab).toHaveAttribute('title', '터미널 (접근 불가)');
  });

  // TC-PTS-12: ArrowRight moves to next tab (AC: 1, 2)
  it('navigates to next tab on ArrowRight', () => {
    const onSwitchPanel = vi.fn();
    render(<PanelTabSwitcher {...defaultProps} activePanel="sessions" onSwitchPanel={onSwitchPanel} />);

    const tablist = screen.getByRole('tablist');
    fireEvent.keyDown(tablist, { key: 'ArrowRight' });
    expect(onSwitchPanel).toHaveBeenCalledWith('files');
  });

  // TC-PTS-13: ArrowLeft wraps to last enabled tab (AC: 1, 2)
  it('wraps to last enabled tab on ArrowLeft from first tab', () => {
    const onSwitchPanel = vi.fn();
    render(<PanelTabSwitcher {...defaultProps} activePanel="sessions" onSwitchPanel={onSwitchPanel} />);

    const tablist = screen.getByRole('tablist');
    fireEvent.keyDown(tablist, { key: 'ArrowLeft' });
    expect(onSwitchPanel).toHaveBeenCalledWith('terminal');
  });

  // TC-PTS-14: ArrowLeft wraps to git when terminal disabled (AC: 1, 2)
  it('wraps to git on ArrowLeft from sessions when terminal disabled', () => {
    const onSwitchPanel = vi.fn();
    render(<PanelTabSwitcher {...defaultProps} activePanel="sessions" onSwitchPanel={onSwitchPanel} terminalAccessible={false} />);

    const tablist = screen.getByRole('tablist');
    fireEvent.keyDown(tablist, { key: 'ArrowLeft' });
    expect(onSwitchPanel).toHaveBeenCalledWith('git');
  });

  // TC-PTS-15: Home key moves to first tab
  it('moves to first tab on Home key', () => {
    const onSwitchPanel = vi.fn();
    render(<PanelTabSwitcher {...defaultProps} activePanel="git" onSwitchPanel={onSwitchPanel} />);

    const tablist = screen.getByRole('tablist');
    fireEvent.keyDown(tablist, { key: 'Home' });
    expect(onSwitchPanel).toHaveBeenCalledWith('sessions');
  });

  // TC-PTS-16: End key moves to last enabled tab
  it('moves to last enabled tab on End key', () => {
    const onSwitchPanel = vi.fn();
    render(<PanelTabSwitcher {...defaultProps} activePanel="sessions" onSwitchPanel={onSwitchPanel} />);

    const tablist = screen.getByRole('tablist');
    fireEvent.keyDown(tablist, { key: 'End' });
    expect(onSwitchPanel).toHaveBeenCalledWith('terminal');
  });

  // TC-PTS-17: End key moves to git when terminal disabled
  it('moves to git on End key when terminal disabled', () => {
    const onSwitchPanel = vi.fn();
    render(<PanelTabSwitcher {...defaultProps} activePanel="sessions" onSwitchPanel={onSwitchPanel} terminalAccessible={false} />);

    const tablist = screen.getByRole('tablist');
    fireEvent.keyDown(tablist, { key: 'End' });
    expect(onSwitchPanel).toHaveBeenCalledWith('git');
  });

  // TC-PTS-18: Arrow navigation skips disabled terminal tab
  it('skips disabled terminal tab during arrow navigation', () => {
    const onSwitchPanel = vi.fn();
    render(<PanelTabSwitcher {...defaultProps} activePanel="git" onSwitchPanel={onSwitchPanel} terminalAccessible={false} />);

    const tablist = screen.getByRole('tablist');
    fireEvent.keyDown(tablist, { key: 'ArrowRight' });
    expect(onSwitchPanel).toHaveBeenCalledWith('sessions');
  });

  // TC-PTS-19: tabIndex roving (AC: 1, 2)
  it('sets tabIndex=0 on active tab and tabIndex=-1 on others', () => {
    render(<PanelTabSwitcher {...defaultProps} activePanel="files" />);

    expect(screen.getByTestId('panel-tab-files')).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('panel-tab-sessions')).toHaveAttribute('tabindex', '-1');
    expect(screen.getByTestId('panel-tab-git')).toHaveAttribute('tabindex', '-1');
    expect(screen.getByTestId('panel-tab-terminal')).toHaveAttribute('tabindex', '-1');
  });

  // Story 63.5: Hami's tab — last, named by the assistant's name, in the arrow cycle.
  describe("Hami's tab (Story 63.5)", () => {
    it('panelTypes adds it only while the assistant is on', () => {
      expect(panelTypes(false)).toEqual(['sessions', 'files', 'git', 'terminal']);
      expect(panelTypes(true)).toEqual(['sessions', 'files', 'git', 'terminal', 'hami']);
    });

    it('shows five tabs, Hami last under its name', () => {
      render(<PanelTabSwitcher {...defaultProps} types={panelTypes(true)} />);
      expect(screen.getAllByRole('tab')).toHaveLength(5);
      expect(screen.getByTestId('panel-tab-hami')).toHaveAttribute('aria-label', 'Hami');
    });

    it('is in the arrow / Home / End cycle', () => {
      const onSwitchPanel = vi.fn();
      render(<PanelTabSwitcher {...defaultProps} types={panelTypes(true)} activePanel="terminal" onSwitchPanel={onSwitchPanel} />);
      const tablist = screen.getByRole('tablist');
      fireEvent.keyDown(tablist, { key: 'ArrowRight' });
      expect(onSwitchPanel).toHaveBeenLastCalledWith('hami');
      fireEvent.keyDown(tablist, { key: 'End' });
      expect(onSwitchPanel).toHaveBeenLastCalledWith('hami');
    });

    it('wraps from Hami to sessions', () => {
      const onSwitchPanel = vi.fn();
      render(<PanelTabSwitcher {...defaultProps} types={panelTypes(true)} activePanel="hami" onSwitchPanel={onSwitchPanel} />);
      fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' });
      expect(onSwitchPanel).toHaveBeenLastCalledWith('sessions');
    });
  });

  // Story 66.5: Hami's tab carries the floating button's badge (decisions + unread) and Hami's
  // unread-replies dot — from the one summary, read only while the tab is drawn.
  describe("Hami's tab badge and dot (Story 66.5)", () => {
    const summary = (over: Partial<RepresentativeSummary>): RepresentativeSummary => ({ decisions: 0, inProgress: 0, unread: 0, ...over });
    const renderWith = async (value: RepresentativeSummary, activePanel: QuickPanelType = 'sessions') => {
      api.summary.mockResolvedValue(value);
      render(<PanelTabSwitcher {...defaultProps} types={panelTypes(true)} activePanel={activePanel} />);
      await act(async () => {});
      return screen.getByTestId('panel-tab-hami');
    };

    it('nothing waiting → no badge, no dot, the name alone', async () => {
      const tab = await renderWith(summary({ hamiReplies: 0 }));
      expect(api.summary).toHaveBeenCalledTimes(1);
      expect(within(tab).queryByTestId('panel-tab-hami-badge')).not.toBeInTheDocument();
      expect(within(tab).queryByTestId('panel-tab-hami-replies')).not.toBeInTheDocument();
      expect(tab).toHaveAttribute('aria-label', 'Hami');
      expect(tab).toHaveAttribute('title', 'Hami');
    });

    it("the badge is the floating button's count — decisions + unread, 99+ past 99; the tooltip stays the name", async () => {
      const tab = await renderWith(summary({ decisions: 1, unread: 2 }));
      expect(within(tab).getByTestId('panel-tab-hami-badge')).toHaveTextContent('3');
      expect(within(tab).getByTestId('panel-tab-hami-badge')).toHaveAttribute('aria-hidden', 'true');
      expect(within(tab).queryByTestId('panel-tab-hami-replies')).not.toBeInTheDocument();
      expect(tab).toHaveAttribute('aria-label', 'Hami · 알림 3');
      expect(tab).toHaveAttribute('title', 'Hami');
      act(() => socket.fire('representative:summary', summary({ decisions: 60, unread: 40 })));
      expect(within(tab).getByTestId('panel-tab-hami-badge')).toHaveTextContent('99+');
      expect(tab).toHaveAttribute('aria-label', 'Hami · 알림 100');
    });

    it.each<QuickPanelType>(['sessions', 'hami'])("Hami's replies add the dot — with %s the active tab", async (activePanel) => {
      const tab = await renderWith(summary({ unread: 2, hamiReplies: 1 }), activePanel);
      expect(tab).toHaveAttribute('aria-selected', String(activePanel === 'hami'));
      expect(within(tab).getByTestId('panel-tab-hami-badge')).toHaveTextContent('2');
      expect(within(tab).getByTestId('panel-tab-hami-replies')).toHaveAttribute('aria-hidden', 'true');
      expect(tab).toHaveAttribute('aria-label', 'Hami · 알림 2 · 읽지 않은 Hami 답장 1개');
      expect(tab).toHaveAttribute('title', 'Hami');
    });

    it('a broadcast moves the badge and the dot together; the last reply read takes the dot away', async () => {
      const tab = await renderWith(summary({ unread: 1 }));
      expect(within(tab).queryByTestId('panel-tab-hami-replies')).not.toBeInTheDocument();
      act(() => socket.fire('representative:summary', summary({ unread: 2, hamiReplies: 1 })));
      expect(within(tab).getByTestId('panel-tab-hami-badge')).toHaveTextContent('2');
      expect(within(tab).getByTestId('panel-tab-hami-replies')).toBeInTheDocument();
      act(() => socket.fire('representative:summary', summary({ unread: 1, hamiReplies: 0 })));
      expect(within(tab).getByTestId('panel-tab-hami-badge')).toHaveTextContent('1');
      expect(within(tab).queryByTestId('panel-tab-hami-replies')).not.toBeInTheDocument();
    });

    it("reads and joins the dashboard room only while Hami's tab is drawn", async () => {
      const view = render(<PanelTabSwitcher {...defaultProps} />);
      await act(async () => {});
      expect(api.summary).not.toHaveBeenCalled();
      expect(socket.emit).not.toHaveBeenCalledWith('dashboard:subscribe');
      view.unmount();
      await renderWith(summary({}));
      expect(api.summary).toHaveBeenCalledTimes(1);
      expect(socket.emit).toHaveBeenCalledWith('dashboard:subscribe');
    });
  });
});
