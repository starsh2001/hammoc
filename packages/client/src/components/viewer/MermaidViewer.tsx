/**
 * MermaidViewer Component
 * Fullscreen overlay that renders a mermaid diagram from raw mermaid source.
 *
 * The mermaid library (~hundreds of KB incl. d3) is imported dynamically the
 * first time a diagram is opened, so it never touches the initial bundle nor
 * the chat streaming path — the code block stays plain text until the user
 * explicitly asks to see the diagram.
 *
 * Rendering uses securityLevel: 'strict' so AI-authored diagram source is
 * sanitized (no inline scripts / click handlers) before it reaches the DOM.
 */

import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Workflow,
  X,
  ZoomIn,
  ZoomOut,
  Maximize,
  Loader2,
  AlertTriangle,
} from 'lucide-react';

import { useMermaidViewerStore } from '../../stores/mermaidViewerStore';
import { usePanelStore } from '../../stores/panelStore';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useOverlayBackHandler } from '../../hooks/useOverlayBackHandler';
import { useOverlayEscape } from '../../hooks/useOverlayEscape';
import { useTheme } from '../../hooks/useTheme';

const ZOOM_STEP = 0.25;
const MIN_SCALE = 0.25;
const MAX_SCALE = 4;

// Monotonic counter so each render() call gets a unique SVG element id.
// (mermaid uses the id as a CSS selector, so it must be collision-free and
// contain no `:` — a plain incrementing suffix satisfies both.)
let _renderSeq = 0;

type RenderStatus = 'loading' | 'ready' | 'error';

