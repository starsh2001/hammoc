/**
 * FileGridView - Finder-style grid view for file explorer
 * Displays current directory contents as a card grid.
 * Folder click navigates into the folder (updates breadcrumb).
 */

import { useState, useEffect, useMemo, useCallback, useRef, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Folder, File, Loader2, AlertCircle, MoreVertical, Upload } from 'lucide-react';
import type { DirectoryEntry } from '@hammoc/shared';

import { fileSystemApi } from '../../services/api/fileSystem.js';
import { useFileStore } from '../../stores/fileStore.js';
import {
  HIDDEN_PATTERNS,
  sortEntries,
  FileTreeContextMenu,
  InlineInput,
  DeleteConfirmDialog,
  useSettleOnce,
} from './FileTree.js';

/** Touch long press that opens an item's menu: hold time and how far the finger may drift. */
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;

// --- Types ---

interface ContextMenuState {
  x: number;
  y: number;
  targetPath: string;
  targetType: 'file' | 'directory';
  parentPath: string;
  /** Opened on empty grid space — the target is the folder being viewed. */
  isBackground?: boolean;
}

interface InlineInputState {
  /** Each input gets its own name box: one started while another settles never
   *  inherits the settled box (its name, its spent Enter/Escape/blur). */
  id: number;
  mode: 'create' | 'rename';
  parentPath: string;
  targetPath?: string;
  entryType: 'file' | 'directory';
  initialValue: string;
}

interface DeleteConfirmState {
  path: string;
  name: string;
  type: 'file' | 'directory';
}

// --- Component ---

// --- Grid-specific inline rename (card layout: icon above, input below) ---

interface GridInlineRenameProps {
  entryType: 'file' | 'directory';
  initialValue: string;
  onConfirm: (value: string) => void;
  onCancel: () => void;
}

function GridInlineRename({ entryType, initialValue, onConfirm, onCancel }: GridInlineRenameProps) {
  const { t } = useTranslation('common');
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const settle = useSettleOnce();

  useEffect(() => {
    if (!inputRef.current) return;
    inputRef.current.focus();
    if (initialValue) {
      const dotIndex = initialValue.lastIndexOf('.');
      const end = dotIndex > 0 ? dotIndex : initialValue.length;
      inputRef.current.setSelectionRange(0, end);
    }
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      settle(() => onConfirm(value));
    } else if (e.key === 'Escape') {
      e.preventDefault();
      settle(onCancel);
    }
  };

  const handleBlur = () => settle(() => {
    if (value.trim()) {
      onConfirm(value);
    } else {
      onCancel();
    }
  });

  return (
    <div className="flex flex-col items-center gap-1 p-2 rounded-lg">
      {entryType === 'directory' ? (
        <Folder className="w-8 h-8 text-blue-500 dark:text-blue-400" />
      ) : (
        <File className="w-8 h-8 text-gray-500 dark:text-gray-400" />
      )}
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={handleKeyDown}
        onBlur={handleBlur}
        className="text-xs text-center w-full bg-white dark:bg-surface-page dark:text-white border border-blue-500 rounded px-1 py-0 outline-none h-4 leading-4"
        aria-label={t('files.renameAria')}
      />
    </div>
  );
}

// --- Component ---

interface FileGridViewProps {
  projectSlug: string;
  currentPath: string;
  showHidden: boolean;
  onFileSelect: (path: string) => void;
  onNavigate: (path: string) => void;
  enableContextMenu?: boolean;
  onCreateEntry?: (parentPath: string, type: 'file' | 'directory', name: string) => Promise<void>;
  onDeleteEntry?: (path: string) => Promise<void>;
  onRenameEntry?: (path: string, newName: string) => Promise<void>;
  onCopy?: (path: string) => void;
  onCut?: (path: string) => void;
  onPaste?: (targetDir: string) => Promise<{ sourceDir?: string }>;
  onDownload?: (path: string) => void;
  hasClipboard?: boolean;
  cutPath?: string;
  refreshTrigger?: number;
  onFileDrop?: (files: File[]) => void;
  isUploading?: boolean;
}

