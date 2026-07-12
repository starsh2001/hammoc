/**
 * PDF Viewer Store - Zustand store for the fullscreen PDF viewer overlay.
 * Holds only which project file is open; page/zoom state is local to the
 * PdfViewer component (single-document viewer, no cross-file navigation).
 */

import { create } from 'zustand';

export type OpenPdfState = { projectSlug: string; path: string } | null;

interface PdfViewerState {
  openPdf: OpenPdfState;
}

interface PdfViewerActions {
  openPdfViewer: (projectSlug: string, path: string) => void;
  closeViewer: () => void;
}

type PdfViewerStore = PdfViewerState & PdfViewerActions;

export const usePdfViewerStore = create<PdfViewerStore>((set) => ({
  openPdf: null,

  openPdfViewer: (projectSlug, path) => {
    set({ openPdf: { projectSlug, path } });
  },

  closeViewer: () => {
    set({ openPdf: null });
  },
}));
