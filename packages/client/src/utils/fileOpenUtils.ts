/**
 * Shared file-open utilities for tool cards and path displays.
 * Centralizes path normalization and image-vs-editor routing.
 */

import { isImagePath, isPdfPath } from './languageDetect';
import { useFileStore } from '../stores/fileStore';
import { useImageViewerStore } from '../stores/imageViewerStore';
import { usePdfViewerStore } from '../stores/pdfViewerStore';
import { fileSystemApi } from '../services/api/fileSystem';

/**
 * Convert an absolute file path to a project-relative path.
 * Tool calls return absolute paths (e.g. d:\repo\project\src\file.tsx);
 * project-relative paths keep tab titles and viewer labels readable.
 * Paths outside the project root stay absolute — the server accepts them
 * for read-only access.
 */
export function toRelativePath(absolutePath: string, projectRoot: string): string {
  if (!projectRoot) return absolutePath;
  // Normalize separators to forward slash for comparison
  const normAbs = absolutePath.replace(/\\/g, '/');
  const normRoot = projectRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  // Windows paths (drive letter) compare case-insensitively, as NTFS does (D:\ vs d:\);
  // POSIX paths compare exactly — `/repo/app` is not inside `/repo/App` there.
  const caseInsensitive = /^[A-Za-z]:/.test(normRoot);
  const fold = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  if (fold(normAbs).startsWith(fold(normRoot) + '/')) {
    return normAbs.slice(normRoot.length + 1);
  }
  // Already relative or different root — return as-is
  return absolutePath;
}

/**
 * Open a project file in the appropriate viewer (image viewer or text editor).
 */
export function openProjectFile(projectSlug: string, filePath: string, projectRoot: string): void {
  const relativePath = toRelativePath(filePath, projectRoot);
  if (isImagePath(relativePath)) {
    useImageViewerStore.getState().openImageViewer(projectSlug, relativePath);
  } else if (isPdfPath(relativePath)) {
    usePdfViewerStore.getState().openPdfViewer(projectSlug, relativePath);
  } else {
    useFileStore.getState().openFileInEditor(projectSlug, relativePath);
  }
}

/**
 * Open an image from the file explorer, collecting sibling images in the same
 * directory so the viewer can navigate ←/→ through them. Falls back to the
 * single-image path when listing fails or there are no siblings.
 */
let imageOpenSeq = 0;

export async function openImageWithSiblings(projectSlug: string, relativePath: string): Promise<void> {
  const normalized = relativePath.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  const dir = lastSlash >= 0 ? normalized.slice(0, lastSlash) : '.';
  // Only the latest click opens: a slow sibling listing for an earlier image must
  // not open it over the one clicked since.
  const seq = ++imageOpenSeq;
  try {
    const listing = await fileSystemApi.listDirectory(projectSlug, dir);
    if (seq !== imageOpenSeq) return;
    const siblings = listing.entries
      .filter(e => e.type === 'file' && isImagePath(e.name))
      .map(e => {
        const rel = dir === '.' ? e.name : `${dir}/${e.name}`;
        return {
          url: `/api/projects/${projectSlug}/fs/raw?path=${encodeURIComponent(rel)}`,
          name: rel,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    const idx = siblings.findIndex(s => s.name === normalized);
    if (idx >= 0 && siblings.length > 1) {
      useImageViewerStore.getState().openImageViewerUrls(siblings, idx);
      return;
    }
  } catch {
    // Listing failed — fall back to single-image open below.
  }
  if (seq !== imageOpenSeq) return;
  useImageViewerStore.getState().openImageViewer(projectSlug, relativePath);
}
