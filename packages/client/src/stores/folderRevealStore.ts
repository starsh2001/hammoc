/**
 * Folder Reveal Store (Story BS-48) - a request to show a project folder in a file
 * explorer, made by a folder link. The app-wide router (useFolderRevealRouting) brings
 * an explorer on screen; the explorer that shows the project takes the request
 * (expands, highlights, enters the folder) and clears it.
 */

import { create } from 'zustand';

/** `seq` tells a repeat click on the same folder apart from the request already taken; `at` dates it. */
export type FolderRevealRequest = { projectSlug: string; path: string; seq: number; at: number };

/**
 * How long a request waits for an explorer to take it. One no explorer took (the screen it
 * was routed to could not show it) must not spring open a later, unrelated explorer visit.
 */
export const FOLDER_REVEAL_TTL_MS = 10_000;

/** Is the request still waiting for an explorer (not stale)? */
export function isFreshFolderReveal(request: FolderRevealRequest, now = Date.now()): boolean {
  return now - request.at < FOLDER_REVEAL_TTL_MS;
}

interface FolderRevealStore {
  request: FolderRevealRequest | null;
  requestFolderReveal: (projectSlug: string, path: string) => void;
  /** Clear the request if it is still the one given (a newer one stays). */
  takeFolderReveal: (request: FolderRevealRequest) => void;
}

let seq = 0;

export const useFolderRevealStore = create<FolderRevealStore>((set, get) => ({
  request: null,
  requestFolderReveal: (projectSlug, path) => set({ request: { projectSlug, path, seq: ++seq, at: Date.now() } }),
  takeFolderReveal: (request) => {
    if (get().request?.seq === request.seq) set({ request: null });
  },
}));

/** The folder and each folder above it, top first (`a/b/c` → `a`, `a/b`, `a/b/c`). */
export function folderAndAncestors(path: string): string[] {
  if (path === '.' || path === '') return [];
  const parts = path.split('/');
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}
