/**
 * ImageViewer Component
 * Unified fullscreen overlay image viewer with zoom, pan, and multi-image navigation.
 * Handles both file-explorer images (single file by project path) and
 * URL-based image arrays (chat attachments with ← → navigation).
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ImageIcon,
  X,
  ZoomIn,
  ZoomOut,
  Maximize2,
  StretchVertical,
  StretchHorizontal,
  Loader2,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';

import type { OpenImageState } from '../../stores/imageViewerStore';
import { useImageViewerStore } from '../../stores/imageViewerStore';
import { usePanelStore } from '../../stores/panelStore';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useOverlayBackHandler } from '../../hooks/useOverlayBackHandler';
import { useOverlayEscape } from '../../hooks/useOverlayEscape';

const ZOOM_STEP = 0.25;

type FitMode = 'screen' | 'width' | 'height' | null;

export function ImageViewer() {
  const {
    openImage,
    zoomLevel,
    naturalSize,
    closeViewer,
    setZoom,
    zoomBy,
    setNaturalSize,
    goNext,
    goPrev,
  } = useImageViewerStore();

  const { t } = useTranslation('common');
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [fitMode, setFitMode] = useState<FitMode>(null);
  const dragStart = useRef({ x: 0, y: 0 });
  const posStart = useRef({ x: 0, y: 0 });
  const lastOpenRef = useRef<OpenImageState>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const imageAreaRef = useRef<HTMLDivElement>(null);

  // Panel-aware positioning (same pattern as TextEditor)
  const isMobile = useIsMobile();
  const activePanel = usePanelStore((s) => s.activePanel);
  const panelWidth = usePanelStore((s) => s.panelWidth);
  const panelSide = usePanelStore((s) => s.panelSide);
  const MIN_CONTENT_WIDTH = 480;
  const [windowWidth, setWindowWidth] = useState(
    () => (typeof window !== 'undefined' ? window.innerWidth : 1024),
  );
  useEffect(() => {
    const handleResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);
  const panelOverlay =
    isMobile ||
    (activePanel !== null && windowWidth - panelWidth < MIN_CONTENT_WIDTH);
  const viewerInset = !panelOverlay && activePanel ? panelWidth : 0;

  const handleClose = useCallback(() => {
    closeViewer();
  }, [closeViewer]);

  // Track last opened image for reopen via forward navigation
  useEffect(() => {
    if (openImage) {
      lastOpenRef.current = openImage;
    }
  }, [openImage]);

  const handleReopen = useCallback(() => {
    const last = lastOpenRef.current;
    if (!last) return;
    const store = useImageViewerStore.getState();
    if (last.type === 'file') {
      store.openImageViewer(last.projectSlug, last.path);
    } else {
      store.openImageViewerUrls(last.images, last.currentIndex);
    }
  }, []);

  useOverlayBackHandler(!!openImage, handleClose, handleReopen);

  // Derived values
  const isUrlsMode = openImage?.type === 'urls';
  const hasMultipleImages = isUrlsMode && openImage.images.length > 1;

  // Stable key that changes whenever the displayed image changes. In a gallery it is the
  // position, not just the URL: the same picture attached twice is two stops, and moving
  // between them must reload the <img> (keyed below) so its size is measured again —
  // the store clears the size on every move.
  const imageKey = openImage
    ? openImage.type === 'file'
      ? `file:${openImage.projectSlug}:${openImage.path}`
      : `urls:${openImage.currentIndex}:${openImage.images[openImage.currentIndex]?.url ?? ''}`
    : null;

  // Reset state when a new image opens or index changes.
  // `naturalSize` is owned by the store and already reset there on open/nav.
  useEffect(() => {
    if (imageKey) {
      setIsLoading(true);
      setHasError(false);
      setPosition({ x: 0, y: 0 });
      setFitMode(null);
    }
  }, [imageKey]);

  // Focus container on open for keyboard events
  useEffect(() => {
    if (openImage) {
      containerRef.current?.focus();
    }
  }, [openImage]);

  // Escape closes the viewer when it is the topmost overlay
  useOverlayEscape(!!openImage, handleClose);

  // Keyboard handler: arrows, Tab focus cycling
  useEffect(() => {
    if (!openImage) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft' && hasMultipleImages) {
        goPrev();
      } else if (e.key === 'ArrowRight' && hasMultipleImages) {
        goNext();
      } else if (e.key === 'Tab') {
        // Cycle focus among focusable elements within the dialog
        const container = containerRef.current;
        if (!container) return;
        const focusable = container.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (focusable.length === 0) return;
        e.preventDefault();
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey) {
          (document.activeElement === first ? last : first).focus();
        } else {
          const idx = Array.from(focusable).indexOf(
            document.activeElement as HTMLElement,
          );
          const next = idx >= 0 && idx < focusable.length - 1
            ? focusable[idx + 1]
            : first;
          next.focus();
        }
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [openImage, hasMultipleImages, goNext, goPrev]);

  // Body scroll lock
  useEffect(() => {
    if (!openImage) return;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, [openImage]);

  // Mouse wheel zoom (manual zoom cancels any active fit mode). Attached as a
  // native non-passive listener below — React's wheel listener is passive, so its
  // preventDefault would neither stop Ctrl+wheel / trackpad pinch from zooming
  // the whole page nor keep the console quiet.
  const handleWheel = useCallback(
    (e: WheelEvent) => {
      e.preventDefault();
      const delta = e.deltaY > 0 ? -ZOOM_STEP : ZOOM_STEP;
      zoomBy(delta);
      setFitMode(null);
    },
    [zoomBy],
  );

  const handleZoomOut = useCallback(() => {
    zoomBy(-ZOOM_STEP);
    setFitMode(null);
  }, [zoomBy]);

  const handleZoomIn = useCallback(() => {
    zoomBy(ZOOM_STEP);
    setFitMode(null);
  }, [zoomBy]);

  // Drag to pan
  // Keep the image from being dragged past the point where its far edge
  // would cross the container's opposite edge. transform-origin is the
  // image's own center, so the allowed half-range on each axis is simply
  // (displayedSize - containerSize) / 2, floored at 0 when the image fits.
  // `zoomOverride` lets callers clamp against a zoom that hasn't been
  // committed to state yet (e.g. pinch zoom updates position + zoom in the
  // same React render, where closure-captured zoomLevel is stale).
  const clampPosition = useCallback((x: number, y: number, zoomOverride?: number): { x: number; y: number } => {
    const container = imageAreaRef.current;
    if (!container || !naturalSize) return { x, y };
    const z = zoomOverride ?? zoomLevel;
    const halfExcessX = Math.max(0, (naturalSize.w * z - container.clientWidth) / 2);
    const halfExcessY = Math.max(0, (naturalSize.h * z - container.clientHeight) / 2);
    return {
      x: Math.max(-halfExcessX, Math.min(halfExcessX, x)),
      y: Math.max(-halfExcessY, Math.min(halfExcessY, y)),
    };
  }, [naturalSize, zoomLevel]);

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (e.button !== 0) return;
      setIsDragging(true);
      dragStart.current = { x: e.clientX, y: e.clientY };
      posStart.current = { ...position };
    },
    [position],
  );

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      if (!isDragging) return;
      setPosition(clampPosition(
        posStart.current.x + (e.clientX - dragStart.current.x),
        posStart.current.y + (e.clientY - dragStart.current.y),
      ));
    },
    [isDragging, clampPosition],
  );

  const handleMouseUp = useCallback(() => {
    setIsDragging(false);
  }, []);

  // ── Touch gestures (mobile): pinch-zoom + horizontal swipe navigation ──
  // Pinch: 2 fingers → scale from initial distance × initial zoom.
  // Swipe: 1 finger while the image fits the container → horizontal delta > threshold fires goPrev/goNext.
  // Pan:   1 finger while the image overflows the container (displayed size > container) → drag the image.
  //   The right discriminator is overflow, not zoom==1 — a large natural image at zoom=0.5 can still overflow,
  //   and a small image at zoom=0.8 may fit entirely.
  const SWIPE_THRESHOLD_PX = 50;
  const imageOverflowsContainer = useCallback(() => {
    const container = imageAreaRef.current;
    if (!container || !naturalSize) return false;
    return (
      naturalSize.w * zoomLevel > container.clientWidth ||
      naturalSize.h * zoomLevel > container.clientHeight
    );
  }, [naturalSize, zoomLevel]);
  const gestureRef = useRef<
    | null
    | {
        kind: 'pinch';
        initialDistance: number;
        initialZoom: number;
        // Pinch midpoint relative to the container's center (container-local coords),
        // captured at gesture start. Used to anchor the zoom around the two-finger
        // midpoint instead of the image center.
        anchorX: number;
        anchorY: number;
        // Image position at pinch start (current translate offset).
        positionAtStart: { x: number; y: number };
      }
    | { kind: 'swipe'; startX: number; startY: number }
    | { kind: 'pan'; startX: number; startY: number; origin: { x: number; y: number } }
  >(null);

  const distanceBetween = (a: React.Touch, b: React.Touch) =>
    Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

  const handleTouchStart = useCallback(
    (e: React.TouchEvent) => {
      if (e.touches.length === 2) {
        // No preventDefault here — React's touch listeners are passive (it would
        // only log an error); the native listener below blocks the browser gesture.
        const container = imageAreaRef.current;
        const rect = container?.getBoundingClientRect();
        const midClientX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const midClientY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        // anchor = midpoint (in container coords) relative to container center
        const anchorX = rect ? midClientX - rect.left - container!.clientWidth / 2 : 0;
        const anchorY = rect ? midClientY - rect.top - container!.clientHeight / 2 : 0;
        gestureRef.current = {
          kind: 'pinch',
          initialDistance: distanceBetween(e.touches[0], e.touches[1]),
          initialZoom: zoomLevel,
          anchorX,
          anchorY,
          positionAtStart: { ...position },
        };
        return;
      }
      if (e.touches.length === 1) {
        const t0 = e.touches[0];
        if (imageOverflowsContainer()) {
          gestureRef.current = {
            kind: 'pan',
            startX: t0.clientX,
            startY: t0.clientY,
            origin: { ...position },
          };
        } else {
          gestureRef.current = {
            kind: 'swipe',
            startX: t0.clientX,
            startY: t0.clientY,
          };
        }
      }
    },
    [zoomLevel, position, imageOverflowsContainer],
  );

  const handleTouchMove = useCallback(
    (e: React.TouchEvent) => {
      const g = gestureRef.current;
      if (!g) return;
      if (g.kind === 'pinch' && e.touches.length === 2) {
        const current = distanceBetween(e.touches[0], e.touches[1]);
        if (g.initialDistance > 0) {
          const ratio = current / g.initialDistance;
          const newZoom = g.initialZoom * ratio;
          // Anchor the scale around the finger-midpoint so the image point
          // under the fingers stays put on screen as the image grows/shrinks.
          // Derivation: after the scale change, the same pre-scale offset P
          // from the image's center must still project to the midpoint M.
          //   P = (M - container_center - position_start) / zoom_start
          //   position_new = (M - container_center) − P × zoom_new
          //                = anchor × (1 - r) + position_start × r
          const r = newZoom / g.initialZoom;
          const newX = g.anchorX * (1 - r) + g.positionAtStart.x * r;
          const newY = g.anchorY * (1 - r) + g.positionAtStart.y * r;
          setZoom(newZoom);
          setPosition(clampPosition(newX, newY, newZoom));
        }
        return;
      }
      if (g.kind === 'pan' && e.touches.length === 1) {
        const t0 = e.touches[0];
        setPosition(clampPosition(
          g.origin.x + (t0.clientX - g.startX),
          g.origin.y + (t0.clientY - g.startY),
        ));
      }
      // Swipe: no per-move work — decision happens in touchend.
    },
    [setZoom, clampPosition],
  );

  const handleTouchEnd = useCallback(
    (e: React.TouchEvent) => {
      const g = gestureRef.current;
      if (!g) return;
      if (g.kind === 'swipe') {
        const t0 = e.changedTouches[0];
        if (t0) {
          const dx = t0.clientX - g.startX;
          const dy = t0.clientY - g.startY;
          if (Math.abs(dx) >= SWIPE_THRESHOLD_PX && Math.abs(dx) > Math.abs(dy) && hasMultipleImages) {
            if (dx < 0) goNext();
            else goPrev();
          }
        }
      }
      // If fingers remain on screen, transition to the next gesture rather
      // than wiping state — e.g. pinch → lift one finger → continue panning.
      if (e.touches.length === 1) {
        const t0 = e.touches[0];
        gestureRef.current = imageOverflowsContainer()
          ? { kind: 'pan', startX: t0.clientX, startY: t0.clientY, origin: { ...position } }
          : { kind: 'swipe', startX: t0.clientX, startY: t0.clientY };
        return;
      }
      gestureRef.current = null;
    },
    [hasMultipleImages, goNext, goPrev, position, imageOverflowsContainer],
  );

  // Re-clamp the current position whenever zoom or the natural size changes,
  // so zooming out past the current offset snaps the image back inside the
  // container instead of leaving it stuck offscreen.
  useEffect(() => {
    setPosition((prev) => {
      const clamped = clampPosition(prev.x, prev.y);
      return clamped.x === prev.x && clamped.y === prev.y ? prev : clamped;
    });
  }, [zoomLevel, naturalSize, clampPosition]);

  // React registers onTouchMove/onTouchStart as passive listeners at the root,
  // so e.preventDefault() inside the synthetic handlers is a no-op. On mobile
  // Chrome the visual-viewport pinch-zoom still runs in parallel with our
  // pinch handler. Attach native non-passive listeners directly to the image
  // area so preventDefault actually blocks the browser gesture.
  useEffect(() => {
    const el = imageAreaRef.current;
    if (!el) return;
    const block = (e: TouchEvent) => {
      // Any touch inside the viewer should route exclusively to our handlers —
      // no native pinch/pan/double-tap zoom, no page scroll.
      if (e.cancelable) e.preventDefault();
    };
    el.addEventListener('touchstart', block, { passive: false });
    el.addEventListener('touchmove', block, { passive: false });
    return () => {
      el.removeEventListener('touchstart', block);
      el.removeEventListener('touchmove', block);
    };
  }, [openImage]);

  // Same reason for the wheel: a native non-passive listener, so preventDefault holds.
  useEffect(() => {
    const el = imageAreaRef.current;
    if (!el) return;
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [openImage, handleWheel]);

  // Compute a zoom scale for a given fit mode against the current container/image.
  // Returns null when measurements are unavailable.
  const computeFitScale = useCallback(
    (mode: Exclude<FitMode, null>): number | null => {
      const container = imageAreaRef.current;
      if (!container || !naturalSize) return null;
      const cw = container.clientWidth;
      const ch = container.clientHeight;
      if (cw <= 0 || ch <= 0) return null;
      const scaleX = cw / naturalSize.w;
      const scaleY = ch / naturalSize.h;
      if (mode === 'screen') return Math.min(scaleX, scaleY);
      if (mode === 'width') return scaleX;
      return scaleY;
    },
    [naturalSize],
  );

  const handleImageLoad = useCallback(
    (e: React.SyntheticEvent<HTMLImageElement>) => {
      const img = e.currentTarget;
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (w > 0 && h > 0) {
        setNaturalSize({ w, h });
        const container = imageAreaRef.current;
        if (container && container.clientWidth > 0 && container.clientHeight > 0) {
          const scaleX = container.clientWidth / w;
          const scaleY = container.clientHeight / h;
          // Initial fit: don't upscale small images beyond 100%
          setZoom(Math.min(scaleX, scaleY, 1));
        }
      }
      setIsLoading(false);
    },
    [setZoom, setNaturalSize],
  );

  const handleZoom100 = useCallback(() => {
    setZoom(1);
    setPosition({ x: 0, y: 0 });
    setFitMode(null);
  }, [setZoom]);

  const handleFit = useCallback(
    (mode: Exclude<FitMode, null>) => {
      const scale = computeFitScale(mode);
      if (scale !== null) setZoom(scale);
      setPosition({ x: 0, y: 0 });
      setFitMode(mode);
    },
    [computeFitScale, setZoom],
  );

  // Re-apply active fit mode when the image area resizes (window/panel changes).
  useEffect(() => {
    if (!openImage || fitMode === null) return;
    const container = imageAreaRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const scale = computeFitScale(fitMode);
      if (scale !== null) setZoom(scale);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [openImage, fitMode, computeFitScale, setZoom]);

  if (!openImage) return null;

  // Compute imageUrl and display name based on mode
  let imageUrl: string;
  let displayName: string;
  let displayPath: string;

  if (openImage.type === 'file') {
    const filePath = openImage.path;
    displayPath = filePath;
    displayName = filePath.includes('/') ? filePath.split('/').pop()! : filePath;
    imageUrl = `/api/projects/${openImage.projectSlug}/fs/raw?path=${encodeURIComponent(filePath)}`;
  } else {
    const current = openImage.images[openImage.currentIndex];
    if (!current) {
      closeViewer();
      return null;
    }
    displayName = current.name;
    displayPath = current.name;
    imageUrl = current.url;
  }

  const zoomPercent = Math.round(zoomLevel * 100);

  return (
    <>
      {/* Viewer Panel */}
      <div
        ref={containerRef}
        role="dialog"
        aria-label={t('imageViewer.title', 'Image viewer')}
        tabIndex={-1}
        className="fixed inset-0 z-[60] flex flex-col bg-white dark:bg-surface-page transition-[left,right] duration-300 ease-in-out outline-none"
        style={
          panelSide === 'right'
            ? { right: viewerInset }
            : { left: viewerInset }
        }
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-2 border-b border-gray-300 dark:border-surface-line bg-gray-50 dark:bg-surface-raised">
          <div className="flex items-center gap-2 min-w-0">
            <ImageIcon className="w-4 h-4 shrink-0 text-gray-500 dark:text-gray-300" />
            <span className="truncate text-sm font-mono text-gray-700 dark:text-gray-200">
              {displayPath}
              {hasMultipleImages && (
                <span>{` (${openImage.currentIndex + 1}/${openImage.images.length})`}</span>
              )}
            </span>
          </div>
          <div className="flex items-center gap-1 ml-3">
            {/* Navigation arrows for multi-image */}
            {hasMultipleImages && (
              <>
                <button
                  onClick={goPrev}
                  className="p-1 rounded hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300"
                  aria-label={t('imageViewer.prevImage', 'Previous image')}
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <button
                  onClick={goNext}
                  className="p-1 rounded hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300"
                  aria-label={t('imageViewer.nextImage', 'Next image')}
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
                <div className="w-px h-5 bg-gray-200 dark:bg-surface-subtle mx-1" />
              </>
            )}
            {/* Zoom controls — phones zoom by pinch (and the wheel zooms anywhere); on a
                phone-width header this group would push the close button off-screen. */}
            <div className="hidden sm:flex! items-center gap-1">
              <button
                onClick={handleZoomOut}
                className="w-7 h-7 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300"
                title={t('imageViewer.zoomOut')}
              >
                <ZoomOut className="w-4 h-4" />
              </button>
              <span className="text-xs text-gray-500 dark:text-gray-300 w-12 text-center tabular-nums">
                {zoomPercent}%
              </span>
              <button
                onClick={handleZoomIn}
                className="w-7 h-7 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300"
                title={t('imageViewer.zoomIn')}
              >
                <ZoomIn className="w-4 h-4" />
              </button>
              <div className="w-px h-5 bg-gray-200 dark:bg-surface-subtle mx-1" />
            </div>
            <button
              onClick={handleZoom100}
              disabled={!naturalSize}
              className="w-7 h-7 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300 disabled:opacity-40"
              title={t('imageViewer.zoom100')}
            >
              <span className="text-[10px] font-mono font-semibold">1:1</span>
            </button>
            <button
              onClick={() => handleFit('screen')}
              disabled={!naturalSize}
              aria-pressed={fitMode === 'screen'}
              className={`w-7 h-7 flex items-center justify-center rounded disabled:opacity-40 ${
                fitMode === 'screen'
                  ? 'bg-gray-300 dark:bg-surface-line text-gray-800 dark:text-white'
                  : 'hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300'
              }`}
              title={t('imageViewer.fitScreen')}
            >
              <Maximize2 className="w-4 h-4" />
            </button>
            <button
              onClick={() => handleFit('width')}
              disabled={!naturalSize}
              aria-pressed={fitMode === 'width'}
              className={`w-7 h-7 flex items-center justify-center rounded disabled:opacity-40 ${
                fitMode === 'width'
                  ? 'bg-gray-300 dark:bg-surface-line text-gray-800 dark:text-white'
                  : 'hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300'
              }`}
              title={t('imageViewer.fitWidth')}
            >
              <StretchHorizontal className="w-4 h-4" />
            </button>
            <button
              onClick={() => handleFit('height')}
              disabled={!naturalSize}
              aria-pressed={fitMode === 'height'}
              className={`w-7 h-7 flex items-center justify-center rounded disabled:opacity-40 ${
                fitMode === 'height'
                  ? 'bg-gray-300 dark:bg-surface-line text-gray-800 dark:text-white'
                  : 'hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300'
              }`}
              title={t('imageViewer.fitHeight')}
            >
              <StretchVertical className="w-4 h-4" />
            </button>
            <div className="w-px h-5 bg-gray-200 dark:bg-surface-subtle mx-1" />
            <button
              onClick={handleClose}
              className="p-1 rounded hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300"
              aria-label={t('imageViewer.close')}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Image Area */}
        <div
          ref={imageAreaRef}
          className={`flex-1 overflow-hidden flex items-center justify-center bg-gray-100 dark:bg-gray-950 ${
            isDragging ? 'cursor-grabbing' : 'cursor-grab'
          }`}
          // Disable the browser's native pinch-zoom / pan / double-tap-zoom in this
          // region so our pinch + swipe handlers are the sole consumer of touch
          // gestures (otherwise mobile Chrome visual-viewport zoom runs in parallel).
          // Only scoped to the image area — page-level accessibility zoom remains intact.
          style={{ touchAction: 'none' }}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchEnd}
        >
          {isLoading && !hasError && (
            <div className="absolute flex items-center gap-2">
              <Loader2 className="w-8 h-8 animate-spin text-gray-400" />
              <span className="text-sm text-gray-500 dark:text-gray-300">
                {t('imageViewer.loadingImage')}
              </span>
            </div>
          )}

          {hasError ? (
            <div className="flex flex-col items-center gap-2 text-red-500">
              <ImageIcon className="w-12 h-12 opacity-50" />
              <p className="text-sm">{t('imageViewer.loadFailed')}</p>
              <p className="text-xs text-gray-400 break-all">{displayName}</p>
            </div>
          ) : (
            <img
              key={imageKey ?? undefined}
              src={imageUrl}
              alt={displayName}
              draggable={false}
              className="select-none transition-opacity duration-200"
              style={{
                transform: `translate(${position.x}px, ${position.y}px) scale(${zoomLevel})`,
                opacity: isLoading ? 0 : 1,
                maxWidth: 'none',
                maxHeight: 'none',
              }}
              onLoad={handleImageLoad}
              onError={() => {
                setIsLoading(false);
                setHasError(true);
              }}
            />
          )}
        </div>
      </div>
    </>
  );
}
