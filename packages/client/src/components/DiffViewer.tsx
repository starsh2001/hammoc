/**
 * DiffViewer Component
 * Story 6.1: Diff Viewer Component
 *
 * Displays file changes using CodeMirror 6 MergeView (side-by-side)
 * or unifiedMergeView (inline)
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { MergeView, unifiedMergeView, getChunks, getOriginalDoc, type Chunk } from '@codemirror/merge';
import { EditorView } from '@codemirror/view';
import { Compartment, EditorState, type Extension, type Text } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { FileText, X, Loader2, AlertCircle, AlertTriangle, Columns2, Rows2, ChevronUp, ChevronDown } from 'lucide-react';

import { useTheme } from '../hooks/useTheme';
import { useDiffLayout } from '../hooks/useDiffLayout';
import { useOverlayBackHandler } from '../hooks/useOverlayBackHandler';
import { useOverlayEscape } from '../hooks/useOverlayEscape';
import { usePanelStore } from '../stores/panelStore';
import { useIsMobile } from '../hooks/useIsMobile';
import { useTranslation } from 'react-i18next';
import { useLanguageExtension } from '../utils/languageExtension';
import { formatNumber } from '../utils/formatters';
import { alignTrailingNewlines, changedLineSpan } from '../utils/lineDiff';

export interface DiffViewerProps {
  /** Original file path (required) */
  filePath: string;
  /** Content before changes (required) */
  original: string;
  /** Content after changes (required) */
  modified: string;
  /** Layout mode @default 'side-by-side' */
  layout?: 'side-by-side' | 'inline';
  /** Enable responsive layout via useDiffLayout hook @default true */
  responsiveLayout?: boolean;
  /** Read-only mode @default true */
  readOnly?: boolean;
  /** Fullscreen mode @default false */
  fullscreen?: boolean;
  /** Close callback @default undefined */
  onClose?: () => void;
  /** Reopen callback for browser forward navigation */
  onReopen?: () => void;
  /** Test-only: Force error state for testing */
  _testForceError?: boolean;
}

// Threshold above which the diff panel shows an opt-in "Load all" gate
// instead of rendering immediately. CodeMirror MergeView's virtual scroller
// keeps the visible-row cost roughly flat regardless of file size, so a low
// bar fires on files that actually render with no interaction blocking.
//
// Frame-lag benchmark (Windows + Chrome 147, Playwright MCP browser; RAF
// sampling for 5–20s post-click, 16.67ms is the 60fps baseline):
//
//    file size  | max frame lag | frames >50ms | frames >100ms
//    -----------+---------------+--------------+--------------
//    10k–100k   |  20–47 ms     |  0           |  0
//    200k       |     83 ms     |  1           |  0
//    500k       |    154 ms     |  2           |  1
//    1M         |    270 ms     |  2           |  2
//
// Through 100k there is no perceivable jank. 200k is where "noticeable"
// starts. Bar is set at 200k: real refactors and generated-file diffs pass
// without a modal, and only the extreme cases (minified bundles, snapshot
// fixtures) hit the gate. Slower devices may see 2× these figures, so this
// still leaves headroom under the 300ms "clearly sluggish" line.
export const LARGE_FILE_THRESHOLD = 200000;

// Line count alone misses minified bundles: a few enormous lines, each of which line
// wrapping has to lay out whole once it scrolls into view. A line this long gates the
// diff too (ordinary source, lock files and logs stay far below it).
export const LONG_LINE_THRESHOLD = 50000;

/** Line count and longest line of a text, for the large-file gate. */
function measureText(text: string): { lines: number; longestLine: number } {
  if (!text) return { lines: 0, longestLine: 0 };
  let lines = 0;
  let longestLine = 0;
  let start = 0;
  for (;;) {
    const end = text.indexOf('\n', start);
    const stop = end === -1 ? text.length : end;
    lines++;
    if (stop - start > longestLine) longestLine = stop - start;
    if (end === -1) return { lines, longestLine };
    start = end + 1;
  }
}

