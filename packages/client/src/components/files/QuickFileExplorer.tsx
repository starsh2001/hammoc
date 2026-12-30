/**
 * QuickFileExplorer - Content-only panel for quick file browsing (rendered inside QuickPanel)
 * [Source: Story 14.1 - Task 1, Story 14.2 - Tasks 2-3, Story 19.1 - Task 5]
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import { Search, X, File, Folder, Loader2, Clock, ExternalLink, Eye, EyeOff, RefreshCw } from 'lucide-react';
import type { FileSearchResult } from '@hammoc/shared';

import { FileTree, HIDDEN_PATTERNS } from './FileTree.js';
import { useFileStore } from '../../stores/fileStore.js';
import { useFolderRevealStore, folderAndAncestors, isFreshFolderReveal } from '../../stores/folderRevealStore.js';
import { openFileInViewer } from '../../utils/fileOpenUtils.js';
import { fileSystemApi } from '../../services/api/fileSystem.js';
import { projectsApi } from '../../services/api/projects.js';

const EMPTY_RECENT_FILES: string[] = [];

interface QuickFileExplorerProps {
  projectSlug: string;
}

export function QuickFileExplorer({
  projectSlug,
}: QuickFileExplorerProps) {
  const { t } = useTranslation('common');
  const { sessionId } = useParams<{ sessionId: string }>();

  // Search state
  const [searchText, setSearchText] = useState('');
  const [searchResults, setSearchResults] = useState<FileSearchResult[] | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [showHidden, setShowHidden] = useState(false);
  // The tree has no change feed (the server watches open files only), so a person
  // re-reads it here — files a conversation, git or a transition made or removed
  // would otherwise show only after the panel is closed and reopened (SR-C v2 #10).
  const [treeRefresh, setTreeRefresh] = useState(0);
  // Search results take the tree's place; the folders it had open survive that and
  // reset only when the panel closes (RU-12.1.1 v2 verify4 new-24Q).
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());

  // Recent files from store
  const recentFiles = useFileStore((state) => state.recentFiles[sessionId ?? ''] ?? EMPTY_RECENT_FILES);

  // Auto-focus search input on mount (mount = panel open)
  useEffect(() => {
    setSearchText('');
    setSearchResults(null);
    requestAnimationFrame(() => searchInputRef.current?.focus());
  }, []);

  // Story BS-48: a folder link of this project — show it in the tree (search cleared,
  // the folder and those above it expanded, its row focused and scrolled to).
  const revealRequest = useFolderRevealStore((s) => s.request);
  const [reveal, setReveal] = useState<{ path: string } | undefined>(undefined);
  useEffect(() => {
    if (!revealRequest || revealRequest.projectSlug !== projectSlug || !isFreshFolderReveal(revealRequest)) return;
    useFolderRevealStore.getState().takeFolderReveal(revealRequest);
    setSearchText('');
    // A folder under a hidden name (`dist`, `.git`, `node_modules`) shows only with hidden items on.
    if (revealRequest.path.split('/').some((part) => HIDDEN_PATTERNS.includes(part))) setShowHidden(true);
    setExpandedDirs((prev) => new Set([...prev, ...folderAndAncestors(revealRequest.path)]));
    // Read the listings afresh: a folder made since its parent was listed (an agent's new
    // output, the usual reason for the link) would otherwise have no row to reveal.
    setTreeRefresh((n) => n + 1);
    setReveal({ path: revealRequest.path });
  }, [revealRequest, projectSlug]);

  // Debounced search effect (300ms)
  useEffect(() => {
    if (!searchText.trim() || !projectSlug) {
      setSearchResults(null);
      setSearchLoading(false);
      return;
    }

    setSearchLoading(true);
    // Same contract as the explorer tab: a superseded search is cancelled and its
    // late answer dropped, and the hidden-files toggle applies to results too.
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fileSystemApi.searchFiles(projectSlug, searchText.trim(), showHidden, abort.signal);
        if (abort.signal.aborted) return;
        setSearchResults(showHidden
          ? response.results
          : response.results.filter((r) => !r.path.split('/').some((part) => HIDDEN_PATTERNS.includes(part))));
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
  }, [searchText, projectSlug, showHidden]);

  const handleFileSelect = useCallback(
    (path: string) => {
      openFileInViewer(projectSlug, path, { imageSiblings: true });
      if (sessionId) {
        useFileStore.getState().addRecentFile(sessionId, path);
      }
    },
    [projectSlug, sessionId]
  );

  const handleSearchResultClick = useCallback(
    (result: FileSearchResult) => {
      if (result.type === 'file') {
        openFileInViewer(projectSlug, result.path, { imageSiblings: true });
        if (sessionId) {
          useFileStore.getState().addRecentFile(sessionId, result.path);
        }
      }
      setSearchText('');
    },
    [projectSlug, sessionId]
  );

  const isSearching = searchResults !== null || searchLoading;

  // Only show "Open in OS explorer" when accessed from localhost
  const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';

  const handleOpenExplorer = useCallback(async () => {
    if (!projectSlug) return;
    try {
      await projectsApi.openExplorer(projectSlug);
      window.blur();
    } catch {
      // silently ignore in quick panel
    }
  }, [projectSlug]);

  return (
    <div className="flex flex-col h-full">
      {/* Search input + action icons */}
      <div className="flex items-center gap-1.5 px-3 py-2 border-b border-gray-300 dark:border-surface-line">
        <div className="relative flex items-center flex-1 min-w-0">
          <Search className="absolute left-3 w-4 h-4 text-gray-400" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder={t('files.fileSearchPlaceholder')}
            className="w-full pl-9 pr-8 py-1.5 text-sm bg-gray-100 dark:bg-surface-raised
                       dark:text-white border border-gray-300 dark:border-surface-line
                       rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500
                       dark:placeholder-gray-400"
          />
          {searchText && (
            <button
              onClick={() => setSearchText('')}
              className="absolute right-2 w-4 h-4 text-gray-400
                         hover:text-gray-600 cursor-pointer"
              aria-label={t('files.clearSearch')}
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Hidden files toggle */}
        <button
          onClick={() => setShowHidden((prev) => !prev)}
          title={showHidden ? t('files.hideHidden') : t('files.showHidden')}
          className={`inline-flex items-center justify-center w-7 h-7 rounded-lg transition-colors flex-shrink-0 ${
            showHidden
              ? 'bg-blue-100 dark:bg-blue-600 text-blue-700 dark:text-white'
              : 'text-gray-500 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-surface-subtle'
          }`}
          aria-label={showHidden ? t('files.hideHidden') : t('files.showHidden')}
        >
          {showHidden ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
        </button>

        {/* Re-read the tree (SR-C v2 #10) */}
        <button
          onClick={() => setTreeRefresh((n) => n + 1)}
          title={t('files.refreshTree')}
          className="inline-flex items-center justify-center w-7 h-7 rounded-lg transition-colors flex-shrink-0
                     text-gray-500 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-surface-subtle"
          aria-label={t('files.refreshTree')}
          data-testid="quick-file-tree-refresh"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>

        {/* Open in OS explorer (localhost only) */}
        {isLocalhost && (
          <button
            onClick={handleOpenExplorer}
            title={t('files.openInExplorer')}
            className="inline-flex items-center justify-center w-7 h-7 rounded-lg transition-colors flex-shrink-0
                       text-gray-500 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-surface-subtle"
            aria-label={t('files.openInExplorer')}
          >
            <ExternalLink className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {/* Content area */}
      <div className="flex-1 overflow-y-auto">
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
              searchResults?.map((result) => {
                const isDir = result.type === 'directory';
                return (
                  <div
                    key={result.path}
                    role={isDir ? undefined : 'button'}
                    tabIndex={isDir ? undefined : 0}
                    className={`flex items-center gap-2 w-full px-2 py-1.5 rounded text-left
                               transition-colors ${
                                 isDir
                                   ? 'opacity-50 cursor-default'
                                   : 'cursor-pointer hover:bg-gray-100 dark:hover:bg-surface-subtle/50'
                               }`}
                    onClick={() => !isDir && handleSearchResultClick(result)}
                    onKeyDown={(e) => {
                      if (!isDir && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        handleSearchResultClick(result);
                      }
                    }}
                  >
                    {isDir ? (
                      <Folder className="w-4 h-4 text-blue-500 dark:text-blue-400 flex-shrink-0" />
                    ) : (
                      <File className="w-4 h-4 text-gray-500 dark:text-gray-300 flex-shrink-0" />
                    )}
                    <div className="min-w-0 flex-1 overflow-hidden">
                      <span className="block truncate text-sm text-gray-900 dark:text-white">{result.name}</span>
                      {result.path !== result.name && (
                        <span className="text-xs text-gray-500 dark:text-gray-400 ml-2 truncate block">
                          {result.path.substring(0, result.path.length - result.name.length - 1)}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        ) : (
          <>
            {/* Recent files section */}
            {recentFiles.length > 0 && (
              <div className="px-2 py-2 border-b border-gray-300 dark:border-surface-line">
                <div className="flex items-center gap-1.5 px-2 py-1 text-xs font-medium
                                text-gray-500 dark:text-gray-300 uppercase tracking-wider">
                  <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                  {t('files.recentlyOpened')}
                </div>
                {recentFiles.map((filePath) => {
                  const fileName = filePath.includes('/') ? filePath.split('/').pop()! : filePath;
                  const dirPath = filePath.includes('/')
                    ? filePath.substring(0, filePath.lastIndexOf('/'))
                    : '';
                  return (
                    <button
                      key={filePath}
                      className="flex items-center gap-2 w-full px-2 py-1.5 rounded cursor-pointer
                                 transition-colors hover:bg-gray-100 dark:hover:bg-surface-subtle/50 text-left"
                      onClick={() => handleFileSelect(filePath)}
                    >
                      <File className="w-4 h-4 text-gray-500 dark:text-gray-300 flex-shrink-0" />
                      <div className="min-w-0 flex-1 overflow-hidden">
                        <span className="block truncate text-sm text-gray-900 dark:text-white">{fileName}</span>
                        {dirPath && (
                          <span className="text-xs text-gray-500 dark:text-gray-400 ml-2 truncate block">
                            {dirPath}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {/* FileTree */}
            <FileTree
              projectSlug={projectSlug}
              basePath="."
              onFileSelect={handleFileSelect}
              showHidden={showHidden}
              enableContextMenu={false}
              refreshTrigger={treeRefresh}
              expandedDirs={expandedDirs}
              onExpandedDirsChange={setExpandedDirs}
              reveal={reveal}
            />
          </>
        )}
      </div>
    </div>
  );
}
