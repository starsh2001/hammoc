/**
 * Shared file-open utilities for tool cards and path displays.
 * Centralizes path normalization and image-vs-editor routing.
 */

import { isImagePath, isPdfPath, isVideoPath, isAudioPath } from './languageDetect';
import { useFileStore } from '../stores/fileStore';
import { useImageViewerStore } from '../stores/imageViewerStore';
import { usePdfViewerStore } from '../stores/pdfViewerStore';
import { useMediaViewerStore } from '../stores/mediaViewerStore';
import { useProjectStore } from '../stores/projectStore';
import { useFolderRevealStore } from '../stores/folderRevealStore';
import { fileSystemApi } from '../services/api/fileSystem';
import { toast } from 'sonner';
import { askSecurityOverride, isSecurityOverrideEnabled } from '../stores/securityOverrideStore';
import i18n from '../i18n';

/** True for a file the audio/video player opens (Story BS-48). */
export function isMediaPath(path: string): boolean {
  return isVideoPath(path) || isAudioPath(path);
}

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
 * Open a project file in the appropriate viewer (image, PDF, media) or straight in
 * the text editor.
 */
export function openProjectFile(projectSlug: string, filePath: string, projectRoot: string): void {
  const relativePath = toRelativePath(filePath, projectRoot);
  if (isImagePath(relativePath)) {
    useImageViewerStore.getState().openImageViewer(projectSlug, relativePath);
  } else if (isPdfPath(relativePath)) {
    usePdfViewerStore.getState().openPdfViewer(projectSlug, relativePath);
  } else if (isMediaPath(relativePath)) {
    useMediaViewerStore.getState().openMediaViewer(projectSlug, relativePath);
  } else {
    useFileStore.getState().openFileInEditor(projectSlug, relativePath);
  }
}

/**
 * Open a project file the way its type calls for — image viewer, PDF viewer, media
 * player, else the text editor through its unsaved-edits check. The one routing the
 * file explorers and markdown links share (Story BS-48).
 * - `imageSiblings`: let the image viewer page through the folder's other images.
 * - `targetLine`: line the editor scrolls to.
 */
export function openFileInViewer(
  projectSlug: string,
  path: string,
  options: { imageSiblings?: boolean; targetLine?: number } = {},
): void {
  if (isImagePath(path)) {
    if (options.imageSiblings) void openImageWithSiblings(projectSlug, path);
    else useImageViewerStore.getState().openImageViewer(projectSlug, path);
  } else if (isPdfPath(path)) {
    usePdfViewerStore.getState().openPdfViewer(projectSlug, path);
  } else if (isMediaPath(path)) {
    useMediaViewerStore.getState().openMediaViewer(projectSlug, path);
  } else {
    useFileStore.getState().requestFileNavigation(projectSlug, path, options.targetLine);
  }
}

/** The last segment of a path has no extension (`Makefile`, `.claude`, `src/utils`). */
function hasNoExtension(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0;
}

/** Forward slashes, no repeated slashes or `./` steps — a leading `//` (a network share) kept. */
function normalizeSlashes(path: string): string {
  const unified = path.replace(/\\/g, '/');
  const share = unified.startsWith('//') ? '/' : '';
  const collapsed = unified.replace(/\/{2,}/g, '/').replace(/(^|\/)(\.\/)+/g, '$1');
  return share + collapsed;
}

/** A drive path (`D:/x`), a rooted one (`/x`) or the home folder (`~`, `~/x`). */
function isAbsoluteOrHome(path: string): boolean {
  return /^[A-Za-z]:\//.test(path) || path.startsWith('/') || /^~(\/|$)/.test(path);
}

/**
 * The registered project holding an absolute path, and the path within it ('.' for its
 * root) — the project asked for whenever it holds the path, else the deepest one holding it.
 * Drive paths compare case-insensitively, as Windows does.
 */
