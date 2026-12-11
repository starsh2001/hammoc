/**
 * RU-12.2 v2 #23 (owner answer ⓑ, 2026-11-06) — on a PC the quick panel is a column beside
 * the chat, not a cover: Escape closes it only when focus is inside it. An Escape pressed in
 * the chat input passes the panel by and reaches the chat's stop-the-response shortcut (a
 * window listener that skips handled keys — useStreaming). The mobile full-screen panel
 * closes on Escape as before, and an overlay opened over the panel still closes first.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, act, cleanup, screen } from '@testing-library/react';
import { QuickPanel } from '../QuickPanel';
import { ImageViewer } from '../../viewer/ImageViewer';
import { DeleteConfirmDialog } from '../../files/FileTree';
import { useImageViewerStore } from '../../../stores/imageViewerStore';

vi.mock('../PanelTabSwitcher', () => ({
  PanelTabSwitcher: () => <div data-testid="panel-tab-switcher" />,
}));
vi.mock('../ResizablePanel', () => ({
  ResizableHandle: () => <div />,
}));
vi.mock('../../SessionQuickAccessPanel', () => ({
  SessionQuickAccessPanel: () => <input data-testid="panel-search" />,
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

const panelProps = {
  activePanel: 'sessions' as const,
  onSwitchPanel: vi.fn(),
  projectSlug: 'test-project',
  panelWidth: 320,
  onWidthChange: vi.fn(),
  isMobile: false,
  panelSide: 'right' as const,
  onToggleSide: vi.fn(),
  swipeFrom: null,
};

/** Escapes the chat's stop shortcut would act on: window bubble phase, not already handled. */
let stopRequests = 0;
const countStop = (e: KeyboardEvent) => {
  if (e.key === 'Escape' && !e.defaultPrevented) stopRequests++;
};

const pressEscapeOn = (el: Element) => {
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
};

function ChatInput() {
  return <textarea data-testid="chat-input" />;
}

describe('PC quick panel takes only an Escape pressed inside it (RU-12.2 v2 #23)', () => {
  afterEach(() => {
    window.removeEventListener('keydown', countStop);
    cleanup();
    act(() => useImageViewerStore.getState().closeViewer());
  });

  const setup = (ui: JSX.Element) => {
    stopRequests = 0;
    window.addEventListener('keydown', countStop);
    return render(ui);
  };

  it('an Escape in the chat input stops the response once — the panel stays open', () => {
    const onClose = vi.fn();
    setup(<><ChatInput /><QuickPanel {...panelProps} onClose={onClose} /></>);
    const input = screen.getByTestId('chat-input');
    input.focus();

    pressEscapeOn(input);

    expect(onClose).not.toHaveBeenCalled();
    expect(stopRequests).toBe(1);
  });

  it('an Escape with focus in the panel search closes the panel — no stop request', () => {
    const onClose = vi.fn();
    setup(<><ChatInput /><QuickPanel {...panelProps} onClose={onClose} /></>);
    const search = screen.getByTestId('panel-search');
    search.focus();

    pressEscapeOn(search);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(stopRequests).toBe(0);
  });

  it('the mobile full-screen panel still closes on Escape wherever it was pressed', () => {
    const onClose = vi.fn();
    setup(<><ChatInput /><QuickPanel {...panelProps} isMobile onClose={onClose} /></>);

    pressEscapeOn(screen.getByTestId('chat-input'));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(stopRequests).toBe(0);
  });

  it('a viewer opened over the panel closes alone, even with focus inside the panel (#9 kept)', () => {
    const onClose = vi.fn();
    setup(<><QuickPanel {...panelProps} onClose={onClose} /><ImageViewer /></>);
    const search = screen.getByTestId('panel-search');
    search.focus();
    act(() => useImageViewerStore.getState().openImageViewerUrls([{ url: '/a.png', name: 'a.png' }], 0));

    pressEscapeOn(search);

    expect(useImageViewerStore.getState().openImage).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('an Escape the PC panel passes by goes to the layer below it, not to the panel', () => {
    const onPanelClose = vi.fn();
    const onDialogClose = vi.fn();
    const dialog = <DeleteConfirmDialog name="a.txt" type="file" onConfirm={vi.fn()} onCancel={onDialogClose} />;
    const { rerender } = setup(<><ChatInput />{dialog}</>);
    rerender(<><ChatInput />{dialog}<QuickPanel {...panelProps} onClose={onPanelClose} /></>);

    pressEscapeOn(screen.getByTestId('chat-input'));

    expect(onDialogClose).toHaveBeenCalledTimes(1);
    expect(onPanelClose).not.toHaveBeenCalled();
  });
});
