/**
 * The PDF, diagram and media viewers, loaded on first use.
 *
 * Each chunk is fetched only when its viewer first opens — pdf.js and mermaid (with
 * d3) are hundreds of KB each. From then on the viewer stays mounted and renders
 * nothing while closed, like the image viewer and the editor: its back-button entry
 * is taken out by the closed render, and browser forward can reopen it only while
 * its history listener is alive. Mounting them only while open removed both.
 */

import { Suspense, useState } from 'react';
import { lazyChunk } from '../../utils/chunkReload';
import { usePdfViewerStore } from '../../stores/pdfViewerStore';
import { useMermaidViewerStore } from '../../stores/mermaidViewerStore';
import { useMediaViewerStore } from '../../stores/mediaViewerStore';

const PdfViewer = lazyChunk('overlay:pdf-viewer', () =>
  import('./PdfViewer').then((m) => ({ default: m.PdfViewer })),
);

const MermaidViewer = lazyChunk('overlay:mermaid-viewer', () =>
  import('./MermaidViewer').then((m) => ({ default: m.MermaidViewer })),
);

const MediaViewer = lazyChunk('overlay:media-viewer', () =>
  import('./MediaViewer').then((m) => ({ default: m.MediaViewer })),
);

export function LazyViewers() {
  const pdfOpen = usePdfViewerStore((s) => s.openPdf !== null);
  const mermaidOpen = useMermaidViewerStore((s) => s.openMermaid !== null);
  const mediaOpen = useMediaViewerStore((s) => s.openMedia !== null);
  const [pdfUsed, setPdfUsed] = useState(false);
  const [mermaidUsed, setMermaidUsed] = useState(false);
  const [mediaUsed, setMediaUsed] = useState(false);
  if (pdfOpen && !pdfUsed) setPdfUsed(true);
  if (mermaidOpen && !mermaidUsed) setMermaidUsed(true);
  if (mediaOpen && !mediaUsed) setMediaUsed(true);

  return (
    <>
      {(pdfOpen || pdfUsed) && (
        <Suspense fallback={null}>
          <PdfViewer />
        </Suspense>
      )}
      {(mermaidOpen || mermaidUsed) && (
        <Suspense fallback={null}>
          <MermaidViewer />
        </Suspense>
      )}
      {(mediaOpen || mediaUsed) && (
        <Suspense fallback={null}>
          <MediaViewer />
        </Suspense>
      )}
    </>
  );
}