/** Natural size of a rendered diagram, read from its viewBox (mermaid always sets one). */
function intrinsicSvgSize(el: SVGSVGElement): { width: number; height: number } | null {
  const box = (el.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
  if (box.length === 4 && box[2] > 0 && box[3] > 0) return { width: box[2], height: box[3] };
  return null;
}

export function MermaidViewer() {
  const openMermaid = useMermaidViewerStore((s) => s.openMermaid);
  const closeViewer = useMermaidViewerStore((s) => s.closeViewer);
  const { t } = useTranslation('common');
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';

  const [svg, setSvg] = useState<string | null>(null);
  const [status, setStatus] = useState<RenderStatus>('loading');
  const [errorMsg, setErrorMsg] = useState('');
  const [scale, setScale] = useState(1);
  const lastOpenRef = useRef<{ code: string } | null>(null);
  const diagramRef = useRef<HTMLDivElement | null>(null);

  // Panel-aware positioning (same pattern as PdfViewer / ImageViewer)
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

  const code = openMermaid?.code ?? null;

  useEffect(() => {
    if (openMermaid) lastOpenRef.current = openMermaid;
  }, [openMermaid]);

  // Render (or re-render on theme switch) the diagram to an SVG string.
  useEffect(() => {
    if (!code) return;
    let cancelled = false;
    setStatus('loading');
    setSvg(null);
    setScale(1);

    const id = `mermaid-viewer-${_renderSeq++}`;
    (async () => {
      try {
        const mermaid = (await import('mermaid')).default;
        mermaid.initialize({
          startOnLoad: false,
          theme: isDark ? 'dark' : 'default',
          securityLevel: 'strict',
          fontFamily: 'ui-sans-serif, system-ui, sans-serif',
        });
        const { svg: rendered } = await mermaid.render(id, code);
        if (!cancelled) {
          setSvg(rendered);
          setStatus('ready');
        }
      } catch (err) {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
          setStatus('error');
        }
      } finally {
        // mermaid leaves a temporary <div id="d{id}"> in <body> when a render
        // throws — clean it up so failed attempts don't accumulate in the DOM.
        document.getElementById('d' + id)?.remove();
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [code, isDark]);

  // Give the rendered SVG its own pixel size. mermaid (useMaxWidth, the default for
  // every diagram type) emits width="100%" and keeps the natural size only in the
  // viewBox; inside the fit-content box below that is a circular width, so browsers
  // fall back to 300px — every diagram then starts at 300px and zoom stops at the
  // container width. With an intrinsic width, 100% is the diagram's real size and
  // zoom grows past the view so wide diagrams scroll.
  useLayoutEffect(() => {
    if (status !== 'ready' || !svg) return;
    const el = diagramRef.current?.querySelector('svg');
    if (!el) return;
    const size = intrinsicSvgSize(el);
    if (!size) return;
    el.setAttribute('width', String(size.width));
    el.setAttribute('height', String(size.height));
  }, [svg, status]);

  const handleClose = useCallback(() => closeViewer(), [closeViewer]);
  const handleReopen = useCallback(() => {
    const last = lastOpenRef.current;
    if (last) useMermaidViewerStore.getState().openMermaidViewer(last.code);
  }, []);
  useOverlayBackHandler(!!openMermaid, handleClose, handleReopen);

  const zoomIn = useCallback(() => setScale((s) => Math.min(MAX_SCALE, s + ZOOM_STEP)), []);
  const zoomOut = useCallback(() => setScale((s) => Math.max(MIN_SCALE, s - ZOOM_STEP)), []);
  const resetZoom = useCallback(() => setScale(1), []);

  // Keyboard: Escape closes (when this viewer is the topmost overlay)
  useOverlayEscape(!!openMermaid, handleClose);

  // Body scroll lock
  useEffect(() => {
    if (!openMermaid) return;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, [openMermaid]);

  if (!openMermaid) return null;

  const zoomPercent = Math.round(scale * 100);
  const insetStyle = panelSide === 'right' ? { right: viewerInset } : { left: viewerInset };

  return (
    <>
      {/* Viewer Panel */}
      <div
        className="fixed inset-0 z-[60] flex flex-col bg-white dark:bg-surface-page transition-[left,right] duration-300 ease-in-out"
        style={insetStyle}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-2 border-b border-gray-300 dark:border-surface-line bg-gray-50 dark:bg-surface-raised">
          <div className="flex items-center gap-2 min-w-0">
            <Workflow className="w-4 h-4 shrink-0 text-gray-500 dark:text-gray-300" />
            <span className="truncate text-sm font-medium text-gray-700 dark:text-gray-200">
              {t('mermaidViewer.title')}
            </span>
          </div>
          <div className="flex items-center gap-1 ml-3">
            {/* Zoom */}
            <button
              onClick={zoomOut}
              disabled={scale <= MIN_SCALE}
              className="w-7 h-7 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300 disabled:opacity-40"
              aria-label={t('mermaidViewer.zoomOut')}
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <span className="text-xs text-gray-500 dark:text-gray-300 w-12 text-center tabular-nums">
              {zoomPercent}%
            </span>
            <button
              onClick={zoomIn}
              disabled={scale >= MAX_SCALE}
              className="w-7 h-7 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300 disabled:opacity-40"
              aria-label={t('mermaidViewer.zoomIn')}
            >
              <ZoomIn className="w-4 h-4" />
            </button>
            <button
              onClick={resetZoom}
              className="w-7 h-7 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300"
              aria-label={t('mermaidViewer.resetZoom')}
            >
              <Maximize className="w-4 h-4" />
            </button>
            <div className="w-px h-5 bg-gray-200 dark:bg-surface-subtle mx-1" />
            {/* Close */}
            <button
              onClick={handleClose}
              className="p-1 rounded hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300"
              aria-label={t('mermaidViewer.close')}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Diagram area */}
        <div className="flex-1 min-h-0 overflow-auto bg-gray-100 dark:bg-gray-950 px-4 py-4">
          {status === 'loading' && (
            <div className="flex items-center gap-2 py-12 justify-center text-gray-500 dark:text-gray-300">
              <Loader2 className="w-6 h-6 animate-spin" />
              <span className="text-sm">{t('mermaidViewer.loading')}</span>
            </div>
          )}

          {status === 'error' && (
            <div className="flex flex-col items-center gap-2 py-12 text-red-500">
              <AlertTriangle className="w-8 h-8" />
              <p className="text-sm">{t('mermaidViewer.renderFailed')}</p>
              {errorMsg && (
                <pre className="max-w-full overflow-x-auto text-xs text-gray-400 whitespace-pre-wrap">
                  {errorMsg}
                </pre>
              )}
            </div>
          )}

          {status === 'ready' && svg && (
            // CSS zoom, not transform: scale() — zoom grows the layout box, so a diagram
            // wider than the view scrolls from its left edge (auto margins collapse to 0)
            // instead of spilling past the left side where scrolling cannot reach.
            <div
              ref={diagramRef}
              className="w-fit mx-auto [&_svg]:max-w-none [&_svg]:h-auto"
              style={{ zoom: scale }}
              // eslint-disable-next-line react/no-danger -- svg is produced by
              // mermaid with securityLevel 'strict' (dompurify-sanitized).
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          )}
        </div>
      </div>
    </>
  );
}
