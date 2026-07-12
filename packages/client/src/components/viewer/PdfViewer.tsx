/**
 * PdfViewer Component
 * Fullscreen overlay PDF viewer rendered with react-pdf (pdf.js).
 *
 * Fetches the PDF bytes from the project's raw file endpoint (same-origin) and
 * paints them to a <canvas>, so rendering is consistent across desktop and
 * mobile. (A browser-native <iframe>/<embed> PDF preview renders unreliably on
 * Android Chrome and is also blocked by the app's object-src 'none' CSP.)
 */

import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Document, Page, pdfjs } from 'react-pdf';
import {
  FileText,
  X,
  ZoomIn,
  ZoomOut,
  ChevronLeft,
  ChevronRight,
  Download,
  Loader2,
  AlertTriangle,
} from 'lucide-react';

import 'react-pdf/dist/Page/AnnotationLayer.css';
import 'react-pdf/dist/Page/TextLayer.css';

import { usePdfViewerStore } from '../../stores/pdfViewerStore';
import { usePanelStore } from '../../stores/panelStore';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useOverlayBackHandler } from '../../hooks/useOverlayBackHandler';
import { fileSystemApi } from '../../services/api/fileSystem';

// Load the pdf.js worker as a same-origin bundled asset (resolved by Vite at
// build time via import.meta.url), not a blob: URL — so it satisfies the app
// CSP (script-src 'self') and is precached by the PWA service worker.
pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url,
).toString();

const ZOOM_STEP = 0.25;
const MIN_SCALE = 0.25;
const MAX_SCALE = 4;
const HORIZONTAL_PADDING = 32; // px-4 on both sides of the page area