/**
 * Lines added and removed across a diff's chunks — the header summary. Chunks are
 * line-based: a chunk covers lines in a document when `to > from`, and `end` is the
 * end of its last line, which equals `from` when that line is empty (a blank line
 * added) — so coverage is tested on `to`, never `end`. Both layouts count from the
 * same chunks and documents, so the summary does not change with the layout. A
 * document's empty last line is not counted (RU-12.2 v2 #28 — `changedLineSpan`).
 */
function coveredLines(doc: Text, from: number, to: number, end: number): number {
  const span = changedLineSpan(doc, from, to, end);
  return span ? span[1] - span[0] + 1 : 0;
}

export function countChangedLines(
  chunks: readonly Chunk[],
  a: Text,
  b: Text,
): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const chunk of chunks) {
    removed += coveredLines(a, chunk.fromA, chunk.toA, chunk.endA);
    added += coveredLines(b, chunk.fromB, chunk.toB, chunk.endB);
  }
  return { added, removed };
}

interface DiffViewerState {
  isLoading: boolean;
  error: Error | null;
  currentDiffIndex: number;
  totalDiffs: number;
  addedLines: number;
  removedLines: number;
  largeFileAccepted: boolean;
}

// Abstraction over MergeView (side-by-side) and EditorView+unifiedMergeView (inline)
interface DiffHandle {
  destroy(): void;
  setLanguage(language: Extension): void;
  getChunkCount(): number;
  scrollToChunk(index: number): void;
}

// The grammar slot in every diff editor. The diff opens as plain text and the grammar is
// swapped into this compartment when its chunk arrives, so the computed diff, the scroll
// position and the current-change cursor survive (rebuilding the MergeView would reset them).
const languageCompartment = new Compartment();

const DEFAULT_PROPS = {
  layout: 'side-by-side' as const,
  readOnly: true,
  fullscreen: false,
};

