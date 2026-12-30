/**
 * FileExplorerTab - File explorer tab for project view
 * [Source: Story 13.2 - Task 2]
 * [Extended: Story 13.3 - Task 5 — CRUD callbacks and toast integration]
 * [Extended: Copy/Cut/Paste, Download, Upload support]
 */

import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import { ChevronRight, Search, X, Eye, EyeOff, File, Folder, FolderRoot, Loader2, List, LayoutGrid, Upload, ExternalLink } from 'lucide-react';

import type { FileSearchResult } from '@hammoc/shared';
import { usePreferencesStore } from '../../stores/preferencesStore.js';
import { useFolderRevealStore, folderAndAncestors, isFreshFolderReveal } from '../../stores/folderRevealStore.js';
import { openFileInViewer } from '../../utils/fileOpenUtils.js';

const HIDDEN_PATTERNS = ['.env', '.git', 'node_modules', '.next', '.cache', '__pycache__', '.DS_Store', 'dist', '.turbo'];
import { useToast } from '../../hooks/useToast.js';
import { ToastContainer } from '../common/Toast.js';
import { fileSystemApi } from '../../services/api/fileSystem.js';
import { projectsApi } from '../../services/api/projects.js';
import { FileTree } from './FileTree.js';
import { FileGridView } from './FileGridView.js';

interface ClipboardState {
  path: string;
  operation: 'copy' | 'cut';
}

const CRUD_ERROR_I18N_KEYS: Record<string, string> = {
  FILE_ALREADY_EXISTS: 'files.crudErrors.alreadyExists',
  PARENT_NOT_FOUND: 'files.crudErrors.parentNotFound',
  PROTECTED_PATH: 'files.crudErrors.protectedPath',
  RENAME_TARGET_EXISTS: 'files.crudErrors.targetExists',
  COPY_TARGET_EXISTS: 'files.crudErrors.targetExists',
  COPY_TOO_LARGE: 'files.crudErrors.copyTooLarge',
  PATH_TRAVERSAL: 'files.crudErrors.outsideRoot',
};

