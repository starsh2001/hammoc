/**
 * TextEditor Component
 * Fullscreen overlay text editor for file editing
 * [Source: Story 11.3 - Task 3]
 */

import { useState, useEffect, useCallback, useRef, useMemo, lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import type { EditorView } from '@codemirror/view';
import { FileText, X, Loader2, Eye, Pencil, Download, AlertTriangle, Lock } from 'lucide-react';
import { toast } from 'sonner';

import { useFileStore } from '../../stores/fileStore';
import { fileSystemApi } from '../../services/api/fileSystem';
import { usePanelStore } from '../../stores/panelStore';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useOverlayBackHandler } from '../../hooks/useOverlayBackHandler';
import { useOverlayEscape } from '../../hooks/useOverlayEscape';
import { useTheme } from '../../hooks/useTheme';
import { useFileWatcher } from '../../hooks/useFileWatcher';
import { ConfirmModal } from '../ConfirmModal';
import { MarkdownPreview } from './MarkdownPreview';
import { HtmlPreview } from './HtmlPreview';
import { isMarkdownPath, isHtmlPath } from '../../utils/languageDetect';
import { useLanguageExtension } from '../../utils/languageExtension';
import { loadChunk } from '../../utils/chunkReload';

// The editor core (react-codemirror + the CodeMirror view/theme it carries) is fetched when a
// file is first opened — this component is mounted globally, so a static import would pin it
// into the entry chunk.
const LazyCodeMirror = lazy(() => loadChunk('editor:codemirror', () => import('./WrappedCodeMirror')));

