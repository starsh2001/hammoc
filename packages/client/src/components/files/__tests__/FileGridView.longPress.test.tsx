/**
 * RU-13.2 v2 verify19 ④ — the grid's item ⋮ is shown only on hover (never on a phone),
 * and iOS Safari fires no contextmenu on a long press, so a touch user could not reach
 * the item menu. A long press opens the same menu without fighting scrolling or opening
 * the item. (The touch-only ⋮ strip of verify19 was taken back by owner answer Q52 —
 * RU-13.2 v2 verify27; the long press stays.)
 */

import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { DirectoryEntry } from '@hammoc/shared';
import { FileGridView } from '../FileGridView.js';

vi.mock('../../../services/api/fileSystem.js', () => ({
  fileSystemApi: { listDirectory: vi.fn() },
}));
vi.mock('../../../stores/fileStore.js', () => ({
  useFileStore: Object.assign(
    (selector: (state: { openFile: null }) => unknown) => selector({ openFile: null }),
    { getState: () => ({ requestFileNavigation: vi.fn() }) },
  ),
}));

import { fileSystemApi } from '../../../services/api/fileSystem.js';

const entries: DirectoryEntry[] = [
  { name: 'src', type: 'directory', size: 0, modifiedAt: '2026-02-20T10:00:00Z' },
  { name: 'package.json', type: 'file', size: 1024, modifiedAt: '2026-02-20T10:00:00Z' },
];

async function renderGrid(onFileSelect = vi.fn()) {
  render(
    <FileGridView projectSlug="p" currentPath="sub" showHidden={false} onFileSelect={onFileSelect} onNavigate={vi.fn()} enableContextMenu />,
  );
  await waitFor(() => expect(screen.getByText('package.json')).toBeInTheDocument());
  vi.useFakeTimers();
  return screen.getByText('package.json').closest('[data-grid-item]') as HTMLElement;
}

const at = (x: number, y: number) => ({ touches: [{ clientX: x, clientY: y }] });

describe('FileGridView — item menu on touch (verify19 ④)', () => {
  beforeEach(() => {
    vi.mocked(fileSystemApi.listDirectory).mockResolvedValue({ path: 'sub', entries });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a long press opens the item menu, and its release is cancelled (no open, no close)', async () => {
    const onFileSelect = vi.fn();
    const cell = await renderGrid(onFileSelect);
    fireEvent.touchStart(cell, at(40, 40));
    act(() => { vi.advanceTimersByTime(499); });
    expect(screen.queryByRole('menuitem', { name: '이름 변경' })).not.toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole('menuitem', { name: '이름 변경' })).toBeInTheDocument();
    // fireEvent returns false when the handler called preventDefault — the browser
    // then sends no compatibility mousedown/click (no item open, no outside-close).
    expect(fireEvent.touchEnd(cell)).toBe(false);
    expect(onFileSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('menuitem', { name: '이름 변경' })).toBeInTheDocument();
  });

  it('a short tap is left alone', async () => {
    const cell = await renderGrid();
    fireEvent.touchStart(cell, at(40, 40));
    act(() => { vi.advanceTimersByTime(200); });
    expect(fireEvent.touchEnd(cell)).toBe(true);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.queryByRole('menuitem', { name: '이름 변경' })).not.toBeInTheDocument();
  });

  it('moving the finger (a scroll) cancels the long press', async () => {
    const cell = await renderGrid();
    fireEvent.touchStart(cell, at(40, 40));
    fireEvent.touchMove(cell, at(40, 60));
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.queryByRole('menuitem', { name: '이름 변경' })).not.toBeInTheDocument();
    expect(fireEvent.touchEnd(cell)).toBe(true);
  });

  it('a native contextmenu during the press (Android) opens the menu once and spends the timer', async () => {
    const cell = await renderGrid();
    fireEvent.touchStart(cell, at(40, 40));
    fireEvent.contextMenu(cell, { clientX: 40, clientY: 40 });
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    expect(fireEvent.touchEnd(cell)).toBe(false);
  });
});
