/**
 * ImageViewer — RU-12.2 v2 #14: moving between two gallery stops that show the same URL
 * must load the picture again. The store clears the measured size on every move, and a
 * browser fires `load` again only for a new <img> — reusing the element left the size
 * empty (fit / 1:1 off, zoom stuck at 100%).
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';
import { useImageViewerStore } from '../../../stores/imageViewerStore';
import { ImageViewer } from '../ImageViewer';

describe('ImageViewer (RU-12.2 v2)', () => {
  afterEach(() => {
    cleanup();
    act(() => useImageViewerStore.getState().closeViewer());
  });

  // RU-12.2 v2 #37: the opaque panel covers the same inset box as a backdrop would, so a
  // click-to-close backdrop beneath it could never be clicked. Only the panel is rendered;
  // the viewer closes via ×, Escape, or browser back.
  it('#37: renders no hidden click-to-close backdrop under the panel', () => {
    render(<ImageViewer />);
    act(() => useImageViewerStore.getState().openImageViewerUrls([{ url: '/att/a.png', name: 'a.png' }], 0));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    expect(document.querySelector('.bg-black\\/50')).toBeNull();
    expect(document.querySelectorAll('.fixed.inset-0')).toHaveLength(1);
  });

  it('#14: the same URL at the next gallery stop gets a fresh <img>', () => {
    render(<ImageViewer />);
    act(() =>
      useImageViewerStore.getState().openImageViewerUrls(
        [
          { url: '/att/same.png', name: 'same.png' },
          { url: '/att/same.png', name: 'same.png' },
        ],
        0,
      ),
    );
    const first = screen.getByRole('img');

    act(() => useImageViewerStore.getState().goNext());

    expect(useImageViewerStore.getState().naturalSize).toBeNull();
    expect(screen.getByRole('img')).not.toBe(first);
  });

  // RU-12.2 v2 verify7 #27: React's wheel/touch listeners are passive — the wheel
  // must be blocked by a native listener (Ctrl+wheel / trackpad pinch would zoom
  // the whole page) and the synthetic touch handlers must not call preventDefault.
  describe('#27 wheel and touch default handling', () => {
    const openOne = () => {
      render(<ImageViewer />);
      act(() => useImageViewerStore.getState().openImageViewerUrls([{ url: '/att/a.png', name: 'a.png' }], 0));
      return screen.getByRole('img').closest('.cursor-grab, .cursor-grabbing') as HTMLElement;
    };

    it('blocks the browser default of a Ctrl+wheel and zooms the image instead', () => {
      const area = openOne();
      const before = useImageViewerStore.getState().zoomLevel;
      const wheel = new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true });

      act(() => {
        area.dispatchEvent(wheel);
      });

      expect(wheel.defaultPrevented).toBe(true);
      expect(useImageViewerStore.getState().zoomLevel).not.toBe(before);
    });

    it('drops the wheel listener when the viewer closes', () => {
      const area = openOne();
      act(() => useImageViewerStore.getState().closeViewer());
      const wheel = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true });

      area.dispatchEvent(wheel);

      expect(wheel.defaultPrevented).toBe(false);
    });

    it('leaves preventDefault on a pinch to the native listener alone', () => {
      const area = openOne();
      const touches = [
        { identifier: 0, clientX: 10, clientY: 10, target: area },
        { identifier: 1, clientX: 60, clientY: 60, target: area },
      ];
      const start = new Event('touchstart', { bubbles: true, cancelable: true });
      Object.defineProperty(start, 'touches', { value: touches });
      const preventDefault = vi.spyOn(start, 'preventDefault');

      act(() => {
        area.dispatchEvent(start);
      });

      expect(preventDefault).toHaveBeenCalledTimes(1); // the native block, not the React handler too
    });
  });
});
