/**
 * MermaidViewer — RU-12.2 v2 #13: zooming must grow the diagram's layout box (CSS zoom),
 * not paint it bigger around its center (transform: scale) — the part that spills past
 * the left edge of the scroll area cannot be scrolled to.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, act, fireEvent, cleanup } from '@testing-library/react';
import { useMermaidViewerStore } from '../../../stores/mermaidViewerStore';
import { MermaidViewer } from '../MermaidViewer';

vi.mock('mermaid', () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn(async () => ({ svg: '<svg data-testid="diagram" viewBox="0 0 800 300"></svg>' })),
  },
}));

describe('MermaidViewer (RU-12.2 v2)', () => {
  afterEach(() => {
    cleanup();
    act(() => useMermaidViewerStore.getState().closeViewer());
  });

  // RU-12.2 v2 #37: the opaque panel covers the same inset box as a backdrop would, so a
  // click-to-close backdrop beneath it could never be clicked. Only the panel is rendered;
  // the viewer closes via ×, Escape, or browser back.
  it('#37: renders no hidden click-to-close backdrop under the panel', async () => {
    render(<MermaidViewer />);
    act(() => useMermaidViewerStore.getState().openMermaidViewer('graph TD; A-->B'));
    await screen.findByTestId('diagram');

    expect(document.querySelector('.bg-black\\/50')).toBeNull();
    expect(document.querySelectorAll('.fixed.inset-0')).toHaveLength(1);
  });

  it('#13: zoom scales the layout box, so a wide diagram scrolls from its left edge', async () => {
    render(<MermaidViewer />);
    act(() => useMermaidViewerStore.getState().openMermaidViewer('graph TD; A-->B'));
    const box = (await screen.findByTestId('diagram')).parentElement as HTMLElement;

    fireEvent.click(screen.getByRole('button', { name: /확대|zoom in/i }));

    expect(String(box.style.zoom)).toBe('1.25');
    expect(box.style.transform).toBe('');
  });

  it('verify16 #32: a useMaxWidth SVG (width="100%") gets its natural pixel size from the viewBox', async () => {
    const mermaid = (await import('mermaid')).default as unknown as { render: ReturnType<typeof vi.fn> };
    // What mermaid really emits by default: width 100%, max-width style, size only in viewBox.
    mermaid.render.mockResolvedValueOnce({
      svg: '<svg data-testid="diagram" width="100%" style="max-width: 3292px;" viewBox="-8 -8 3292 70"></svg>',
    });
    render(<MermaidViewer />);
    act(() => useMermaidViewerStore.getState().openMermaidViewer('graph LR; A-->B'));
    const svg = await screen.findByTestId('diagram');

    expect(svg.getAttribute('width')).toBe('3292');
    expect(svg.getAttribute('height')).toBe('70');
  });
});
