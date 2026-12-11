/**
 * RU-12.2 v2 #10 — the lazily loaded PDF / diagram viewers stay mounted after their
 * first use, so a close (X / Escape) reaches the closed render that takes the
 * viewer's back-button entry out, and browser forward can still reopen it.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, act, waitFor, cleanup } from '@testing-library/react';
import { LazyViewers } from '../LazyViewers';
import { usePdfViewerStore } from '../../../stores/pdfViewerStore';
import { useMermaidViewerStore } from '../../../stores/mermaidViewerStore';
import { useOverlayBackHandler } from '../../../hooks/useOverlayBackHandler';

// Stand-ins with the real viewers' history wiring, without pdf.js / mermaid
vi.mock('../PdfViewer', () => ({
  PdfViewer: () => {
    const open = usePdfViewerStore((s) => s.openPdf);
    useOverlayBackHandler(!!open, () => usePdfViewerStore.getState().closeViewer());
    return open ? <div data-testid="pdf-viewer" /> : null;
  },
}));
vi.mock('../MermaidViewer', () => ({
  MermaidViewer: () => {
    const open = useMermaidViewerStore((s) => s.openMermaid);
    useOverlayBackHandler(!!open, () => useMermaidViewerStore.getState().closeViewer());
    return open ? <div data-testid="mermaid-viewer" /> : null;
  },
}));

describe('LazyViewers', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each([
    ['PDF', 'pdf-viewer', () => usePdfViewerStore.getState().openPdfViewer('p', 'a.pdf'), () => usePdfViewerStore.getState().closeViewer()],
    ['diagram', 'mermaid-viewer', () => useMermaidViewerStore.getState().openMermaidViewer('graph TD; A-->B'), () => useMermaidViewerStore.getState().closeViewer()],
  ])('closing the %s viewer takes its history entry back out', async (_name, testId, open, close) => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const { findByTestId } = render(<LazyViewers />);

    act(() => open());
    await findByTestId(testId);
    expect(window.history.state?.__overlay).toBe(true);

    act(() => close());

    await waitFor(() => expect(back).toHaveBeenCalledTimes(1));
  });
});