export function FileExplorerTab() {
  const { t } = useTranslation('common');
  const { projectSlug } = useParams<{ projectSlug: string }>();

  const getCrudErrorMessage = useCallback((err: unknown, fallbackPrefix: string): string => {
    const apiErr = err as { code?: string; message?: string };
    if (apiErr.code && CRUD_ERROR_I18N_KEYS[apiErr.code]) {
      return `${fallbackPrefix}: ${t(CRUD_ERROR_I18N_KEYS[apiErr.code])}`;
    }
    return `${fallbackPrefix}: ${(err as Error).message}`;
  }, [t]);
  const [filterText, setFilterText] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const defaultViewMode = usePreferencesStore((s) => s.preferences.fileExplorerViewMode ?? 'grid');
  const [viewMode, setViewMode] = useState<'list' | 'grid'>(defaultViewMode);
  const [currentPath, setCurrentPath] = useState('.');
  // Held here, not in the tree: search results and the grid view take the tree's place,
  // and the list view comes back with the folders it had open (RU-12.1.1 v2 #24).
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const { toasts, showToast, removeToast } = useToast();

  // Story BS-48: a folder link of this project — the list view expands down to it and
  // focuses its row, the grid view (and the breadcrumb) enter it; a search is cleared.
  const revealRequest = useFolderRevealStore((s) => s.request);
  const [reveal, setReveal] = useState<{ path: string } | undefined>(undefined);
  useEffect(() => {
    if (!revealRequest || revealRequest.projectSlug !== projectSlug || !isFreshFolderReveal(revealRequest)) return;
    useFolderRevealStore.getState().takeFolderReveal(revealRequest);
    setFilterText('');
    setCurrentPath(revealRequest.path);
    // A folder under a hidden name shows only with hidden items on.
    if (revealRequest.path.split('/').some((part) => HIDDEN_PATTERNS.includes(part))) setShowHidden(true);
    setExpandedDirs((prev) => new Set([...prev, ...folderAndAncestors(revealRequest.path)]));
    // Read the listings afresh — a folder made since its parent was listed has no row yet.
    setRefreshKey((k) => k + 1);
    setReveal({ path: revealRequest.path });
  }, [revealRequest, projectSlug]);

  // Clipboard state for copy/cut/paste
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null);

  // Upload state
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isUploading, setIsUploading] = useState(false);

  // Refresh key to force child component remount after upload
  const [refreshKey, setRefreshKey] = useState(0);

  // Server search state
  const [searchResults, setSearchResults] = useState<FileSearchResult[] | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);

  // Debounced server search
  useEffect(() => {
    if (!filterText.trim() || !projectSlug) {
      setSearchResults(null);
      setSearchLoading(false);
      return;
    }

    setSearchLoading(true);
    // A search the user typed past (or cleared) is cancelled — on the server too,
    // which stops walking the tree — and its answer, if already on the way, dropped.
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fileSystemApi.searchFiles(projectSlug, filterText.trim(), showHidden, abort.signal);
        if (abort.signal.aborted) return;
        const results = showHidden
          ? response.results
          : response.results.filter((r) => {
              const parts = r.path.split('/');
              return !parts.some((part) => HIDDEN_PATTERNS.includes(part));
            });
        setSearchResults(results);
      } catch {
        if (abort.signal.aborted) return;
        setSearchResults([]);
      } finally {
        if (!abort.signal.aborted) setSearchLoading(false);
      }
    }, 300);

    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [filterText, projectSlug, showHidden]);

  const handleFileSelect = useCallback(
    (path: string) => {
      openFileInViewer(projectSlug!, path, { imageSiblings: true });
    },
    [projectSlug],
  );

  const handleSearchResultClick = useCallback(
    (result: FileSearchResult) => {
      if (result.type === 'file') {
        openFileInViewer(projectSlug!, result.path, { imageSiblings: true });
      }
      setFilterText('');
    },
    [projectSlug],
  );

  const handleCreateEntry = useCallback(async (parentPath: string, type: 'file' | 'directory', name: string) => {
    try {
      const fullPath = parentPath === '.' ? name : `${parentPath}/${name}`;
      await fileSystemApi.createEntry(projectSlug!, fullPath, type);
      showToast({ message: type === 'directory' ? t('files.toast.folderCreated', { name }) : t('files.toast.fileCreated', { name }), type: 'success' });
    } catch (err) {
      showToast({ message: getCrudErrorMessage(err, t('files.toast.createFailed')), type: 'error' });
      throw err;
    }
  }, [projectSlug, showToast, t, getCrudErrorMessage]);

  const handleDeleteEntry = useCallback(async (path: string) => {
    try {
      const name = path.includes('/') ? path.split('/').pop()! : path;
      await fileSystemApi.deleteEntry(projectSlug!, path);
      showToast({ message: t('files.toast.deleted', { name }), type: 'success' });
    } catch (err) {
      showToast({ message: getCrudErrorMessage(err, t('files.toast.deleteFailed')), type: 'error' });
      throw err;
    }
  }, [projectSlug, showToast, t, getCrudErrorMessage]);

  const handleRenameEntry = useCallback(async (path: string, newName: string) => {
    try {
      const parentPath = path.includes('/') ? path.substring(0, path.lastIndexOf('/')) : '.';
      const newPath = parentPath === '.' ? newName : `${parentPath}/${newName}`;
      await fileSystemApi.renameEntry(projectSlug!, path, newPath);
      showToast({ message: t('files.toast.renamed', { name: newName }), type: 'success' });
    } catch (err) {
      showToast({ message: getCrudErrorMessage(err, t('files.toast.renameFailed')), type: 'error' });
      throw err;
    }
  }, [projectSlug, showToast, t, getCrudErrorMessage]);

  // --- Copy / Cut / Paste handlers ---

  const handleCopy = useCallback((path: string) => {
    setClipboard({ path, operation: 'copy' });
    const name = path.includes('/') ? path.split('/').pop()! : path;
    showToast({ message: t('files.toast.copied', { name }), type: 'success' });
  }, [showToast, t]);

  const handleCut = useCallback((path: string) => {
    setClipboard({ path, operation: 'cut' });
    const name = path.includes('/') ? path.split('/').pop()! : path;
    showToast({ message: t('files.toast.cut', { name }), type: 'success' });
  }, [showToast, t]);

  const handlePaste = useCallback(async (targetDir: string): Promise<{ sourceDir?: string }> => {
    if (!clipboard || !projectSlug) return {};
    // Capture clipboard state at invocation to avoid stale closure on async completion
    const currentClipboard = clipboard;
    const sourceName = currentClipboard.path.includes('/') ? currentClipboard.path.split('/').pop()! : currentClipboard.path;
    const sourceParent = currentClipboard.path.includes('/')
      ? currentClipboard.path.substring(0, currentClipboard.path.lastIndexOf('/'))
      : '.';

    // Skip if cutting to the same directory
    if (currentClipboard.operation === 'cut' && sourceParent === targetDir) return {};

    const isCut = currentClipboard.operation === 'cut';

    try {
      // Auto-generate unique name when copying to the same directory
      let destName = sourceName;
      if (!isCut && sourceParent === targetDir) {
        // Handle compound extensions like .tar.gz, .tar.bz2, etc.
        const compoundExtMatch = sourceName.match(/^(.+?)(\.tar\.\w+)$/);
        let baseName: string;
        let ext: string;
        if (compoundExtMatch) {
          baseName = compoundExtMatch[1];
          ext = compoundExtMatch[2];
        } else {
          const dotIdx = sourceName.lastIndexOf('.');
          baseName = dotIdx > 0 ? sourceName.substring(0, dotIdx) : sourceName;
          ext = dotIdx > 0 ? sourceName.substring(dotIdx) : '';
        }

        // Find a unique name by checking existing entries
        const listing = await fileSystemApi.listDirectory(projectSlug, targetDir);
        const existingNames = new Set(listing.entries.map(e => e.name));
        destName = `${baseName} - Copy${ext}`;
        let counter = 2;
        while (existingNames.has(destName)) {
          destName = `${baseName} - Copy (${counter})${ext}`;
          counter++;
        }
      }

      const destinationPath = targetDir === '.' ? destName : `${targetDir}/${destName}`;

      if (!isCut) {
        await fileSystemApi.copyEntry(projectSlug, currentClipboard.path, destinationPath);
        showToast({ message: t('files.toast.pasted', { name: destName }), type: 'success' });
      } else {
        // Cut = move (rename to new location)
        await fileSystemApi.renameEntry(projectSlug, currentClipboard.path, destinationPath);
        showToast({ message: t('files.toast.moved', { name: destName }), type: 'success' });
        // Only clear clipboard if it still matches the original cut item
        setClipboard((prev) =>
          prev?.path === currentClipboard.path && prev?.operation === 'cut' ? null : prev
        );
      }
      return isCut && sourceParent !== targetDir ? { sourceDir: sourceParent } : {};
    } catch (err) {
      showToast({ message: getCrudErrorMessage(err, t('files.toast.pasteFailed')), type: 'error' });
      throw err;
    }
  }, [clipboard, projectSlug, showToast, t, getCrudErrorMessage]);

  // --- Download handler ---

  const handleDownload = useCallback(async (path: string) => {
    if (!projectSlug) return;
    const url = fileSystemApi.getDownloadUrl(projectSlug, path);
    try {
      // Verify file is accessible before triggering browser download
      const res = await fetch(url, { method: 'HEAD' });
      if (!res.ok) {
        showToast({ message: t('files.toast.downloadFailed'), type: 'error' });
        return;
      }
      // Use <a> tag for streaming download (no memory buffering)
      const a = document.createElement('a');
      a.href = url;
      a.download = path.includes('/') ? path.split('/').pop()! : path;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch {
      showToast({ message: t('files.toast.downloadFailed'), type: 'error' });
    }
  }, [projectSlug, showToast, t]);

  // --- Upload handler ---

  const isUploadingRef = useRef(false);
  const handleFilesUpload = useCallback(async (files: File[]) => {
    if (files.length === 0 || !projectSlug) return;
    if (isUploadingRef.current) {
      showToast({ message: t('files.toast.uploadInProgress'), type: 'info' });
      return;
    }

    isUploadingRef.current = true;
    setIsUploading(true);
    try {
      const result = await fileSystemApi.uploadFiles(projectSlug, currentPath, files);
      const count = result.files.length;
      showToast({
        message: count === 1
          ? t('files.toast.uploaded', { name: result.files[0].path.split('/').pop()! })
          : t('files.toast.uploadedMultiple', { count }),
        type: 'success',
      });
      // Force child components to refresh directory listing
      setRefreshKey((k) => k + 1);
    } catch (err) {
      showToast({ message: getCrudErrorMessage(err, t('files.toast.uploadFailed')), type: 'error' });
    } finally {
      isUploadingRef.current = false;
      setIsUploading(false);
      // Reset file input so the same file can be uploaded again
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }, [projectSlug, currentPath, showToast, t, getCrudErrorMessage]);

  const handleUploadClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileInputChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    await handleFilesUpload(Array.from(files));
  }, [handleFilesUpload]);

  // --- Ctrl+V paste file handler ---
  const handlePasteFiles = useCallback((e: ClipboardEvent) => {
    const items = e.clipboardData?.files;
    if (!items || items.length === 0) return;
    e.preventDefault();
    handleFilesUpload(Array.from(items));
  }, [handleFilesUpload]);

  // Register Ctrl+V paste listener on the explorer container
  const explorerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = explorerRef.current;
    if (!el) return;
    el.addEventListener('paste', handlePasteFiles);
    return () => el.removeEventListener('paste', handlePasteFiles);
  }, [handlePasteFiles]);

  // Only show "Open in OS explorer" when accessed from localhost
  const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';

  const handleOpenExplorer = useCallback(async () => {
    if (!projectSlug) return;
    try {
      await projectsApi.openExplorer(projectSlug);
      // Blur the browser so the newly opened explorer window becomes visible.
      // Windows prevents background processes from stealing focus, so we
      // yield focus from the foreground (browser) instead.
      window.blur();
    } catch {
      showToast({ message: t('files.toast.openExplorerFailed'), type: 'error' });
    }
  }, [projectSlug, showToast, t]);

  const segments = (() => {
    if (currentPath === '.') {
      return [{ name: t('files.root'), path: '.' }];
    }
    const parts = currentPath.split('/');
    const result = [{ name: t('files.root'), path: '.' }];
    for (let i = 0; i < parts.length; i++) {
      result.push({
        name: parts[i],
        path: parts.slice(0, i + 1).join('/'),
      });
    }
    return result;
  })();

  const isSearching = searchResults !== null || searchLoading;

  // The breadcrumb scrolls sideways instead of squeezing every segment; keep the
  // current folder (last segment) in view whenever the path changes.
  const breadcrumbListRef = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    const list = breadcrumbListRef.current;
    if (list) list.scrollLeft = list.scrollWidth;
  }, [currentPath, isSearching]);

  if (!projectSlug) {
    return (
      <div className="flex items-center justify-center h-full text-gray-500 dark:text-gray-300">
        {t('files.projectNotFound')}
      </div>
    );
  }

  return (
    <div ref={explorerRef} className="flex flex-col h-full" tabIndex={-1}>
      {/* Hidden file input for upload */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleFileInputChange}
      />

      {/* Toolbar — matches the sessions tab style */}
      <div className="sticky top-0 z-[5] bg-white dark:bg-surface-page border-b border-gray-300 dark:border-surface-line">
        {/* Below sm the breadcrumb gets its own full-width line above the search/actions
            row — sharing one line with the fixed-width actions left it ~60px on phones. */}
        <div className="flex flex-col gap-2 px-4 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          {/* Breadcrumb — left side */}
          {!isSearching ? (
            <nav aria-label={t('files.breadcrumb')} className="flex-shrink min-w-0">
              {/* Segments never shrink (a squeezed segment collapsed to nothing while its
                  chevron spilled over its neighbours); the list scrolls sideways instead and
                  is kept scrolled to the current folder. Ancestors are capped so deep paths
                  stay short; the current folder may take the full width. */}
              <ol
                ref={breadcrumbListRef}
                className="flex items-center gap-0.5 text-xs overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              >
                {segments.map((seg, i) => (
                  <li
                    key={seg.path}
                    className={`flex items-center gap-0.5 flex-shrink-0${i === segments.length - 1 ? ' max-w-full min-w-0' : ''}`}
                  >
                    {i > 0 && (
                      <ChevronRight className="w-3 h-3 text-gray-400 dark:text-gray-500 flex-shrink-0" aria-hidden="true" />
                    )}
                    {i === segments.length - 1 ? (
                      <span className="inline-flex items-center gap-1 min-w-0 font-medium text-gray-800 dark:text-gray-200" aria-current="page">
                        {i === 0 && <FolderRoot className="w-3.5 h-3.5 text-gray-500 dark:text-gray-400 flex-shrink-0" />}
                        <span className="truncate">{seg.name}</span>
                      </span>
                    ) : (
                      <button
                        onClick={() => setCurrentPath(seg.path)}
                        title={seg.name}
                        className="inline-flex items-center gap-1 max-w-[10rem] text-gray-500 dark:text-gray-300
                          hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
                      >
                        {i === 0 && <FolderRoot className="w-3.5 h-3.5 flex-shrink-0" />}
                        <span className="truncate">{seg.name}</span>
                      </button>
                    )}
                  </li>
                ))}
              </ol>
            </nav>
          ) : (
            <div className="hidden sm:block!" />
          )}

          {/* Actions — right side */}
          <div className="flex items-center justify-end gap-1 flex-shrink-0">
            {/* Search input */}
            <div className="relative flex items-center">
              <Search className="absolute left-2.5 w-3.5 h-3.5 text-gray-400 pointer-events-none" aria-hidden="true" />
              <input
                type="text"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder={t('files.searchPlaceholder')}
                className="w-36 sm:w-44 pl-8 pr-7 py-1.5 text-xs bg-gray-100 dark:bg-surface-raised dark:text-white
                  border border-gray-300 dark:border-surface-line rounded-lg
                  focus:outline-none focus:ring-1 focus:ring-blue-500 focus:w-40 sm:focus:w-56
                  dark:placeholder-gray-400 transition-all"
              />
              {filterText && (
                <button
                  onClick={() => setFilterText('')}
                  className="absolute right-2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
                  aria-label={t('files.clearSearch')}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="w-px h-5 bg-gray-200 dark:bg-surface-subtle mx-1" />

            {/* Upload button */}
            <button
              onClick={handleUploadClick}
              disabled={isUploading}
              title={t('files.upload')}
              className="inline-flex items-center justify-center w-7 h-7 rounded-lg transition-colors
                text-gray-500 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-surface-subtle disabled:opacity-50"
              aria-label={t('files.upload')}
            >
              {isUploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
            </button>

            {/* Hidden files toggle */}
            <button
              onClick={() => setShowHidden((prev) => !prev)}
              title={showHidden ? t('files.hideHidden') : t('files.showHidden')}
              className={`inline-flex items-center justify-center w-7 h-7 rounded-lg transition-colors ${
                showHidden
                  ? 'bg-blue-100 dark:bg-blue-600 text-blue-700 dark:text-white'
                  : 'text-gray-500 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-surface-subtle'
              }`}
              aria-label={showHidden ? t('files.hideHidden') : t('files.showHidden')}
            >
              {showHidden ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
            </button>

            {/* View mode toggle */}
            <button
              onClick={() => setViewMode((prev) => (prev === 'list' ? 'grid' : 'list'))}
              title={viewMode === 'list' ? t('files.gridView') : t('files.listView')}
              className="inline-flex items-center justify-center w-7 h-7 rounded-lg transition-colors
                text-gray-500 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-surface-subtle"
              aria-label={viewMode === 'list' ? t('files.gridView') : t('files.listView')}
            >
              {viewMode === 'list' ? <LayoutGrid className="w-3.5 h-3.5" /> : <List className="w-3.5 h-3.5" />}
            </button>

            {/* Open in OS explorer (localhost only) */}
            {isLocalhost && (
              <>
                <div className="w-px h-5 bg-gray-200 dark:bg-surface-subtle mx-1" />
                <button
                  onClick={handleOpenExplorer}
                  title={t('files.openInExplorer')}
                  className="inline-flex items-center justify-center w-7 h-7 rounded-lg transition-colors
                    text-gray-500 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-surface-subtle"
                  aria-label={t('files.openInExplorer')}
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Content: Search results or FileTree — click focuses container for Ctrl+V paste,
          except inside a text field: taking its focus would blur-confirm (or cancel)
          the name being typed into an inline create/rename input. */}
      <div
        className="flex-1 overflow-auto min-h-0 grid grid-cols-1"
        onClick={(e) => {
          if (e.target instanceof Element && e.target.closest('input, textarea, [contenteditable="true"]')) return;
          explorerRef.current?.focus();
        }}
      >
        {isSearching ? (
          <div className="px-2">
            {searchLoading ? (
              <div className="flex items-center gap-2 px-2 py-4 text-sm text-gray-500 dark:text-gray-300 justify-center">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>{t('files.searching')}</span>
              </div>
            ) : searchResults && searchResults.length === 0 ? (
              <div className="px-2 py-4 text-sm text-gray-500 dark:text-gray-300 text-center">
                {t('files.noResults')}
              </div>
            ) : (
              searchResults?.map((result) => (
                <button
                  key={result.path}
                  className="flex items-center gap-2 w-full px-2 py-1.5 rounded cursor-pointer transition-colors hover:bg-gray-100 dark:hover:bg-surface-subtle/50 text-left"
                  onClick={() => handleSearchResultClick(result)}
                >
                  {result.type === 'directory' ? (
                    <Folder className="w-4 h-4 text-blue-500 dark:text-blue-400 flex-shrink-0" />
                  ) : (
                    <File className="w-4 h-4 text-gray-500 dark:text-gray-300 flex-shrink-0" />
                  )}
                  <div className="min-w-0 flex-1 truncate">
                    <span className="text-sm text-gray-900 dark:text-white">{result.name}</span>
                    {result.path !== result.name && (
                      <span className="text-xs text-gray-500 dark:text-gray-400 ml-2 truncate">
                        {result.path.substring(0, result.path.length - result.name.length - 1)}
                      </span>
                    )}
                  </div>
                </button>
              ))
            )}
          </div>
        ) : viewMode === 'grid' ? (
          <FileGridView
            projectSlug={projectSlug}
            currentPath={currentPath}
            showHidden={showHidden}
            onFileSelect={handleFileSelect}
            onNavigate={setCurrentPath}
            enableContextMenu={true}
            onCreateEntry={handleCreateEntry}
            onDeleteEntry={handleDeleteEntry}
            onRenameEntry={handleRenameEntry}
            onCopy={handleCopy}
            onCut={handleCut}
            onPaste={handlePaste}
            onDownload={handleDownload}
            hasClipboard={clipboard !== null}
            cutPath={clipboard?.operation === 'cut' ? clipboard.path : undefined}
            refreshTrigger={refreshKey}
            onFileDrop={handleFilesUpload}
            isUploading={isUploading}
          />
        ) : (
          <FileTree
            projectSlug={projectSlug}
            basePath="."
            onFileSelect={handleFileSelect}
            showHidden={showHidden}
            onNavigate={setCurrentPath}
            enableContextMenu={true}
            onCreateEntry={handleCreateEntry}
            onDeleteEntry={handleDeleteEntry}
            onRenameEntry={handleRenameEntry}
            onCopy={handleCopy}
            onCut={handleCut}
            onPaste={handlePaste}
            onDownload={handleDownload}
            hasClipboard={clipboard !== null}
            cutPath={clipboard?.operation === 'cut' ? clipboard.path : undefined}
            refreshTrigger={refreshKey}
            expandedDirs={expandedDirs}
            onExpandedDirsChange={setExpandedDirs}
            reveal={reveal}
          />
        )}
      </div>

      {/* Toast notifications */}
      <ToastContainer toasts={toasts} onClose={removeToast} />
    </div>
  );
}
