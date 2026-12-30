/**
 * MediaViewer Component (Story BS-48)
 * Fullscreen overlay player for a project's audio/video file, using the browser's own
 * <video>/<audio> controls over the raw file endpoint (same-origin, byte ranges for
 * seeking). Closing unmounts the element, which stops playback.
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Film, Music, X, Download, AlertTriangle } from 'lucide-react';

import { useMediaViewerStore, type OpenMediaState } from '../../stores/mediaViewerStore';
import { usePanelStore } from '../../stores/panelStore';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useOverlayBackHandler } from '../../hooks/useOverlayBackHandler';
import { useOverlayEscape } from '../../hooks/useOverlayEscape';
import { fileSystemApi } from '../../services/api/fileSystem';
import { isVideoPath } from '../../utils/languageDetect';

export function MediaViewer() {
  const openMedia = useMediaViewerStore((s) => s.openMedia);
  const closeViewer = useMediaViewerStore((s) => s.closeViewer);
  const { t } = useTranslation('common');
  // The opening that failed to play — each open (the store hands a new object every time) starts
  // clean, so neither another file nor the same file opened again (rewritten since) shows an old error.
  const [failedFor, setFailedFor] = useState<OpenMediaState>(null);
  const lastOpenRef = useRef<{ projectSlug: string; path: string } | null>(null);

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

  const fileKey = openMedia ? `${openMedia.projectSlug}:${openMedia.path}` : null;
  const failed = openMedia !== null && failedFor === openMedia;

  useEffect(() => {
    if (openMedia) lastOpenRef.current = openMedia;
  }, [openMedia]);

  const handleClose = useCallback(() => closeViewer(), [closeViewer]);
  const handleReopen = useCallback(() => {
    const last = lastOpenRef.current;
    if (last) useMediaViewerStore.getState().openMediaViewer(last.projectSlug, last.path);
  }, []);
  useOverlayBackHandler(!!openMedia, handleClose, handleReopen);
  useOverlayEscape(!!openMedia, handleClose);

  // Body scroll lock
  useEffect(() => {
    if (!openMedia) return;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, [openMedia]);

  if (!openMedia) return null;

  const filePath = openMedia.path;
  const displayName = filePath.includes('/') ? filePath.split('/').pop()! : filePath;
  const isVideo = isVideoPath(filePath);
  const src = `/api/projects/${openMedia.projectSlug}/fs/raw?path=${encodeURIComponent(filePath)}`;
  const downloadUrl = fileSystemApi.getDownloadUrl(openMedia.projectSlug, filePath);
  const insetStyle = panelSide === 'right' ? { right: viewerInset } : { left: viewerInset };
  const Icon = isVideo ? Film : Music;

  return (
    <div
      className="fixed inset-0 z-[60] flex flex-col bg-white dark:bg-surface-page transition-[left,right] duration-300 ease-in-out"
      style={insetStyle}
      data-testid="media-viewer"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-3 px-4 py-2 border-b border-gray-300 dark:border-surface-line bg-gray-50 dark:bg-surface-raised">
        <div className="flex items-center gap-2 min-w-0">
          <Icon className="w-4 h-4 shrink-0 text-gray-500 dark:text-gray-300" />
          <span className="truncate text-sm font-mono text-gray-700 dark:text-gray-200" title={filePath}>
            {filePath}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <a
            href={downloadUrl}
            download
            className="p-1 rounded hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300"
            aria-label={t('files.download')}
            title={t('files.download')}
          >
            <Download className="w-4 h-4" />
          </a>
          <button
            onClick={handleClose}
            className="p-1 rounded hover:bg-gray-200 dark:hover:bg-surface-subtle text-gray-500 dark:text-gray-300"
            aria-label={t('mediaViewer.close')}
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 min-h-0 flex items-center justify-center bg-gray-100 dark:bg-gray-950 p-4">
        {failed ? (
          <div className="flex flex-col items-center gap-2 text-center text-red-500">
            <AlertTriangle className="w-8 h-8" />
            <p className="text-sm">{t('mediaViewer.loadFailed')}</p>
            <p className="text-xs text-gray-400 break-all">{displayName}</p>
            <a
              href={downloadUrl}
              download
              className="mt-2 inline-flex items-center gap-1 rounded px-3 py-1.5 text-sm text-blue-600 dark:text-blue-400 hover:bg-gray-200 dark:hover:bg-surface-subtle"
            >
              <Download className="w-4 h-4" />
              {t('files.download')}
            </a>
          </div>
        ) : isVideo ? (
          <video
            key={fileKey}
            src={src}
            controls
            autoPlay
            playsInline
            onError={() => setFailedFor(openMedia)}
            className="max-w-full max-h-full object-contain bg-black"
            data-testid="media-viewer-video"
          />
        ) : (
          <div className="flex flex-col items-center gap-4 w-full max-w-xl">
            <Music className="w-16 h-16 text-gray-400 dark:text-gray-500" />
            <p className="text-sm text-gray-700 dark:text-gray-200 break-all text-center">{displayName}</p>
            <audio
              key={fileKey}
              src={src}
              controls
              autoPlay
              onError={() => setFailedFor(openMedia)}
              className="w-full"
              data-testid="media-viewer-audio"
            />
          </div>
        )}
      </div>
    </div>
  );
}
