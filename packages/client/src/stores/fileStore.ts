/**
 * File Store - Zustand store for file editor state
 * [Source: Story 11.3 - Task 2]
 */

import { create } from 'zustand';
import { fileSystemApi } from '../services/api/fileSystem';
import { ApiError } from '../services/api/client';
import { isMarkdownPath, isHtmlPath } from '../utils/languageDetect';
import { usePreferencesStore } from './preferencesStore';
import { registerUnsavedEditProbe } from '../utils/unsavedEdits';
import i18n from '../i18n';

/**
 * Status of the file currently open in the editor relative to disk.
 * - 'synced'        — disk and editor agree on mtime
 * - 'externalChange' — watcher reported a modification we have not yet acknowledged
 * - 'externalDelete' — watcher reported the file was deleted on disk
 * - 'saveConflict'   — the last save returned 409 STALE_WRITE; user must resolve
 */
export type ExternalChangeStatus = 'synced' | 'externalChange' | 'externalDelete' | 'saveConflict';

interface FileState {
  openFile: { projectSlug: string; path: string } | null;
  content: string;
  originalContent: string;
  /** Mtime reported for openFile when it was last loaded from disk. Null for new/unknown. */
  mtime: string | null;
  /**
   * Content version of the same read or save (RU-15.1 v2 #3) — the second half of
   * the stale-write guard, catching an external write that kept the mtime. Null
   * when unknown (truncated read, older server, new file).
   */
  version: string | null;
  isDirty: boolean;
  isLoading: boolean;
  isSaving: boolean;
  isTruncated: boolean;
  isMarkdownPreview: boolean;
  error: string | null;
  pendingNavigation: { projectSlug: string; path: string; targetLine?: number } | null;
  /** Line number to scroll to after file loads */
  targetLine: number | null;
  /** Recent files per session — keyed by sessionId, value is array of file paths (max 5) */
  recentFiles: Record<string, string[]>;
  /** Status of the open file vs. disk — drives the editor banner */
  externalStatus: ExternalChangeStatus;
  /** Mtime seen from the most recent external-change signal (server event or save conflict) */
  externalMtime: string | null;
  /** Content version a save conflict reported — sent back with `externalMtime` by "overwrite" */
  externalVersion: string | null;
  /** Size in bytes for the currently open file (known for binary and text) */
  fileSize: number | null;
}

interface FileActions {
  openFileInEditor: (projectSlug: string, path: string, targetLine?: number) => Promise<void>;
  /**
   * Save the current buffer to disk. By default sends the tracked mtime and
   * content version so the server can reject stale writes. Pass { overwrite: true }
   * (the "덮어쓰기" option in the conflict banner) to write over the file the
   * conflict reported — its mtime and version are sent instead, so a further
   * external write after the conflict is still refused. A conflict on a deleted
   * file reports no generation, and the overwrite re-creates it unguarded — unless
   * a watcher event saw the file come back, whose mtime then guards the overwrite.
   */
  saveFile: (options?: { overwrite?: boolean }) => Promise<boolean>;
  requestFileNavigation: (projectSlug: string, path: string, targetLine?: number) => void;
  confirmPendingNavigation: () => void;
  cancelPendingNavigation: () => void;
  closeEditor: () => void;
  setContent: (content: string) => void;
  resetError: () => void;
  toggleMarkdownPreview: () => void;
  /** Track a file as recently opened for a specific session */
  addRecentFile: (sessionId: string, path: string) => void;
  /** Called by the socket listener when the server reports an external change */
  notifyExternalChange: (projectSlug: string, path: string, type: 'modified' | 'deleted', mtime?: string) => void;
  /** Re-read the current open file from disk, discarding local changes */
  reloadFromDisk: () => Promise<void>;
  /** Dismiss the external-change banner without reloading (keeps local edits) */
  dismissExternalChange: () => void;
  /**
   * SR-C v2 #5: the open file's project was relocated — keep the file (and unsaved
   * edits) open on the new slug, so saving, re-reading and the change watch reach it.
   * `foldCase` compares slugs case-insensitively (a Windows server).
   */
  followRelocatedProject: (fromSlug: string, toSlug: string, foldCase: boolean) => void;
}