export function DiffViewer({
  filePath,
  original,
  modified,
  layout = DEFAULT_PROPS.layout,
  responsiveLayout = true,
  readOnly: _readOnly = DEFAULT_PROPS.readOnly,
  fullscreen = DEFAULT_PROPS.fullscreen,
  onClose,
  onReopen,
  _testForceError = false,
}: DiffViewerProps) {
  const { t } = useTranslation('common');
  const { resolvedTheme } = useTheme();
  const diffLayoutHook = useDiffLayout();

  // Adjust fullscreen position when quick panel is open as sidebar
  const isMobileViewport = useIsMobile();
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
  const panelOverlay = isMobileViewport || (activePanel !== null && windowWidth - panelWidth < MIN_CONTENT_WIDTH);
  const editorInset = fullscreen && !panelOverlay && activePanel ? panelWidth : 0;
  // Leave the panel's side free — the panel can sit on either side (same as the editor)
  const insetStyle = editorInset
    ? panelSide === 'right' ? { right: editorInset } : { left: editorInset }
    : undefined;
  const effectiveLayout = responsiveLayout ? diffLayoutHook.layout : layout;

  // Close/reopen overlay on browser back/forward navigation (fullscreen only)
  const noop = useCallback(() => {}, []);
  useOverlayBackHandler(fullscreen && !!onClose, onClose ?? noop, onReopen);

  const [state, setState] = useState<DiffViewerState>({
    isLoading: true,
    error: null,
    currentDiffIndex: -1,
    totalDiffs: 0,
    addedLines: 0,
    removedLines: 0,
    largeFileAccepted: false,
  });
  const containerRef = useRef<HTMLDivElement>(null);
  const diffHandleRef = useRef<DiffHandle | null>(null);

  const originalSize = useMemo(() => measureText(original), [original]);
  const modifiedSize = useMemo(() => measureText(modified), [modified]);
  const maxLines = Math.max(originalSize.lines, modifiedSize.lines);
  const longestLine = Math.max(originalSize.longestLine, modifiedSize.longestLine);
  const isLargeFile = maxLines >= LARGE_FILE_THRESHOLD || longestLine >= LONG_LINE_THRESHOLD;

  const language = useLanguageExtension(filePath);
  const languageRef = useRef(language);
  languageRef.current = language;

  // Build base CodeMirror extensions
  const buildBaseExtensions = useCallback((isDark: boolean) => {
    const exts: Extension[] = [
      EditorView.lineWrapping,
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      // A view rebuilt later (theme/layout change) starts with whatever grammar has arrived
      languageCompartment.of(languageRef.current ?? []),
    ];
    if (isDark) exts.push(oneDark);
    return exts;
  }, []);

  // Create/recreate diff view
  useEffect(() => {
    if (!containerRef.current) return;
    if (state.error || _testForceError) return;

    if (isLargeFile && !state.largeFileAccepted) return;

    // Both layouts draw these: the final newlines lined up so a document's empty last line
    // is never drawn as a changed line (RU-12.2 v2 #45)
    const shown = alignTrailingNewlines(original, modified);

    // Clear previous content
    containerRef.current.innerHTML = '';

    const isDark = resolvedTheme === 'dark';
    const baseExts = buildBaseExtensions(isDark);

    // Diff highlight color themes
    // The merge module draws underlines via `background: linear-gradient(...)`,
    // so we must override the `background` shorthand (not just backgroundColor).
    // Side-by-side: left (a) = deleted (red), right (b) = added (green)
    const deletedSideTheme = EditorView.theme({
      '.cm-changedLine': {
        backgroundColor: isDark ? '#3f1d1d' : '#fca5a5',
      },
      '.cm-changedText, .cm-changedText span': {
        background: isDark ? '#7f2020 !important' : '#f87171 !important',
        color: isDark ? '#fef2f2 !important' : '#450a0a !important',
      },
    });
    const addedSideTheme = EditorView.theme({
      '.cm-changedLine': {
        backgroundColor: isDark ? '#16a34a' : '#86efac',
      },
      '.cm-changedText, .cm-changedText span': {
        background: isDark ? '#2a9d56 !important' : '#4ade80 !important',
        color: isDark ? '#f0fdf4 !important' : '#052e16 !important',
      },
    });
    // Inline/unified: added lines = green, deleted chunks = red
    const unifiedDiffTheme = EditorView.theme({
      '.cm-changedLine': {
        backgroundColor: isDark ? '#16a34a' : '#86efac',
      },
      '.cm-changedText, .cm-changedText span': {
        background: isDark ? '#2a9d56 !important' : '#4ade80 !important',
        color: isDark ? '#f0fdf4 !important' : '#052e16 !important',
      },
      '.cm-deletedChunk .cm-deletedText, .cm-deletedChunk .cm-deletedText span': {
        background: isDark ? '#7f2020 !important' : '#f87171 !important',
        color: isDark ? '#fef2f2 !important' : '#450a0a !important',
      },
      '.cm-deletedChunk': {
        backgroundColor: isDark ? '#3f1d1d' : '#fecaca',
      },
    });

    try {
      let handle: DiffHandle;
      let totalDiffs = 0;
      let added = 0;
      let removed = 0;

      if (effectiveLayout === 'side-by-side') {
        // Side-by-side: use MergeView (two editors)
        const view = new MergeView({
          parent: containerRef.current,
          a: { doc: shown.original, extensions: [...baseExts, deletedSideTheme] },
          b: { doc: shown.modified, extensions: [...baseExts, addedSideTheme] },
          orientation: 'a-b',
          collapseUnchanged: { margin: 3 },
          highlightChanges: true,
          gutter: true,
          diffConfig: shown.diffConfig,
        });

        totalDiffs = view.chunks.length;
        ({ added, removed } = countChangedLines(view.chunks, view.a.state.doc, view.b.state.doc));

        handle = {
          destroy: () => view.destroy(),
          setLanguage: (ext: Extension) => {
            view.a.dispatch({ effects: languageCompartment.reconfigure(ext) });
            view.b.dispatch({ effects: languageCompartment.reconfigure(ext) });
          },
          getChunkCount: () => view.chunks.length,
          scrollToChunk: (index: number) => {
            const c = view.chunks[index];
            if (!c) return;
            view.b.dispatch({
              effects: EditorView.scrollIntoView(c.fromB, { y: 'center' }),
            });
            view.b.focus();
          },
        };
      } else {
        // Inline: use unifiedMergeView (single editor with original as extension)
        const unifiedExts = unifiedMergeView({
          original: shown.original,
          highlightChanges: true,
          gutter: true,
          syntaxHighlightDeletions: true,
          mergeControls: false,
          collapseUnchanged: { margin: 3 },
          diffConfig: shown.diffConfig,
        });

        const editorView = new EditorView({
          doc: shown.modified,
          extensions: [...baseExts, ...unifiedExts, unifiedDiffTheme],
          parent: containerRef.current,
        });

        // Get chunks via getChunks helper
        const chunkInfo = getChunks(editorView.state);
        if (chunkInfo) {
          totalDiffs = chunkInfo.chunks.length;
          // A-side positions are in the original document, kept by the unified view
          ({ added, removed } = countChangedLines(
            chunkInfo.chunks,
            getOriginalDoc(editorView.state),
            editorView.state.doc,
          ));
        }

        handle = {
          destroy: () => editorView.destroy(),
          setLanguage: (ext: Extension) => {
            editorView.dispatch({ effects: languageCompartment.reconfigure(ext) });
          },
          getChunkCount: () => {
            const info = getChunks(editorView.state);
            return info ? info.chunks.length : 0;
          },
          scrollToChunk: (index: number) => {
            const info = getChunks(editorView.state);
            if (!info) return;
            const c = info.chunks[index];
            if (!c) return;
            editorView.dispatch({
              effects: EditorView.scrollIntoView(c.fromB, { y: 'center' }),
            });
            editorView.focus();
          },
        };
      }

      diffHandleRef.current = handle;

      setState(prev => ({
        ...prev,
        isLoading: false,
        totalDiffs,
        addedLines: added,
        removedLines: removed,
        currentDiffIndex: -1,
      }));

      return () => {
        handle.destroy();
        diffHandleRef.current = null;
      };
    } catch (err) {
      setState(prev => ({ ...prev, isLoading: false, error: err as Error }));
    }
  }, [original, modified, isLargeFile, resolvedTheme, effectiveLayout, buildBaseExtensions, state.largeFileAccepted, state.error, _testForceError]);

  // Grammar arrived (or the file changed) — swap it into the live views without rebuilding them
  useEffect(() => {
    diffHandleRef.current?.setLanguage(language ?? []);
  }, [language]);

  // Navigate to next/previous change
  const goToChange = useCallback(
    (direction: 'next' | 'previous') => {
      const handle = diffHandleRef.current;
      if (!handle) return;
      const count = handle.getChunkCount();
      if (count === 0) return;

      const currentIndex = state.currentDiffIndex;
      let newIndex: number;

      if (currentIndex === -1) {
        newIndex = direction === 'next' ? 0 : count - 1;
      } else if (direction === 'next') {
        newIndex = (currentIndex + 1) % count;
      } else {
        newIndex = (currentIndex - 1 + count) % count;
      }

      handle.scrollToChunk(newIndex);
      setState(prev => ({ ...prev, currentDiffIndex: newIndex }));
    },
    [state.currentDiffIndex]
  );

  // Handle retry
  const handleRetry = useCallback(() => {
    setState({
      isLoading: true,
      error: null,
      currentDiffIndex: -1,
      totalDiffs: 0,
      addedLines: 0,
      removedLines: 0,
      largeFileAccepted: false,
    });
  }, []);

  // Escape closes the fullscreen diff when it is the topmost overlay
  useOverlayEscape(fullscreen && !!onClose, onClose ?? noop);

  // Handle F7 / Shift+F7 keyboard shortcuts for diff navigation
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F7') {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) {
          goToChange('previous');
        } else {
          goToChange('next');
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => document.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, [goToChange]);

  // Test-only: Force error state
  useEffect(() => {
    if (_testForceError) {
      setState(prev => ({ ...prev, isLoading: false, error: new Error('Test error') }));
    }
  }, [_testForceError]);

  // Error UI
  if (state.error) {
    return (
      <div
        className="flex flex-col items-center justify-center p-8 text-center"
        role="region"
        aria-label={t('diff.viewerAria', { path: filePath })}
      >
        <AlertCircle className="w-12 h-12 text-red-500 mb-4" aria-hidden="true" />
        <p className="text-sm text-gray-600 dark:text-gray-300 mb-4">{t('diff.loadFailed')}</p>
        <button
          onClick={handleRetry}
          className="px-4 py-2 bg-blue-500 text-white rounded hover:bg-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2"
          aria-label={t('diff.retryAria')}
        >
          {t('diff.retry')}
        </button>
      </div>
    );
  }

  // Wrapper classes for fullscreen mode
  const wrapperClasses = fullscreen
    ? 'fixed inset-0 z-50 flex flex-col bg-white dark:bg-surface-page transition-[left,right] duration-300 ease-in-out'
    : 'flex flex-col h-full';
  const wrapperStyle = fullscreen ? insetStyle : undefined;

  // No backdrop in fullscreen: the opaque wrapper covers the same inset box, so a
  // backdrop would sit fully hidden underneath and its click-to-close could never fire.
  // Fullscreen closes via the × button, Escape, or browser back (RU-12.2 v2 #37).
  const content = (
    <>
      <div
        className={wrapperClasses}
        style={wrapperStyle}
        role="region"
        aria-label={t('diff.viewerAria', { path: filePath })}
      >
        {/* File Header */}
        <header
          className="flex flex-wrap items-center gap-2 px-3 py-2 bg-gray-100 dark:bg-surface-raised border-b border-gray-300 dark:border-surface-line"
          role="heading"
          aria-level={3}
        >
          {/* File path - shrinks on mobile */}
          <div className="flex items-center gap-2 min-w-0 flex-shrink">
            <FileText className="w-4 h-4 flex-shrink-0 text-gray-500 dark:text-gray-300" aria-hidden="true" />
            <span className="text-sm font-mono text-gray-700 dark:text-gray-200 truncate">{filePath}</span>
          </div>
          {/* Controls - always visible */}
          <div className="flex items-center gap-2 ml-auto flex-shrink-0">
            {/* Change Summary */}
            <span className="text-xs whitespace-nowrap" data-testid="change-summary">
              <span className="text-green-600 dark:text-green-400">+{state.addedLines}</span>
              {' / '}
              <span className="text-red-600 dark:text-red-400">-{state.removedLines}</span>
            </span>
            {/* Navigation Controls */}
            <button
              onClick={() => goToChange('previous')}
              disabled={state.totalDiffs === 0}
              className="p-1 rounded hover:bg-gray-200 dark:hover:bg-surface-subtle focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-40 disabled:cursor-not-allowed"
              aria-label={t('diff.prevChange')}
            >
              <ChevronUp className="w-4 h-4 text-gray-500 dark:text-gray-300" aria-hidden="true" />
            </button>
            <span
              className="text-xs font-mono text-gray-600 dark:text-gray-300 min-w-[2.5rem] text-center"
              aria-live="polite"
              data-testid="position-indicator"
            >
              {state.currentDiffIndex === -1
                ? `\u2014/${state.totalDiffs}`
                : `${state.currentDiffIndex + 1}/${state.totalDiffs}`}
            </span>
            <button
              onClick={() => goToChange('next')}
              disabled={state.totalDiffs === 0}
              className="p-1 rounded hover:bg-gray-200 dark:hover:bg-surface-subtle focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-40 disabled:cursor-not-allowed"
              aria-label={t('diff.nextChange')}
            >
              <ChevronDown className="w-4 h-4 text-gray-500 dark:text-gray-300" aria-hidden="true" />
            </button>
            {/* Layout Toggle */}
            {responsiveLayout && (
              <button
                onClick={() =>
                  diffLayoutHook.setLayout(
                    effectiveLayout === 'side-by-side' ? 'inline' : 'side-by-side'
                  )
                }
                className="p-1 rounded hover:bg-gray-200 dark:hover:bg-surface-subtle focus:outline-none focus:ring-2 focus:ring-blue-500"
                aria-label={
                  effectiveLayout === 'side-by-side'
                    ? t('diff.switchToInline')
                    : t('diff.switchToSideBySide')
                }
                title={
                  effectiveLayout === 'side-by-side'
                    ? t('diff.switchToInline')
                    : t('diff.switchToSideBySide')
                }
              >
                {effectiveLayout === 'side-by-side' ? (
                  <Columns2 className="w-4 h-4 text-gray-500 dark:text-gray-300" aria-hidden="true" />
                ) : (
                  <Rows2 className="w-4 h-4 text-gray-500 dark:text-gray-300" aria-hidden="true" />
                )}
              </button>
            )}
            {/* Close Button */}
            {fullscreen && onClose && (
              <button
                onClick={onClose}
                className="p-1 rounded hover:bg-gray-200 dark:hover:bg-surface-subtle focus:outline-none focus:ring-2 focus:ring-blue-500"
                aria-label={t('diff.closeDiffViewer')}
              >
                <X className="w-5 h-5 text-gray-500 dark:text-gray-300" aria-hidden="true" />
              </button>
            )}
          </div>
        </header>

        {/* Diff Container */}
        <div className="flex-1 relative min-h-0 overflow-hidden" tabIndex={-1}>
          {/* Loading Spinner */}
          {state.isLoading && (!isLargeFile || state.largeFileAccepted) && (
            <div className="absolute inset-0 flex items-center justify-center bg-white dark:bg-surface-page z-10">
              <Loader2 className="w-8 h-8 animate-spin text-gray-400" aria-hidden="true" />
              <span className="ml-2 text-sm text-gray-500 dark:text-gray-300">
                {t('diff.loading')}
              </span>
            </div>
          )}

          {/* Large file warning gate */}
          {isLargeFile && !state.largeFileAccepted ? (
            <div className="flex flex-col items-center justify-center p-8 text-center" role="alert">
              <AlertTriangle className="w-12 h-12 text-amber-500 mb-4" aria-hidden="true" />
              <p className="text-sm font-medium text-gray-700 dark:text-gray-200 mb-2">
                {maxLines >= LARGE_FILE_THRESHOLD
                  ? t('diff.largeFileTitle', { lines: formatNumber(maxLines) })
                  : t('diff.longLineTitle', { chars: formatNumber(longestLine) })}
              </p>
              <p className="text-xs text-gray-500 dark:text-gray-300 mb-4">
                {t('diff.largeFileDesc')}
              </p>
              <button
                onClick={() => setState(prev => ({ ...prev, largeFileAccepted: true }))}
                className="px-4 py-2 bg-blue-500 text-white rounded hover:bg-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2"
                aria-label={t('diff.largeFileLoadAllAria')}
              >
                {t('diff.largeFileLoadAll')}
              </button>
            </div>
          ) : (
            <>
              <style>{`
                .cm-merge-b .cm-changedLine,
                .cm-inlineChangedLine {
                  background-color: ${resolvedTheme === 'dark' ? '#1a4d2e' : '#86efac'} !important;
                }
                .cm-merge-a .cm-changedLine,
                .cm-deletedChunk {
                  background-color: ${resolvedTheme === 'dark' ? '#3f1d1d' : '#fecaca'} !important;
                }
              `}</style>
              <div
                ref={containerRef}
                className="h-full [&_.cm-mergeView]:h-full [&_.cm-mergeViewEditor]:overflow-auto [&_.cm-editor]:h-full [&_.cm-scroller]:!overflow-auto"
              />
            </>
          )}
        </div>
      </div>
    </>
  );

  // In fullscreen, render through a portal to <body>. A `position: fixed` overlay
  // is positioned relative to the viewport ONLY when no ancestor has a transform —
  // any non-`none` transform turns that ancestor into the containing block for fixed
  // descendants. Streaming tool cards are wrapped in an `animate-fadeInUp` element
  // whose `forwards` fill-mode leaves a lingering `transform: translateY(0)`, which
  // would otherwise shrink this fullscreen diff to the card's box. Portaling to body
  // escapes any transformed ancestor so the overlay always fills the screen.
  // (Inline mode is laid out inside its parent on purpose, so it is never portaled.)
  return fullscreen ? createPortal(content, document.body) : content;
}

export default DiffViewer;
