/**
 * Media Viewer Store - which project audio/video file the fullscreen player shows
 * (Story BS-48). Playback state lives in the browser's own media element.
 */

import { create } from 'zustand';

export type OpenMediaState = { projectSlug: string; path: string } | null;

interface MediaViewerStore {
  openMedia: OpenMediaState;
  openMediaViewer: (projectSlug: string, path: string) => void;
  closeViewer: () => void;
}

export const useMediaViewerStore = create<MediaViewerStore>((set) => ({
  openMedia: null,
  openMediaViewer: (projectSlug, path) => set({ openMedia: { projectSlug, path } }),
  closeViewer: () => set({ openMedia: null }),
}));