// Compact human-readable byte size (1024-base): "104 B", "5.0 MB", "1.2 GB".
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[i]}`;
}

export function TextEditor() {
  const {
    openFile,
    content,
    isDirty,
    isLoading,
    isSaving,
    isLarge,
    readOnly,
    error,
    isMarkdownPreview,
    externalStatus,
    fileSize,
    saveFile,
    closeEditor,
    setContent,
    resetError,
    openFileInEditor,
    openLargeFileInFull,
    toggleMarkdownPreview,
    pendingNavigation,
    confirmPendingNavigation,
    cancelPendingNavigation,
    reloadFromDisk,
    dismissExternalChange,
  } = useFileStore();

  useFileWatcher();

  const { t } = useTranslation('common');
  const [showConfirm, setShowConfirm] = useState(false);
  // The user answered "keep closed" to the large-file prompt for the file now open
  const [largeDeclined, setLargeDeclined] = useState(false);
  const editorRef = useRef<EditorView | null>(null);
  const lastFileRef = useRef<{ projectSlug: string; path: string } | null>(null);

  const { resolvedTheme } = useTheme();

  // Adjust editor position when quick panel is open as sidebar
  const isMobile = useIsMobile();
  const activePanel = usePanelStore((s) => s.activePanel);
  const panelWidth = usePanelStore((s) => s.panelWidth);
  const panelSide = usePanelStore((s) => s.panelSide);
  const MIN_CONTENT_WIDTH = 480;
  const [windowWidth, setWindowWidth] = useState(
    () => typeof window !== 'undefined' ? window.innerWidth : 1024
  );
  useEffect(() => {
    const handleResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);
  const panelOverlay = isMobile || (activePanel !== null && windowWidth - panelWidth < MIN_CONTENT_WIDTH);
  const editorInset = !panelOverlay && activePanel ? panelWidth : 0;

  const isMarkdownFile = openFile ? isMarkdownPath(openFile.path) : false;
  const isHtmlFile = openFile ? isHtmlPath(openFile.path) : false;
  const isPreviewable = isMarkdownFile || isHtmlFile;

  // The file opens as plain text; the grammar is reconfigured in when its chunk arrives, which
  // keeps the document, selection and scroll (react-codemirror reconfigures, not remounts).
  const language = useLanguageExtension(openFile?.path ?? null);
  const extensions = useMemo(() => (language ? [language] : []), [language]);

  const handleSave = useCallback(async (options?: { overwrite?: boolean }) => {
    if (!isDirty || isSaving) return;
    const success = await saveFile(options);
    if (success) {
      toast.success(t('editor.fileSaved'));
      return;
    }
    // Let the inline banner communicate stale-write conflicts — avoid a
    // duplicate toast so the user only sees one prompt.
    if (useFileStore.getState().externalStatus !== 'saveConflict') {
      toast.error(t('editor.fileSaveFailed'));
    }
  }, [isDirty, isSaving, saveFile, t]);

  const handleReload = useCallback(async () => {
    await reloadFromDisk();
    toast.success(t('editor.reloadedFromDisk'));
  }, [reloadFromDisk, t]);

  const handleClose = useCallback(() => {
    if (pendingNavigation) {
      cancelPendingNavigation();
    }
    if (isDirty) {
      setShowConfirm(true);
    } else {
      closeEditor();
    }
  }, [isDirty, closeEditor, pendingNavigation, cancelPendingNavigation]);

  // Track last opened file for reopen via forward navigation
  useEffect(() => {
    if (openFile) {
      lastFileRef.current = { ...openFile };
    }
    // Every open asks again about a large file
    setLargeDeclined(false);
  }, [openFile]);

  const showLargePrompt = isLarge && !largeDeclined && !isLoading;

  const handleReopen = useCallback(() => {
    if (lastFileRef.current) {
      openFileInEditor(lastFileRef.current.projectSlug, lastFileRef.current.path);
    }
  }, [openFileInEditor]);

  // Close/reopen overlay on browser back/forward navigation
  useOverlayBackHandler(!!openFile, handleClose, handleReopen);

  // Ctrl+S / Cmd+S save
  useEffect(() => {
    if (!openFile) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        handleSave();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [openFile, handleSave]);

  // Escape closes the editor when it is the topmost overlay
  useOverlayEscape(!!openFile, () => {
    // Pending navigation / large-file ConfirmModal is open — let it handle its own Escape
    if (pendingNavigation || showLargePrompt) return;
    if (showConfirm) {
      setShowConfirm(false);
      return;
    }
    handleClose();
  });

  // Body scroll lock
  useEffect(() => {
    if (!openFile) return;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, [openFile]);

  // Restore editor focus when switching from preview to edit mode
  useEffect(() => {
    if (!isMarkdownPreview && isPreviewable) {
      editorRef.current?.focus();
    }
  }, [isMarkdownPreview, isPreviewable]);

  // Scroll to target line when editor is created
  const handleEditorCreated = useCallback((view: EditorView) => {
    editorRef.current = view;
    const line = useFileStore.getState().targetLine;
    if (!line) return;
    // Wait a frame for CodeMirror to finish layout
    requestAnimationFrame(() => {
      try {
        const clampedLine = Math.min(line, view.state.doc.lines);
        const docLine = view.state.doc.line(clampedLine);
        // EditorView is only in the lazily loaded editor chunk — reach its static through the instance
        const { scrollIntoView } = view.constructor as typeof EditorView;
        view.dispatch({
          selection: { anchor: docLine.from },
          effects: scrollIntoView(docLine.from, { y: 'start', yMargin: 8 }),
        });
      } catch {
        // Line number out of range — ignore
      }
      useFileStore.setState({ targetLine: null });
    });
  }, []);

  if (!openFile) return null;

  const filePath = openFile.path;

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/50 z-[55] transition-[left,right] duration-300 ease-in-out"
        style={panelSide === 'right' ? { right: editorInset } : { left: editorInset }}
        onClick={(e) => {
          e.stopPropagation();
          handleClose();
        }}
      />

      {/* Editor Panel */}
      <div
        className="fixed inset-0 z-[60] flex flex-col bg-white dark:bg-surface-page transition-[left,right] duration-300 ease-in-out"
        style={panelSide === 'right' ? { right: editorInset } : { left: editorInset }}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-2 border-b border-gray-300 dark:border-surface-line bg-gray-50 dark:bg-surface-raised">
          <div className="flex items-center gap-2 min-w-0">
            <FileText className="w-4 h-4 shrink-0 text-gray-500 dark:text-gray-300" />
            <span className="truncate text-sm font-mono text-gray-700 dark:text-gray-200">
              {filePath}
            </span>
            {isDirty && (
              <span className="text-xs font-bold text-amber-500 shrink-0">M</span>
            )}
            {readOnly && (
              <span
                className="inline-flex items-center gap-1 shrink-0 text-xs text-gray-500 dark:text-gray-400"
                title={t('editor.readOnlyHint')}
                data-testid="editor-read-only"
              >
                <Lock className="w-3.5 h-3.5" />
                {t('editor.readOnlyBadge')}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 ml-3 shrink-0">
            {isPreviewable && (
              <button
                onClick={toggleMarkdownPreview}
                className="flex items-center gap-1 px-3 py-1 text-sm font-medium whitespace-nowrap text-gray-700 dark:text-gray-200 bg-gray-100 dark:bg-surface-subtle hover:bg-gray-200 dark:hover:bg-surface-hover rounded transition-colors"
                title={isMarkdownPreview ? t('editor.editMode') : t('editor.previewLabel')}
                aria-label={isMarkdownPreview ? t('editor.editMode') : t('editor.previewLabel')}
              >
                {isMarkdownPreview ? (
                  <>
                    <Pencil className="w-4 h-4" />
                    <span>{t('editor.editLabel')}</span>
                  </>
                ) : (
                  <>
                    <Eye className="w-4 h-4" />
                    <span>{t('editor.previewLabel')}</span>
                  </>
                )}
              </button>
            )}
            <button
              onClick={() => handleSave()}
              disabled={!isDirty || isSaving || readOnly}
              title={t('editor.saveShortcut')}
              className="px-3 py-1 text-sm font-medium whitespace-nowrap text-white bg-blue-600 hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600 rounded disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              {isSaving ? t('editor.saving') : t('editor.save')}
            </button>
            <button
              onClick={handleClose}
              className="p-1 rounded hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300"
              aria-label={t('editor.close')}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Editor Body */}
        {isLoading ? (
          <div className="flex-1 flex items-center justify-center">
            <Loader2 className="w-8 h-8 animate-spin text-gray-400" />
            <span className="ml-2 text-sm text-gray-500 dark:text-gray-300">
              {t('editor.loadingFile')}
            </span>
          </div>
        ) : error ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-4 text-gray-500 dark:text-gray-400">
            <p className="max-w-full">{error}</p>
            {error === t('notification:file.binaryNotEditable') ? (
              <>
                {fileSize !== null && (
                  <p className="text-xs text-gray-400 dark:text-gray-500" data-testid="binary-file-size">
                    {formatBytes(fileSize)}
                  </p>
                )}
                <a
                  href={fileSystemApi.getDownloadUrl(openFile.projectSlug, openFile.path)}
                  download
                  className="inline-flex items-center gap-2 px-4 py-2 bg-blue-500 text-white rounded hover:bg-blue-600 transition-colors"
                >
                  <Download className="w-4 h-4" />
                  {t('files.download')}
                </a>
              </>
            ) : (
              <button
                onClick={() => {
                  resetError();
                  openFileInEditor(openFile.projectSlug, openFile.path);
                }}
                className="px-4 py-2 bg-blue-500 text-white rounded hover:bg-blue-600 transition-colors"
              >
                {t('button.retry')}
              </button>
            )}
          </div>
        ) : isLarge ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-4 text-gray-500 dark:text-gray-400" data-testid="large-file-panel">
            <p className="max-w-full text-center px-4">{t('editor.largeFileNotOpened')}</p>
            {fileSize !== null && (
              <p className="text-xs text-gray-400 dark:text-gray-500">{formatBytes(fileSize)}</p>
            )}
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                onClick={() => openLargeFileInFull()}
                className="px-4 py-2 bg-blue-500 text-white rounded hover:bg-blue-600 transition-colors"
              >
                {t('editor.largeFileOpen')}
              </button>
              <a
                href={fileSystemApi.getDownloadUrl(openFile.projectSlug, openFile.path)}
                download
                className="inline-flex items-center gap-2 px-4 py-2 text-gray-700 dark:text-gray-200 bg-gray-100 dark:bg-surface-subtle hover:bg-gray-200 dark:hover:bg-surface-hover rounded transition-colors"
              >
                <Download className="w-4 h-4" />
                {t('files.download')}
              </a>
            </div>
          </div>
        ) : (
          <>
            {externalStatus !== 'synced' && (
              <div
                role="alert"
                className={
                  externalStatus === 'saveConflict' || externalStatus === 'externalDelete'
                    ? 'flex items-center gap-3 px-4 py-2 bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 text-xs border-b border-red-200 dark:border-red-800'
                    : 'flex items-center gap-3 px-4 py-2 bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 text-xs border-b border-amber-200 dark:border-amber-800'
                }
              >
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span className="flex-1">
                  {externalStatus === 'externalDelete'
                    ? t('editor.externalDeleted')
                    : externalStatus === 'saveConflict'
                    ? t('editor.saveConflict')
                    : isDirty
                    ? t('editor.externalChangedDirty')
                    : t('editor.externalChanged')}
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  {externalStatus !== 'externalDelete' && (
                    <button
                      onClick={handleReload}
                      className="px-2 py-1 rounded text-xs font-medium bg-white dark:bg-surface-subtle hover:bg-gray-100 dark:hover:bg-surface-hover text-gray-700 dark:text-gray-200 transition-colors"
                    >
                      {t('editor.reloadFromDisk')}
                    </button>
                  )}
                  {externalStatus === 'saveConflict' && (
                    <button
                      onClick={() => handleSave({ overwrite: true })}
                      className="px-2 py-1 rounded text-xs font-medium bg-red-600 hover:bg-red-700 text-white transition-colors"
                    >
                      {t('editor.saveOverwrite')}
                    </button>
                  )}
                  {externalStatus === 'externalChange' && (
                    <button
                      onClick={dismissExternalChange}
                      className="px-2 py-1 rounded text-xs font-medium bg-white dark:bg-surface-subtle hover:bg-gray-100 dark:hover:bg-surface-hover text-gray-700 dark:text-gray-200 transition-colors"
                    >
                      {t('editor.dismiss')}
                    </button>
                  )}
                  {externalStatus === 'externalDelete' && (
                    <button
                      onClick={dismissExternalChange}
                      className="px-2 py-1 rounded text-xs font-medium bg-white dark:bg-surface-subtle hover:bg-gray-100 dark:hover:bg-surface-hover text-gray-700 dark:text-gray-200 transition-colors"
                    >
                      {t('editor.dismiss')}
                    </button>
                  )}
                </div>
              </div>
            )}
            {isMarkdownPreview && isMarkdownFile ? (
              <MarkdownPreview content={content} />
            ) : isMarkdownPreview && isHtmlFile ? (
              <HtmlPreview content={content} />
            ) : (
              <div
                className="flex-1 min-h-0 [&_.cm-editor]:h-full [&_.cm-scroller]:!overflow-auto"
                aria-label={t('editor.editingAria', { path: filePath })}
              >
                <Suspense fallback={
                  <div className="h-full flex items-center justify-center">
                    <Loader2 className="w-8 h-8 animate-spin text-gray-400" />
                    <span className="ml-2 text-sm text-gray-500 dark:text-gray-300">
                      {t('editor.loadingEditor')}
                    </span>
                  </div>
                }>
                  <LazyCodeMirror
                    value={content}
                    extensions={extensions}
                    theme={resolvedTheme === 'dark' ? 'dark' : 'light'}
                    onChange={(value: string) => setContent(value)}
                    onCreateEditor={handleEditorCreated}
                    readOnly={readOnly}
                    editable={!readOnly}
                    height="100%"
                    style={{ height: '100%' }}
                    basicSetup={{
                      lineNumbers: true,
                      highlightActiveLine: true,
                      tabSize: 2,
                      foldGutter: false,
                    }}
                  />
                </Suspense>
              </div>
            )}
          </>
        )}
      </div>

      {/* Confirm Dialog */}
      <ConfirmModal
        isOpen={showConfirm}
        title={t('editor.unsavedTitle')}
        message={t('editor.unsavedCloseMessage')}
        confirmText={t('editor.closeWithoutSaving')}
        cancelText={t('button.cancel')}
        variant="danger"
        onConfirm={() => {
          closeEditor();
          setShowConfirm(false);
        }}
        onCancel={() => setShowConfirm(false)}
      />

      {/* Large File Dialog — open the whole text, or keep it closed (download only, like a binary file) */}
      <ConfirmModal
        isOpen={showLargePrompt}
        title={t('editor.largeFileTitle')}
        message={t('editor.largeFileMessage', { size: fileSize !== null ? formatBytes(fileSize) : '' })}
        confirmText={t('editor.largeFileOpen')}
        cancelText={t('editor.largeFileKeepClosed')}
        onConfirm={() => openLargeFileInFull()}
        onCancel={() => setLargeDeclined(true)}
      />

      {/* Pending Navigation Confirm Dialog */}
      <ConfirmModal
        isOpen={!!pendingNavigation}
        title={t('editor.unsavedTitle')}
        message={t('editor.unsavedOpenMessage', { path: pendingNavigation?.path ?? '' })}
        confirmText={t('editor.openWithoutSaving')}
        cancelText={t('button.cancel')}
        variant="danger"
        onConfirm={confirmPendingNavigation}
        onCancel={cancelPendingNavigation}
      />
    </>
  );
}
