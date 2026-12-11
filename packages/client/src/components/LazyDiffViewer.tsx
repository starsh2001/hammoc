/**
 * DiffViewer behind a lazy boundary (Story BS-28).
 *
 * The diff viewer carries the CodeMirror core, merge view and theme, but it only renders after
 * a click (tool card, response card, Git tab, runner source panel). Importing it statically
 * from those places pinned all of that into the chat route's first load; this wrapper fetches
 * the chunk the first time a diff actually opens.
 */

import { Suspense } from 'react';
import type { DiffViewerProps } from './DiffViewer';
import { lazyChunk } from '../utils/chunkReload';

const DiffViewerChunk = lazyChunk('overlay:diff-viewer', () =>
  import('./DiffViewer').then((m) => ({ default: m.DiffViewer })),
);

export function LazyDiffViewer(props: DiffViewerProps) {
  return (
    <Suspense fallback={null}>
      <DiffViewerChunk {...props} />
    </Suspense>
  );
}
