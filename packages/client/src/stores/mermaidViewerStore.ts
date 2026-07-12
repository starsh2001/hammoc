/**
 * Mermaid Viewer Store - Zustand store for the fullscreen mermaid diagram
 * overlay. Holds only the raw mermaid source that is currently open; zoom
 * state and the rendered SVG are local to the MermaidViewer component.
 */

import { create } from 'zustand';

export type OpenMermaidState = { code: string } | null;

interface MermaidViewerState {
  openMermaid: OpenMermaidState;
}

interface MermaidViewerActions {
  openMermaidViewer: (code: string) => void;
  closeViewer: () => void;
}

type MermaidViewerStore = MermaidViewerState & MermaidViewerActions;

export const useMermaidViewerStore = create<MermaidViewerStore>((set) => ({
  openMermaid: null,

  openMermaidViewer: (code) => {
    set({ openMermaid: { code } });
  },

  closeViewer: () => {
    set({ openMermaid: null });
  },
}));
