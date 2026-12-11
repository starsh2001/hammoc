/**
 * BS-47 — the floating Hami button: calm vs. something-waiting looks, and the app-wide
 * show rules (assistant on, no file in the editor, no phone keyboard).
 * Story 63.5: the badge is decisions + unread; Alt+H (by the physical key, not while
 * typing) toggles Hami's tab on the page's surface — no new conversation; a bubble from
 * the alert store shows beside it, and pressing the bubble opens the tab.
 * 2026-10-22: pressing the button pops a menu bubble (to decide · unread · runs · talk)
 * whose rows open the tab there; with the tab open, the press closes it.
 */

import { render, screen, fireEvent, waitFor, renderHook, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RepresentativeSummary } from '@hammoc/shared';

const { summaryState } = vi.hoisted(() => ({
  summaryState: { value: undefined as RepresentativeSummary | undefined },
}));

vi.mock('../../../hooks/useRepresentativeSummary', () => ({
  useRepresentativeSummary: () => summaryState.value,
}));
vi.mock('../../../services/socket', () => ({
  getSocket: () => ({ connected: true, on: vi.fn(), off: vi.fn(), emit: vi.fn() }),
}));

import { HamiFloatingButton, useHamiFabAllowed } from '../HamiFloatingButton';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { useFileStore } from '../../../stores/fileStore';
import { useHamiAlertStore } from '../../../stores/hamiAlertStore';
import { usePanelStore } from '../../../stores/panelStore';
import { useHamiTabStore } from '../../../stores/hamiTabStore';

const renderButton = () => render(<MemoryRouter><HamiFloatingButton surface="window" /><input data-testid="field" /><div data-testid="outside" /></MemoryRouter>);
const windowOpen = () => usePanelStore.getState().hamiWindowOpen;

