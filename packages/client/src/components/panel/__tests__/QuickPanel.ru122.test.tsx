/**
 * RU-12.2 v2 — Escape between stacked overlays.
 * #2: an Escape something inside the panel already used (the quick terminal sends it
 *     to the shell) must not close the panel.
 * #9: Escape closes only the overlay on top, whatever order the listeners were set up in.
 * verify-1 new-1: dialogs and menus outside the viewers (board, file, runner, harness, header
 *     menu) share the same stack — the panel no longer takes an Escape meant for a dialog
 *     opened over it, and a dialog underneath no longer closes with the panel.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, act, cleanup, fireEvent, screen } from '@testing-library/react';
import { QuickPanel } from '../QuickPanel';
import { ImageViewer } from '../../viewer/ImageViewer';
import { MermaidViewer } from '../../viewer/MermaidViewer';
import { DeleteConfirmDialog } from '../../files/FileTree';
import { RunnerRunLevelDialog } from '../../scriptRunner/RunnerRunLevelDialog';
import { IssueFormDialog } from '../../board/IssueFormDialog';
import { InstallGuideModal } from '../../settings/harness/marketplace/InstallGuideModal';
import { HeaderOverflowMenu } from '../../HeaderOverflowMenu';
import { useImageViewerStore } from '../../../stores/imageViewerStore';
import { useMermaidViewerStore } from '../../../stores/mermaidViewerStore';

vi.mock('../PanelTabSwitcher', () => ({
  PanelTabSwitcher: () => <div data-testid="panel-tab-switcher" />,
}));
vi.mock('../ResizablePanel', () => ({
  ResizableHandle: () => <div />,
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
// The diagram stays "loading" — rendering it is not what these tests are about
vi.mock('mermaid', () => ({
  default: { initialize: vi.fn(), render: vi.fn(() => new Promise(() => {})) },
}));

const panelProps = {
  activePanel: 'files' as const,
  onSwitchPanel: vi.fn(),
  projectSlug: 'test-project',
  panelWidth: 320,
  onWidthChange: vi.fn(),
  isMobile: false,
  panelSide: 'right' as const,
  onToggleSide: vi.fn(),
  swipeFrom: null,
};

const pressEscape = (preventedByInner = false) => {
  const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  if (preventedByInner) ev.preventDefault();
  act(() => {
    document.dispatchEvent(ev);
  });
};

describe('Escape between stacked overlays (RU-12.2 v2)', () => {
  afterEach(() => {
    cleanup();
    act(() => {
      useImageViewerStore.getState().closeViewer();
      useMermaidViewerStore.getState().closeViewer();
    });
  });

  it('#2: an Escape already used inside the panel does not close it', () => {
    const onClose = vi.fn();
    render(<QuickPanel {...panelProps} onClose={onClose} />);
    pressEscape(true);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('#9: a viewer opened over the panel takes Escape — the panel stays open', () => {
    const onClose = vi.fn();
    render(
      <>
        <QuickPanel {...panelProps} onClose={onClose} />
        <ImageViewer />
      </>,
    );
    act(() => useImageViewerStore.getState().openImageViewerUrls([{ url: '/a.png', name: 'a.png' }], 0));

    pressEscape();

    expect(useImageViewerStore.getState().openImage).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('#9: the overlay opened last closes first, even when its listener was set up later', () => {
    render(
      <>
        <ImageViewer />
        <MermaidViewer />
      </>,
    );
    act(() => useImageViewerStore.getState().openImageViewerUrls([{ url: '/a.png', name: 'a.png' }], 0));
    act(() => useMermaidViewerStore.getState().openMermaidViewer('graph TD; A-->B'));

    pressEscape();

    expect(useMermaidViewerStore.getState().openMermaid).toBeNull();
    expect(useImageViewerStore.getState().openImage).not.toBeNull();
  });
});

describe('Escape between the panel and dialogs or menus (RU-12.2 v2 verify-1 new-1)', () => {
  afterEach(() => {
    cleanup();
  });

  const dialogs: Array<[string, (onClose: () => void) => JSX.Element]> = [
    ['file delete confirmation', (onClose) => (
      <DeleteConfirmDialog name="a.txt" type="file" onConfirm={vi.fn()} onCancel={onClose} />
    )],
    ['runner run-level dialog', (onClose) => <RunnerRunLevelDialog onPick={vi.fn()} onCancel={onClose} />],
    ['board issue form', (onClose) => <IssueFormDialog open onClose={onClose} onSubmit={vi.fn()} />],
    ['marketplace install guide (window listener)', (onClose) => (
      <InstallGuideModal mode="install" entryKey="p@m" onClose={onClose} />
    )],
  ];

  it.each(dialogs)('a %s opened over the panel takes Escape — the panel stays open', (_name, dialog) => {
    const onPanelClose = vi.fn();
    const onDialogClose = vi.fn();
    const { rerender } = render(<><QuickPanel {...panelProps} onClose={onPanelClose} /></>);
    rerender(<><QuickPanel {...panelProps} onClose={onPanelClose} />{dialog(onDialogClose)}</>);

    pressEscape();

    expect(onDialogClose).toHaveBeenCalledTimes(1);
    expect(onPanelClose).not.toHaveBeenCalled();
  });

  it('a panel opened over a dialog closes alone — the dialog stays', () => {
    const onPanelClose = vi.fn();
    const onDialogClose = vi.fn();
    const dialog = <DeleteConfirmDialog name="a.txt" type="file" onConfirm={vi.fn()} onCancel={onDialogClose} />;
    const { rerender } = render(<>{dialog}</>);
    rerender(<>{dialog}<QuickPanel {...panelProps} onClose={onPanelClose} /></>);

    // On a PC the panel takes only an Escape pressed inside it (RU-12.2 v2 #23)
    act(() => {
      screen.getByRole('button', { name: '패널 닫기' }).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });

    expect(onPanelClose).toHaveBeenCalledTimes(1);
    expect(onDialogClose).not.toHaveBeenCalled();
  });

  it('a header menu opened while the panel is open closes on Escape — the panel stays open', () => {
    const onPanelClose = vi.fn();
    render(
      <>
        <QuickPanel {...panelProps} onClose={onPanelClose} />
        <HeaderOverflowMenu />
      </>,
    );
    const toggle = screen.getByRole('button', { name: '더보기 메뉴' });
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    pressEscape();

    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(onPanelClose).not.toHaveBeenCalled();
  });
});