export function FileGridView({
  projectSlug,
  currentPath,
  showHidden,
  onFileSelect,
  onNavigate,
  enableContextMenu = false,
  onCreateEntry,
  onDeleteEntry,
  onRenameEntry,
  onCopy,
  onCut,
  onPaste,
  onDownload,
  hasClipboard = false,
  cutPath,
  refreshTrigger,
  onFileDrop,
  isUploading = false,
}: FileGridViewProps) {
  const { t } = useTranslation('common');
  // A listing is held together with the folder it lists. The path changes a render
  // before the load effect runs, so a bare list would be drawn for one render under
  // the new path — a click there (a fast double click) joins an old entry's name to
  // the new path. Matching the key at render shows no list until this folder's
  // arrives (RU-12.1.1 v2 verify25 new-A).
  const [listing, setListing] = useState<{ key: string; entries: DirectoryEntry[] } | null>(null);
  const listingKey = JSON.stringify([projectSlug, currentPath]);
  // null: no listing of the folder on screen yet (first load, a new folder, a failure)
  const entries = listing?.key === listingKey ? listing.entries : null;
  const [loading, setLoading] = useState(true);
  const [showSpinner, setShowSpinner] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [inlineInput, setInlineInput] = useState<InlineInputState | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState | null>(null);
  // The touch long press in progress on an item (see handleItemTouchStart)
  const longPressRef = useRef<{ timer: number; x: number; y: number; fired: boolean } | null>(null);

  const openFilePath = useFileStore((state) => state.openFile?.path ?? null);

  // Only the latest listing request may fill the grid: a slow answer for a folder
  // already left would otherwise show its entries under the current path, where a
  // click or delete acts on the current folder's same-named entry.
  // A reload always lists the folder on screen when it is sent, not the folder the
  // caller saw: a create or rename that settles after the user moved on (a blur from
  // the click that moved them) would otherwise list the old folder as the newest
  // request and show it under the new path (RU-12.1.1 v2 verify22 new-B).
  const loadSeqRef = useRef(0);
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;
  // Reloading the folder on screen keeps its list (and a name input on it) up until
  // the answer replaces it; only another folder starts from an empty grid
  // (RU-12.1.1 v2 verify23 new-A).
  const loadDirectory = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const path = currentPathRef.current;
    const key = JSON.stringify([projectSlug, path]);
    setLoading(true);
    setError(null);
    setListing((prev) => (prev?.key === key ? prev : null));
    try {
      const response = await fileSystemApi.listDirectory(projectSlug, path);
      if (seq !== loadSeqRef.current) return;
      setListing({ key, entries: response.entries });
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError((err as Error).message);
      // Only the error screen is left: a pending name input has no list to stand in.
      setListing(null);
      setInlineInput(null);
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [projectSlug]);

  useEffect(() => {
    loadDirectory();
  }, [loadDirectory, currentPath]);

  // Reload directory when refreshTrigger changes (e.g. after upload)
  useEffect(() => {
    if (refreshTrigger === undefined || refreshTrigger === 0) return;
    loadDirectory();
  }, [refreshTrigger]);

  // Delay spinner to avoid flash on fast loads
  useEffect(() => {
    if (!loading) {
      setShowSpinner(false);
      return;
    }
    const timer = setTimeout(() => setShowSpinner(true), 300);
    return () => clearTimeout(timer);
  }, [loading]);

  const filteredEntries = useMemo(() => {
    const sorted = sortEntries(entries ?? []);
    return showHidden ? sorted : sorted.filter((e) => !HIDDEN_PATTERNS.includes(e.name));
  }, [entries, showHidden]);

  // --- Item click ---

  const handleItemClick = useCallback(
    (entry: DirectoryEntry) => {
      const fullPath = currentPath === '.' ? entry.name : `${currentPath}/${entry.name}`;
      if (entry.type === 'directory') {
        onNavigate(fullPath);
      } else {
        onFileSelect(fullPath);
      }
    },
    [currentPath, onNavigate, onFileSelect],
  );

  // --- Context menu ---

  const handleContextMenu = useCallback(
    (e: React.MouseEvent, entry: DirectoryEntry) => {
      if (!enableContextMenu) return;
      e.preventDefault();
      e.stopPropagation();
      // Prevent document-level contextmenu listener (from a previously-open
      // FileTreeContextMenu) from immediately closing the menu we are about to open.
      e.nativeEvent.stopImmediatePropagation();
      // A browser that turns a long press into contextmenu (Android) races our own
      // long-press timer: whichever comes first opens the menu, the other is spent.
      const press = longPressRef.current;
      if (press) {
        if (press.fired) return;
        window.clearTimeout(press.timer);
        press.fired = true;
      }
      const fullPath = currentPath === '.' ? entry.name : `${currentPath}/${entry.name}`;
      const parentPath = entry.type === 'directory' ? fullPath : currentPath;
      setContextMenu({ x: e.clientX, y: e.clientY, targetPath: fullPath, targetType: entry.type, parentPath });
    },
    [enableContextMenu, currentPath],
  );

  // --- Long press (touch) ---
  // iOS Safari fires no contextmenu on a long press, and the ⋮ shows on hover only,
  // so a touch user had no visible way to the item menu in the grid. Holding still on
  // an item opens the same menu at the finger. Moving past a few px (a scroll) cancels it; once it has
  // opened, the release is cancelled so it neither opens the item nor reaches the
  // menu's outside-press close as a compatibility mousedown.
  const cancelLongPress = useCallback(() => {
    if (longPressRef.current) window.clearTimeout(longPressRef.current.timer);
    longPressRef.current = null;
  }, []);

  useEffect(() => cancelLongPress, [cancelLongPress]);

  const handleItemTouchStart = useCallback(
    (e: React.TouchEvent, entry: DirectoryEntry) => {
      cancelLongPress();
      if (!enableContextMenu || e.touches.length !== 1) return;
      const { clientX: x, clientY: y } = e.touches[0];
      const press = { timer: 0, x, y, fired: false };
      press.timer = window.setTimeout(() => {
        press.fired = true;
        const fullPath = currentPath === '.' ? entry.name : `${currentPath}/${entry.name}`;
        const parentPath = entry.type === 'directory' ? fullPath : currentPath;
        setContextMenu({ x, y, targetPath: fullPath, targetType: entry.type, parentPath });
      }, LONG_PRESS_MS);
      longPressRef.current = press;
    },
    [enableContextMenu, currentPath, cancelLongPress],
  );

  const handleItemTouchMove = useCallback((e: React.TouchEvent) => {
    const press = longPressRef.current;
    if (!press || press.fired) return;
    const touch = e.touches[0];
    if (!touch || Math.hypot(touch.clientX - press.x, touch.clientY - press.y) > LONG_PRESS_SLOP_PX) cancelLongPress();
  }, [cancelLongPress]);

  const handleItemTouchEnd = useCallback((e: React.TouchEvent) => {
    const fired = longPressRef.current?.fired ?? false;
    cancelLongPress();
    if (fired) e.preventDefault();
  }, [cancelLongPress]);

  const handleMenuButtonClick = useCallback(
    (e: React.MouseEvent, entry: DirectoryEntry) => {
      if (!enableContextMenu) return;
      e.stopPropagation();
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const fullPath = currentPath === '.' ? entry.name : `${currentPath}/${entry.name}`;
      const parentPath = entry.type === 'directory' ? fullPath : currentPath;
      setContextMenu({ x: rect.right, y: rect.bottom, targetPath: fullPath, targetType: entry.type, parentPath });
    },
    [enableContextMenu, currentPath],
  );

  // --- Background context menu (create in current dir) ---

  const handleBackgroundContextMenu = useCallback(
    (e: React.MouseEvent) => {
      if (!enableContextMenu) return;
      // Only trigger if clicking on the grid background, not on items
      const target = e.target;
      if (target instanceof Element && target.closest('[data-grid-item]')) return;
      e.preventDefault();
      e.stopPropagation();
      // Prevent document-level contextmenu listener (from a previously-open
      // FileTreeContextMenu) from immediately closing the menu we are about to open.
      e.nativeEvent.stopImmediatePropagation();
      setContextMenu({ x: e.clientX, y: e.clientY, targetPath: currentPath, targetType: 'directory', parentPath: currentPath, isBackground: true });
    },
    [enableContextMenu, currentPath],
  );

  // --- Inline input ---

  const inputSeqRef = useRef(0);

  // A folder's menu creates inside that folder. The grid shows one folder at a time,
  // so it opens that folder first (the tree expands it): the name input, the created
  // entry and the reload then all belong to the folder on screen (RU-12.1.1 v2 #32).
  const handleNewEntry = useCallback((type: 'file' | 'directory') => {
    if (!contextMenu) return;
    const { parentPath } = contextMenu;
    setInlineInput({ id: ++inputSeqRef.current, mode: 'create', parentPath, entryType: type, initialValue: '' });
    setContextMenu(null);
    if (parentPath !== currentPath) onNavigate(parentPath);
  }, [contextMenu, currentPath, onNavigate]);

  // An input belongs to the folder it was started in: leaving that folder any other
  // way (breadcrumb, "..") drops it instead of leaving it on another folder's list.
  useEffect(() => {
    setInlineInput((prev) => (prev && prev.parentPath !== currentPath ? null : prev));
  }, [currentPath]);

  // The create input is drawn only in the folder it creates in.
  const createInput = inlineInput?.mode === 'create' && inlineInput.parentPath === currentPath ? inlineInput : null;

  const handleStartRename = useCallback(() => {
    if (!contextMenu) return;
    const name = contextMenu.targetPath.includes('/') ? contextMenu.targetPath.split('/').pop()! : contextMenu.targetPath;
    setInlineInput({ id: ++inputSeqRef.current, mode: 'rename', parentPath: currentPath, targetPath: contextMenu.targetPath, entryType: contextMenu.targetType, initialValue: name });
    setContextMenu(null);
  }, [contextMenu, currentPath]);

  const handleInlineInputConfirm = useCallback(async (value: string) => {
    // Settling clears only the input it settles: another one started while the
    // request was in flight (a folder's "new file") stays.
    const settled = inlineInput;
    const clearSettled = () => setInlineInput((prev) => (prev === settled ? null : prev));
    if (!inlineInput || !value.trim()) {
      clearSettled();
      return;
    }
    try {
      if (inlineInput.mode === 'create') {
        await onCreateEntry?.(inlineInput.parentPath, inlineInput.entryType, value.trim());
        await loadDirectory();
      } else if (inlineInput.mode === 'rename' && inlineInput.targetPath) {
        if (value.trim() !== inlineInput.initialValue) {
          await onRenameEntry?.(inlineInput.targetPath, value.trim());
          await loadDirectory();
        }
      }
    } catch {
      // Error handling done in parent
    }
    clearSettled();
  }, [inlineInput, onCreateEntry, onRenameEntry, loadDirectory]);

  // --- Delete ---

  const handleStartDelete = useCallback(() => {
    if (!contextMenu) return;
    const name = contextMenu.targetPath.includes('/') ? contextMenu.targetPath.split('/').pop()! : contextMenu.targetPath;
    setDeleteConfirm({ path: contextMenu.targetPath, name, type: contextMenu.targetType });
    setContextMenu(null);
  }, [contextMenu]);

  const handleDeleteConfirm = useCallback(async () => {
    if (!deleteConfirm) return;
    try {
      await onDeleteEntry?.(deleteConfirm.path);
      await loadDirectory();
    } catch {
      // Error handling done in parent
    }
    setDeleteConfirm(null);
  }, [deleteConfirm, onDeleteEntry, loadDirectory]);

  // --- Drag-and-drop ---
  const [isDragOver, setIsDragOver] = useState(false);
  const dragCounterRef = useRef(0);

  const handleDragEnter = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!onFileDrop) return;
    // Only handle file drops from OS, not internal drag
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragCounterRef.current++;
    if (dragCounterRef.current === 1) {
      setIsDragOver(true);
    }
  }, [onFileDrop]);

  const handleDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!onFileDrop) return;
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }, [onFileDrop]);

  const handleDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!onFileDrop) return;
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) {
      setIsDragOver(false);
    }
  }, [onFileDrop]);

  const handleDrop = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!onFileDrop) return;
    e.preventDefault();
    dragCounterRef.current = 0;
    setIsDragOver(false);

    const files = Array.from(e.dataTransfer.files);
    if (files.length > 0) {
      onFileDrop(files);
    }
  }, [onFileDrop]);

  // Reset drag state if drag ends outside the component (e.g. dropped on another
  // window or cancelled with Esc). Without this, dragCounterRef can stay non-zero
  // and the overlay gets stuck.
  useEffect(() => {
    const resetDrag = () => {
      dragCounterRef.current = 0;
      setIsDragOver(false);
    };
    window.addEventListener('dragend', resetDrag);
    window.addEventListener('drop', resetDrag);
    return () => {
      window.removeEventListener('dragend', resetDrag);
      window.removeEventListener('drop', resetDrag);
    };
  }, []);

  // --- Render ---

  if (entries === null && !error) {
    if (!showSpinner) return null;
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-gray-500 dark:text-gray-300 justify-center">
        <Loader2 className="w-4 h-4 animate-spin" />
        <span>{t('loadingStatus')}</span>
      </div>
    );
  }

  if (entries === null) {
    return (
      <div className="p-4">
        <div className="flex items-center gap-1.5 text-xs text-red-500 dark:text-red-400">
          <AlertCircle className="w-3.5 h-3.5" />
          <span className="min-w-0">{error}</span>
          <button
            className="text-xs text-blue-500 dark:text-blue-400 hover:underline cursor-pointer ml-2"
            onClick={loadDirectory}
          >
            {t('button.retry')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="p-2 relative"
      onContextMenu={handleBackgroundContextMenu}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Drag-and-drop overlay */}
      {isDragOver && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-blue-50/80 dark:bg-blue-900/30 border-2 border-dashed border-blue-400 dark:border-blue-500 rounded-lg pointer-events-none">
          <div className="flex flex-col items-center gap-2 text-blue-600 dark:text-blue-400">
            <Upload className="w-8 h-8" />
            <span className="text-sm font-medium">{t('files.dropHere')}</span>
          </div>
        </div>
      )}
      {/* Upload progress overlay */}
      {isUploading && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-white/60 dark:bg-surface-page/60 rounded-lg pointer-events-none">
          <div className="flex items-center gap-2 text-gray-600 dark:text-gray-300">
            <Loader2 className="w-5 h-5 animate-spin" />
            <span className="text-sm">{t('files.uploading')}</span>
          </div>
        </div>
      )}
      {/* Inline input for create at top */}
      {createInput && (
        <div className="mb-2">
          <InlineInput
            key={createInput.id}
            initialValue={createInput.initialValue}
            entryType={createInput.entryType}
            depth={0}
            onConfirm={handleInlineInputConfirm}
            onCancel={() => setInlineInput(null)}
          />
        </div>
      )}

      {filteredEntries.length === 0 && !createInput ? (
        <div className="text-sm text-gray-500 dark:text-gray-400 italic text-center py-8">
          {t('files.emptyFolder')}
        </div>
      ) : (
        <div className="grid grid-cols-5 sm:grid-cols-7 md:grid-cols-9 gap-1">
          {/* ".." parent directory entry */}
          {currentPath !== '.' && (
            <div
              data-grid-item
              role="button"
              tabIndex={0}
              className="group relative flex flex-col items-center gap-1 p-2 rounded-lg cursor-pointer transition-colors hover:bg-gray-100 dark:hover:bg-surface-subtle/50"
              onClick={() => {
                const parentPath = currentPath.includes('/') ? currentPath.substring(0, currentPath.lastIndexOf('/')) : '.';
                onNavigate(parentPath);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  const parentPath = currentPath.includes('/') ? currentPath.substring(0, currentPath.lastIndexOf('/')) : '.';
                  onNavigate(parentPath);
                }
              }}
            >
              <Folder className="w-8 h-8 text-blue-500 dark:text-blue-400" />
              <span className="text-xs text-center w-full truncate text-gray-500 dark:text-gray-300">{t('files.parentDir')}</span>
            </div>
          )}
          {filteredEntries.map((entry) => {
            const fullPath = currentPath === '.' ? entry.name : `${currentPath}/${entry.name}`;
            const isCurrentOpen = openFilePath === fullPath;
            const isRenaming = inlineInput?.mode === 'rename' && inlineInput.targetPath === fullPath;

            if (isRenaming) {
              return (
                <GridInlineRename
                  // A rename box per input ('/' never appears in a name)
                  key={`${entry.name}/${inlineInput!.id}`}
                  entryType={entry.type}
                  initialValue={inlineInput!.initialValue}
                  onConfirm={handleInlineInputConfirm}
                  onCancel={() => setInlineInput(null)}
                />
              );
            }

            return (
              <div
                key={entry.name}
                data-grid-item
                role="button"
                tabIndex={0}
                className={`group relative flex flex-col items-center gap-1 p-2 rounded-lg cursor-pointer select-none [-webkit-touch-callout:none] transition-colors hover:bg-gray-100 dark:hover:bg-surface-subtle/50 ${
                  isCurrentOpen ? 'bg-blue-50 dark:bg-blue-900/20 ring-1 ring-blue-300 dark:ring-blue-700' : ''
                } ${cutPath === fullPath ? 'opacity-50' : ''}`}
                onClick={() => handleItemClick(entry)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleItemClick(entry); }}
                onContextMenu={(e) => handleContextMenu(e, entry)}
                onTouchStart={(e) => handleItemTouchStart(e, entry)}
                onTouchMove={handleItemTouchMove}
                onTouchEnd={handleItemTouchEnd}
                onTouchCancel={cancelLongPress}
              >
                {entry.type === 'directory' ? (
                  <Folder className="w-8 h-8 text-blue-500 dark:text-blue-400" />
                ) : (
                  <File className="w-8 h-8 text-gray-500 dark:text-gray-400" />
                )}
                <span className={`text-xs text-center w-full truncate ${
                  isCurrentOpen ? 'text-blue-600 dark:text-blue-400' : 'text-gray-700 dark:text-gray-200'
                }`}>
                  {entry.name}
                </span>

                {enableContextMenu && (
                  <button
                    className="absolute top-1 right-1 p-0.5 rounded opacity-0 group-hover:opacity-100 hover:bg-gray-200 dark:hover:bg-surface-hover transition-opacity"
                    onClick={(e) => handleMenuButtonClick(e, entry)}
                    aria-label={t('files.moreMenu')}
                  >
                    <MoreVertical className="w-3 h-3 text-gray-400" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Context menu */}
      {contextMenu && (
        <FileTreeContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          targetType={contextMenu.targetType}
          onNewFile={() => handleNewEntry('file')}
          onNewFolder={() => handleNewEntry('directory')}
          // The background menu's target is the folder being viewed (the project root
          // at the top): it creates and pastes into it, never copies, cuts, renames or
          // deletes it — that folder is an entry of its parent's view.
          onRename={contextMenu.isBackground ? undefined : () => handleStartRename()}
          onDelete={contextMenu.isBackground ? undefined : () => handleStartDelete()}
          onClose={() => setContextMenu(null)}
          onCopy={onCopy && !contextMenu.isBackground ? () => { onCopy(contextMenu.targetPath); setContextMenu(null); } : undefined}
          onCut={onCut && !contextMenu.isBackground ? () => { onCut(contextMenu.targetPath); setContextMenu(null); } : undefined}
          onPaste={onPaste ? () => {
            const pasteDir = contextMenu.targetType === 'directory' ? contextMenu.targetPath : currentPath;
            onPaste(pasteDir).catch(() => {}).finally(() => loadDirectory());
            setContextMenu(null);
          } : undefined}
          onDownload={onDownload ? () => { onDownload(contextMenu.targetPath); setContextMenu(null); } : undefined}
          hasClipboard={hasClipboard}
        />
      )}

      {/* Delete confirm dialog */}
      {deleteConfirm && (
        <DeleteConfirmDialog
          name={deleteConfirm.name}
          type={deleteConfirm.type}
          onConfirm={handleDeleteConfirm}
          onCancel={() => setDeleteConfirm(null)}
        />
      )}
    </div>
  );
}