describe('HamiFloatingButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    summaryState.value = undefined;
    usePreferencesStore.setState({ preferences: {}, loaded: true });
    useHamiAlertStore.getState().dismiss();
    usePanelStore.setState({ activePanel: null, hamiWindowOpen: false });
    useHamiTabStore.setState({ branch: 'decisions', focusPending: false, raised: false });
  });

  it('is a calm tile with no badge while nothing waits', () => {
    summaryState.value = { decisions: 0, inProgress: 2, unread: 0 };
    renderButton();
    const button = screen.getByTestId('hami-fab');
    expect(button).not.toHaveAttribute('data-alert');
    expect(screen.queryByTestId('hami-fab-badge')).not.toBeInTheDocument();
    expect(button).toHaveAccessibleName('Hami 열기');
  });

  it('counts decisions and unread together, and says both', () => {
    summaryState.value = { decisions: 1, inProgress: 0, unread: 2 };
    renderButton();
    expect(screen.getByTestId('hami-fab')).toHaveAttribute('data-alert', 'true');
    expect(screen.getByTestId('hami-fab-badge')).toHaveTextContent('3');
    expect(screen.getByTestId('hami-fab')).toHaveAccessibleName('Hami 열기 · 선택 대기 1 · 안 읽음 2');
  });

  it.each([
    [{ decisions: 0, unread: 1 }, '1'],
    [{ decisions: 60, unread: 40 }, '99+'],
  ])('badge for %o is %s', (counts, shown) => {
    summaryState.value = { ...counts, inProgress: 0 };
    renderButton();
    expect(screen.getByTestId('hami-fab-badge')).toHaveTextContent(shown);
  });

  it('a press pops the menu with the counts; a row opens the tab on that branch', () => {
    summaryState.value = { decisions: 2, inProgress: 0, unread: 5, runs: { running: 1, paused: 0, errors: 1 } } as RepresentativeSummary;
    renderButton();
    fireEvent.click(screen.getByTestId('hami-fab'));
    expect(screen.getByTestId('hami-fab')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('hami-fab-menu-decisions')).toHaveTextContent('선택 대기2');
    expect(screen.getByTestId('hami-fab-menu-unread')).toHaveTextContent('안 읽음5');
    expect(screen.getByTestId('hami-fab-menu-runs')).toHaveTextContent('러너2');
    expect(windowOpen()).toBe(false);
    fireEvent.click(screen.getByTestId('hami-fab-menu-unread'));
    expect(screen.queryByTestId('hami-fab-menu')).not.toBeInTheDocument();
    expect(windowOpen()).toBe(true);
    expect(useHamiTabStore.getState()).toMatchObject({ branch: 'unread', focusPending: false });
  });

  it('"talk" opens the tab on the last branch with the input asked for focus', () => {
    useHamiTabStore.setState({ branch: 'runs' });
    renderButton();
    fireEvent.click(screen.getByTestId('hami-fab'));
    fireEvent.click(screen.getByTestId('hami-fab-menu-talk'));
    expect(windowOpen()).toBe(true);
    expect(useHamiTabStore.getState()).toMatchObject({ branch: 'runs', focusPending: true });
  });

  it('the menu closes on a second press, Escape or a press outside — and a press closes an open tab', () => {
    renderButton();
    fireEvent.click(screen.getByTestId('hami-fab'));
    fireEvent.click(screen.getByTestId('hami-fab'));
    expect(screen.queryByTestId('hami-fab-menu')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('hami-fab'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('hami-fab-menu')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('hami-fab'));
    fireEvent.mouseDown(screen.getByTestId('outside'));
    expect(screen.queryByTestId('hami-fab-menu')).not.toBeInTheDocument();
    act(() => usePanelStore.setState({ hamiWindowOpen: true }));
    fireEvent.click(screen.getByTestId('hami-fab'));
    expect(windowOpen()).toBe(false);
    expect(screen.queryByTestId('hami-fab-menu')).not.toBeInTheDocument();
  });

  it('Alt+H toggles the tab directly by the physical key (macOS Option+H types "˙"), but not while typing', () => {
    renderButton();
    fireEvent.keyDown(document.body, { key: '˙', code: 'KeyH', altKey: true });
    expect(windowOpen()).toBe(true);
    expect(screen.queryByTestId('hami-fab-menu')).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('field'), { key: 'h', code: 'KeyH', altKey: true });
    expect(windowOpen()).toBe(true);
    fireEvent.keyDown(document.body, { key: 'H', code: 'KeyH', altKey: true, shiftKey: true });
    expect(windowOpen()).toBe(true);
    fireEvent.keyDown(document.body, { key: 'h', code: 'KeyH', altKey: true });
    expect(windowOpen()).toBe(false);
  });

  it('tells the alert store it is on screen, and shows the bubble the store holds', () => {
    const { unmount } = renderButton();
    expect(useHamiAlertStore.getState().buttons).toBe(1);
    act(() => useHamiAlertStore.getState().push([{ kind: 'conversationEnded', projectSlug: 'p1', title: 'fix login' }], 'bubble'));
    expect(screen.getByTestId('hami-bubble')).toHaveTextContent('대화 끝남');
    expect(screen.getByTestId('hami-bubble')).toHaveTextContent('p1 · fix login');
    // Pressing the bubble opens the tab (and the bubble goes)
    fireEvent.click(screen.getByTestId('hami-bubble-open'));
    expect(windowOpen()).toBe(true);
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
    // × only closes it
    act(() => useHamiAlertStore.getState().push([{ kind: 'decision', projectSlug: 'p1', count: 2 }], 'bubble'));
    expect(screen.getByTestId('hami-bubble')).toHaveTextContent('p1 · 선택 대기 2');
    fireEvent.click(screen.getByTestId('hami-bubble-close'));
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
    expect(windowOpen()).toBe(true);
    unmount();
    expect(useHamiAlertStore.getState().buttons).toBe(0);
  });

  it('a small alert (toast target) is not drawn as a bubble', () => {
    renderButton();
    act(() => useHamiAlertStore.getState().push([{ kind: 'runEnded', projectSlug: 'p1', title: 'nightly' }], 'toast'));
    expect(screen.queryByTestId('hami-bubble')).not.toBeInTheDocument();
  });

  it('steps aside while a touch device has a text field focused (the keyboard is up)', async () => {
    const original = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({ matches: q === '(pointer: coarse)', media: q, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    try {
      renderButton();
      expect(screen.getByTestId('hami-fab')).toBeInTheDocument();
      act(() => { screen.getByTestId('field').focus(); });
      await waitFor(() => expect(screen.queryByTestId('hami-fab')).not.toBeInTheDocument());
    } finally {
      window.matchMedia = original;
    }
  });
});

describe('useHamiFabAllowed', () => {
  beforeEach(() => {
    useFileStore.setState({ openFile: null });
  });

  it('needs the preferences loaded and the assistant on', () => {
    usePreferencesStore.setState({ preferences: {}, loaded: false });
    expect(renderHook(() => useHamiFabAllowed()).result.current).toBe(false);
    usePreferencesStore.setState({ preferences: {}, loaded: true });
    expect(renderHook(() => useHamiFabAllowed()).result.current).toBe(true);
    usePreferencesStore.setState({ preferences: { assistantEnabled: false }, loaded: true });
    expect(renderHook(() => useHamiFabAllowed()).result.current).toBe(false);
  });

  it('hides while a file is open in the editor', () => {
    usePreferencesStore.setState({ preferences: {}, loaded: true });
    useFileStore.setState({ openFile: { projectSlug: 'p', path: 'a.ts' } });
    expect(renderHook(() => useHamiFabAllowed()).result.current).toBe(false);
  });
});