export function projectHolding(
  absolutePath: string,
  preferredSlug?: string,
): { projectSlug: string; path: string } | null {
  const target = normalizeSlashes(absolutePath).replace(/\/+$/, '');
  let best: { projectSlug: string; path: string; depth: number } | null = null;
  for (const project of useProjectStore.getState().projects) {
    if (!project.originalPath) continue;
    const root = normalizeSlashes(project.originalPath).replace(/\/+$/, '');
    const fold = (p: string) => (/^[A-Za-z]:/.test(root) ? p.toLowerCase() : p);
    const inside = fold(target) === fold(root) || fold(target).startsWith(fold(root) + '/');
    if (!inside) continue;
    // The project asked for (the conversation's own) wins whenever it holds the path — a
    // monorepo's sub-folder registered as its own project does not pull links out of the
    // conversation; otherwise the deepest project holding it.
    const depth = project.projectSlug === preferredSlug ? Number.MAX_SAFE_INTEGER : root.length;
    if (best && depth <= best.depth) continue;
    best = { projectSlug: project.projectSlug, path: target.length > root.length ? target.slice(root.length + 1) : '.', depth };
  }
  return best && { projectSlug: best.projectSlug, path: best.path };
}

let linkOpenSeq = 0;

/**
 * Open what a markdown link points at (Story BS-48). The link may be project-relative
 * (`src/a.ts`, `./src`, `src\utils\`), absolute in Unix or Windows form (`/home/u/p/a.ts`,
 * `D:\repo\p\`, `d:/repo/p`), under the home folder (`~/x`), with or without a trailing
 * slash. A plain relative file name opens at once; anything else is located by the server
 * (what is there, and where), then:
 * - a folder shows in the file explorer of the project holding it — this one or another;
 *   a folder no project holds is named in a notice (no explorer can show it);
 * - a file opens in the project holding it (so it can be saved there), else read-only
 *   by its absolute path.
 * A network share (`\\server\share`, `//server/share`) is not opened — the server refuses
 * network paths — and says so.
 */
export async function openLinkTarget(projectSlug: string, rawPath: string, targetLine?: number): Promise<void> {
  const seq = ++linkOpenSeq;
  const normalized = normalizeSlashes(rawPath);
  if (normalized.startsWith('//')) {
    // BS-49: with the security-override switch on, the person may open it after a warning —
    // the server grants that one path for a while; otherwise refused with a notice.
    if (!isSecurityOverrideEnabled()) {
      toast.error(i18n.t('chat:markdown.networkPathNotOpened', { path: rawPath }));
      return;
    }
    if (!(await askSecurityOverride('networkShare', rawPath)) || seq !== linkOpenSeq) return;
    try {
      await fileSystemApi.grantNetworkPath(projectSlug, normalized.replace(/\/+$/, ''));
    } catch (err) {
      toast.error((err as Error).message || i18n.t('chat:markdown.networkPathNotOpened', { path: rawPath }));
      return;
    }
    if (seq !== linkOpenSeq) return;
  }
  const trailingSlash = normalized.length > 1 && normalized.endsWith('/');
  const path = trailingSlash ? normalized.replace(/\/+$/, '') : normalized;
  const climbs = path.split('/').includes('..');
  if (!trailingSlash && !climbs && !isAbsoluteOrHome(path) && !hasNoExtension(path)) {
    openFileInViewer(projectSlug, path || '.', { targetLine });
    return;
  }

  let located: { kind: 'file' | 'directory' | 'missing'; path: string } | null = null;
  try {
    located = await fileSystemApi.locate(projectSlug, path || '.');
  } catch {
    // Not located (refused or unreachable) — open it as named; the viewer reports why.
  }
  // Only the latest click acts: a slow lookup must not open over what was clicked since.
  if (seq !== linkOpenSeq) return;
  if (!located) {
    openFileInViewer(projectSlug, path, { targetLine });
    return;
  }
  const holder = projectHolding(located.path, projectSlug);
  if (located.kind === 'directory') {
    if (holder) useFolderRevealStore.getState().requestFolderReveal(holder.projectSlug, holder.path);
    else toast.info(i18n.t('chat:markdown.folderOutsideProjects', { path: normalizeSlashes(located.path) }));
    return;
  }
  if (holder) openFileInViewer(holder.projectSlug, holder.path, { targetLine });
  else openFileInViewer(projectSlug, normalizeSlashes(located.path), { targetLine });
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