export function PdfViewer() {
  const openPdf = usePdfViewerStore((s) => s.openPdf);
  const closeViewer = usePdfViewerStore((s) => s.closeViewer);
  const { t } = useTranslation('common');

  const [numPages, setNumPages] = useState(0);
  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(1);
  const lastOpenRef = useRef<{ projectSlug: string; path: string } | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(0);

  // Panel-aware positioning (same pattern as ImageViewer / TextEditor)
  const isMobile = useIsMobile();
  const activePanel = usePanelStore((s) => s.activePanel);
  const panelWidth = usePanelStore((s) => s.panelWidth);
  const panelSide = usePanelStore((s) => s.panelSide);
  const MIN_CONTENT_WIDTH = 480;
  const [windowWidth, setWindowWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1024,
  );
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const panelOverlay =
    isMobile || (activePanel !== null && windowWidth - panelWidth < MIN_CONTENT_WIDTH);
  const viewerInset = !panelOverlay && activePanel ? panelWidth : 0;

  // Reset per-document state whenever the open file changes
  const fileKey = openPdf ? `${openPdf.projectSlug}:${openPdf.path}` : null;
  useEffect(() => {
    if (fileKey) {
      setNumPages(0);
      setPageNumber(1);
      setScale(1);
    }
  }, [fileKey]);

  useEffect(() => {
    if (openPdf) lastOpenRef.current = openPdf;
  }, [openPdf]);

  // Measure the page area so a single page fits the available width at 100%.
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => setContainerWidth(el.clientWidth);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [openPdf]);

  const handleClose = useCallback(() => closeViewer(), [closeViewer]);
  const handleReopen = useCallback(() => {
    const last = lastOpenRef.current;
    if (last) usePdfViewerStore.getState().openPdfViewer(last.projectSlug, last.path);
  }, []);
  useOverlayBackHandler(!!openPdf, handleClose, handleReopen);

  const goPrev = useCallback(() => setPageNumber((p) => Math.max(1, p - 1)), []);
  const goNext = useCallback(
    () => setPageNumber((p) => Math.min(numPages || 1, p + 1)),
    [numPages],
  );
  const zoomIn = useCallback(() => setScale((s) => Math.min(MAX_SCALE, s + ZOOM_STEP)), []);
  const zoomOut = useCallback(() => setScale((s) => Math.max(MIN_SCALE, s - ZOOM_STEP)), []);

  // Keyboard: Escape closes, arrows flip pages
  useEffect(() => {
    if (!openPdf) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        handleClose();
      } else if (e.key === 'ArrowLeft') {
        goPrev();
      } else if (e.key === 'ArrowRight') {
        goNext();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [openPdf, handleClose, goPrev, goNext]);

  // Body scroll lock
  useEffect(() => {
    if (!openPdf) return;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, [openPdf]);

  // react-pdf compares `file` by identity (===), so the source object must be
  // memoized — otherwise the document reloads on every render.
  const fileSource = useMemo(
    () =>
      openPdf
        ? {
            url: `/api/projects/${openPdf.projectSlug}/fs/raw?path=${encodeURIComponent(openPdf.path)}`,
          }
        : null,
    [openPdf],
  );

  if (!openPdf || !fileSource) return null;

  const filePath = openPdf.path;
  const displayName = filePath.includes('/') ? filePath.split('/').pop()! : filePath;
  const zoomPercent = Math.round(scale * 100);
  const pageWidth =
    containerWidth > 0 ? Math.max(0, containerWidth - HORIZONTAL_PADDING) : undefined;
  const insetStyle = panelSide === 'right' ? { right: viewerInset } : { left: viewerInset };

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/50 z-[55] transition-[left,right] duration-300 ease-in-out"
        style={insetStyle}
        onClick={handleClose}
      />

      {/* Viewer Panel */}
      <div
        className="fixed inset-0 z-[60] flex flex-col bg-white dark:bg-[#1c2129] transition-[left,right] duration-300 ease-in-out"
        style={insetStyle}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-2 border-b border-gray-300 dark:border-[#3a4d5e] bg-gray-50 dark:bg-[#263240]">
          <div className="flex items-center gap-2 min-w-0">
            <FileText className="w-4 h-4 shrink-0 text-gray-500 dark:text-gray-300" />
            <span className="truncate text-sm font-mono text-gray-700 dark:text-gray-200">
              {filePath}
            </span>
          </div>
          <div className="flex items-center gap-1 ml-3">
            {/* Page navigation */}
            <button
              onClick={goPrev}
              disabled={pageNumber <= 1}
              className="p-1 rounded hover:bg-gray-200 dark:hover:bg-[#253040] text-gray-500 dark:text-gray-300 disabled:opacity-40"
              aria-label={t('pdfViewer.prevPage')}
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="text-xs text-gray-500 dark:text-gray-300 min-w-[4rem] text-center tabular-nums">
              {numPages ? `${pageNumber} / ${numPages}` : '—'}
            </span>
            <button
              onClick={goNext}
              disabled={numPages === 0 || pageNumber >= numPages}
              className="p-1 rounded hover:bg-gray-200 dark:hover:bg-[#253040] text-gray-500 dark:text-gray-300 disabled:opacity-40"
              aria-label={t('pdfViewer.nextPage')}
            >
              <ChevronRight className="w-4 h-4" />
            </button>
            <div className="w-px h-5 bg-gray-200 dark:bg-[#253040] mx-1" />
            {/* Zoom */}
            <button
              onClick={zoomOut}
              disabled={scale <= MIN_SCALE}
              className="w-7 h-7 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-[#253040] text-gray-500 dark:text-gray-300 disabled:opacity-40"
              aria-label={t('pdfViewer.zoomOut')}
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <span className="text-xs text-gray-500 dark:text-gray-300 w-12 text-center tabular-nums">
              {zoomPercent}%
            </span>
            <button
              onClick={zoomIn}
              disabled={scale >= MAX_SCALE}
              className="w-7 h-7 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-[#253040] text-gray-500 dark:text-gray-300 disabled:opacity-40"
              aria-label={t('pdfViewer.zoomIn')}
            >
              <ZoomIn className="w-4 h-4" />
            </button>
            <div className="w-px h-5 bg-gray-200 dark:bg-[#253040] mx-1" />
            {/* Download */}
            <a
              href={fileSystemApi.getDownloadUrl(openPdf.projectSlug, filePath)}
              download
              className="p-1 rounded hover:bg-gray-200 dark:hover:bg-[#253040] text-gray-500 dark:text-gray-300"
              aria-label={t('files.download')}
              title={t('files.download')}
            >
              <Download className="w-4 h-4" />
            </a>
            {/* Close */}
            <button
              onClick={handleClose}
              className="p-1 rounded hover:bg-gray-200 dark:hover:bg-[#253040] text-gray-500 dark:text-gray-300"
              aria-label={t('pdfViewer.close')}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Page area — no items-center on the scroll container; that CSS
             trick clips the left overflow so you can't scroll left when
             zoomed in. Use w-fit + mx-auto on the wrapper instead: the
             wrapper shrink-wraps the page canvas, auto margins center it
             when it fits, and collapse to 0 when it overflows — so scroll
             position starts at 0 and both sides are reachable. */}
        <div
          ref={bodyRef}
          className="flex-1 min-h-0 overflow-auto bg-gray-100 dark:bg-gray-950 px-4 py-4"
        >
          <div className="w-fit mx-auto">
          <Document
            file={fileSource}
            onLoadSuccess={(pdf) => setNumPages(pdf.numPages)}
            loading={
              <div className="flex items-center gap-2 py-12 text-gray-500 dark:text-gray-300">
                <Loader2 className="w-6 h-6 animate-spin" />
                <span className="text-sm">{t('pdfViewer.loading')}</span>
              </div>
            }
            error={
              <div className="flex flex-col items-center gap-2 py-12 text-red-500">
                <AlertTriangle className="w-8 h-8" />
                <p className="text-sm">{t('pdfViewer.loadFailed')}</p>
                <p className="text-xs text-gray-400">{displayName}</p>
              </div>
            }
            noData={
              <div className="py-12 text-sm text-gray-500 dark:text-gray-300">
                {t('pdfViewer.loadFailed')}
              </div>
            }
          >
            {numPages > 0 && (
              <Page
                pageNumber={pageNumber}
                width={pageWidth}
                scale={scale}
                renderTextLayer
                renderAnnotationLayer
                className="shadow-lg"
                loading={
                  <div className="flex items-center justify-center py-12">
                    <Loader2 className="w-6 h-6 animate-spin text-gray-400" />
                  </div>
                }
              />
            )}
          </Document>
          </div>
        </div>
      </div>
    </>
  );
}