type FileStore = FileState & FileActions;

const initialState: FileState = {
  openFile: null,
  content: '',
  originalContent: '',
  mtime: null,
  version: null,
  isDirty: false,
  isLoading: false,
  isSaving: false,
  isTruncated: false,
  isMarkdownPreview: false,
  error: null,
  pendingNavigation: null,
  targetLine: null,
  recentFiles: {},
  externalStatus: 'synced',
  externalMtime: null,
  externalVersion: null,
  fileSize: null,
};

/**
 * Identity of the current open (bumped by every open and by close) and of the
 * latest save. A read or save answers the request that sent it: a response for an
 * earlier open, or for a save a later save superseded, must not land on what the
 * editor shows now.
 */
let openSeq = 0;
let saveSeq = 0;

export const useFileStore = create<FileStore>((set, get) => ({
  ...initialState,

  openFileInEditor: async (projectSlug, path, targetLine) => {
    const defaultPreview = isHtmlPath(path)
      || (isMarkdownPath(path) && usePreferencesStore.getState().preferences.markdownDefaultMode === 'preview');
    const seq = ++openSeq;
    set({
      openFile: { projectSlug, path },
      isLoading: true,
      isSaving: false,
      error: null,
      isTruncated: false,
      isMarkdownPreview: defaultPreview,
      content: '',
      originalContent: '',
      mtime: null,
      version: null,
      isDirty: false,
      targetLine: targetLine ?? null,
      externalStatus: 'synced',
      externalMtime: null,
      externalVersion: null,
      fileSize: null,
    });
    try {
      const response = await fileSystemApi.readFile(projectSlug, path);
      if (seq !== openSeq) return;
      if (response.isBinary) {
        set({
          error: i18n.t('notification:file.binaryNotEditable'),
          isLoading: false,
          fileSize: response.size,
        });
        return;
      }
      const fileContent = response.content ?? '';
      set({
        content: fileContent,
        originalContent: fileContent,
        mtime: response.mtime,
        version: response.version ?? null,
        isLoading: false,
        isTruncated: response.isTruncated,
        fileSize: response.size,
      });
    } catch (err) {
      if (seq !== openSeq) return;
      set({ error: (err as Error).message, isLoading: false });
    }
  },

  saveFile: async (options = {}) => {
    const { openFile, content, mtime, version, externalMtime, externalVersion } = get();
    if (!openFile) return false;
    const open = openSeq;
    const save = ++saveSeq;
    const isCurrent = () => open === openSeq && save === saveSeq;
    set({ isSaving: true });
    try {
      // The generation the write is checked against: the one this buffer was read
      // from, or — overwriting after a conflict — the one the conflict reported.
      const expected = options.overwrite
        ? { mtime: externalMtime, version: externalVersion }
        : { mtime, version };
      const response = await fileSystemApi.writeFile(openFile.projectSlug, openFile.path, content, expected);
      if (!isCurrent()) return true;
      // What reached the disk is the snapshot sent; anything typed while the save
      // was in flight is still unsaved.
      set({
        originalContent: content,
        isDirty: get().content !== content,
        isSaving: false,
        mtime: response.mtime,
        version: response.version ?? null,
        // A successful save clears any pending external-change or conflict flag.
        externalStatus: 'synced',
        externalMtime: null,
        externalVersion: null,
      });
      return true;
    } catch (err) {
      if (!isCurrent()) return false;
      if (err instanceof ApiError && err.code === 'STALE_WRITE') {
        const details = err.details as { currentMtime?: string; currentVersion?: string } | undefined;
        set({
          isSaving: false,
          externalStatus: 'saveConflict',
          externalMtime: details?.currentMtime ?? null,
          externalVersion: details?.currentVersion ?? null,
        });
        return false;
      }
      set({ isSaving: false });
      return false;
    }
  },

  followRelocatedProject: (fromSlug, toSlug, foldCase) => {
    const moved = (slug: string) => slug === fromSlug || (foldCase && slug.toLowerCase() === fromSlug.toLowerCase());
    const { openFile, pendingNavigation } = get();
    set({
      ...(openFile && moved(openFile.projectSlug) ? { openFile: { ...openFile, projectSlug: toSlug } } : {}),
      ...(pendingNavigation && moved(pendingNavigation.projectSlug)
        ? { pendingNavigation: { ...pendingNavigation, projectSlug: toSlug } }
        : {}),
    });
  },

  notifyExternalChange: (projectSlug, path, type, mtime) => {
    const { openFile, mtime: currentMtime, externalStatus, externalMtime, externalVersion } = get();
    if (!openFile || openFile.projectSlug !== projectSlug || openFile.path !== path) return;
    // Ignore stale events where the disk mtime equals what we already have on record.
    if (type === 'modified' && mtime && mtime === currentMtime) return;
    // A save conflict already knows the disk changed; the watcher (debounced, so it
    // usually lands after the 409) must not replace it. When the conflict holds the
    // generation the server reported, the event adds nothing — even a newer write is
    // safe, since an overwrite sends that generation and the server refuses it. A
    // conflict on a file that was missing at save time holds none (an overwrite
    // would be unguarded); if the file is back, the event's mtime becomes the
    // conflict's generation, so a write after it is still refused.
    if (type === 'modified' && externalStatus === 'saveConflict') {
      if (externalMtime || externalVersion) return;
      if (mtime) {
        set({ externalMtime: mtime });
        return;
      }
    }
    set({
      externalStatus: type === 'deleted' ? 'externalDelete' : 'externalChange',
      externalMtime: mtime ?? null,
      // The watcher names no content version.
      externalVersion: null,
    });
  },

  reloadFromDisk: async () => {
    const { openFile } = get();
    if (!openFile) return;
    // Reuse openFileInEditor — it resets dirty state and refreshes mtime.
    await get().openFileInEditor(openFile.projectSlug, openFile.path);
  },

  dismissExternalChange: () => {
    const { externalStatus } = get();
    // After the file was deleted externally, "dismiss" implies the user wants
    // to keep editing and re-create the file on next save. Drop the tracked
    // mtime and version so the stale-write guard accepts the write.
    if (externalStatus === 'externalDelete') {
      set({ externalStatus: 'synced', externalMtime: null, externalVersion: null, mtime: null, version: null });
    } else {
      set({ externalStatus: 'synced', externalMtime: null, externalVersion: null });
    }
  },

  requestFileNavigation: (projectSlug, path, targetLine) => {
    if (get().isDirty) {
      set({ pendingNavigation: { projectSlug, path, targetLine } });
    } else {
      get().openFileInEditor(projectSlug, path, targetLine);
    }
  },

  confirmPendingNavigation: () => {
    const { pendingNavigation } = get();
    if (pendingNavigation) {
      set({ pendingNavigation: null });
      get().openFileInEditor(pendingNavigation.projectSlug, pendingNavigation.path, pendingNavigation.targetLine);
    }
  },

  cancelPendingNavigation: () => {
    set({ pendingNavigation: null });
  },

  closeEditor: () => {
    const { recentFiles } = get();
    openSeq++;
    set({ ...initialState, recentFiles });
  },

  setContent: (content) => {
    set({ content, isDirty: content !== get().originalContent });
  },

  resetError: () => set({ error: null }),

  toggleMarkdownPreview: () => {
    set({ isMarkdownPreview: !get().isMarkdownPreview });
  },

  addRecentFile: (sessionId, path) => {
    const current = get().recentFiles[sessionId] ?? [];
    // Remove if already exists (move to top), then prepend
    const filtered = current.filter((f) => f !== path);
    const updated = [path, ...filtered].slice(0, 5);
    set({ recentFiles: { ...get().recentFiles, [sessionId]: updated } });
  },
}));

// The editor buffer lives only here — a reload while it is dirty would drop it.
registerUnsavedEditProbe(() => useFileStore.getState().isDirty);
