/**
 * Story BS-48: one routing for file opens (media player added), and the link opener's
 * own rules — which project holds a path, a stale lookup, a lookup that fails. The many
 * link shapes are covered end to end in MarkdownRenderer.linkShapes.bs48.test.tsx.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const locate = vi.fn();
vi.mock('../../services/api/fileSystem', () => ({
  fileSystemApi: { locate: (...args: unknown[]) => locate(...args) },
}));
const notices: string[] = [];
vi.mock('sonner', () => ({
  toast: { error: (m: string) => notices.push(m), info: (m: string) => notices.push(m) },
}));

import { openFileInViewer, openLinkTarget, isMediaPath, projectHolding } from '../fileOpenUtils';
import { useFileStore } from '../../stores/fileStore';
import { useImageViewerStore } from '../../stores/imageViewerStore';
import { usePdfViewerStore } from '../../stores/pdfViewerStore';
import { useMediaViewerStore } from '../../stores/mediaViewerStore';
import { useFolderRevealStore } from '../../stores/folderRevealStore';
import { useProjectStore } from '../../stores/projectStore';
import { usePreferencesStore } from '../../stores/preferencesStore';
import type { ProjectInfo } from '@hammoc/shared';

const navigate = vi.fn();
const openImage = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  notices.length = 0;
  useFileStore.setState({ requestFileNavigation: navigate });
  useImageViewerStore.setState({ openImageViewer: openImage });
  usePdfViewerStore.setState({ openPdf: null });
  useMediaViewerStore.setState({ openMedia: null });
  useFolderRevealStore.setState({ request: null });
  useProjectStore.setState({
    projects: [
      { projectSlug: 'p', originalPath: 'D:\\repo\\proj' } as ProjectInfo,
      { projectSlug: 'nested', originalPath: 'D:\\repo\\proj\\packages\\inner' } as ProjectInfo,
      { projectSlug: 'twin', originalPath: 'd:/repo/proj' } as ProjectInfo,
      { projectSlug: 'u', originalPath: '/home/u/App' } as ProjectInfo,
    ],
  });
});

describe('openFileInViewer', () => {
  it.each(['clip.mp4', 'a/b.MOV', 'song.mp3', 'x.flac', 'v.webm', 'n.opus'])('opens %s in the media player', (path) => {
    openFileInViewer('p', path);
    expect(useMediaViewerStore.getState().openMedia).toEqual({ projectSlug: 'p', path });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('leaves formats browsers rarely play to the editor', () => {
    expect(isMediaPath('movie.mkv')).toBe(false);
    openFileInViewer('p', 'movie.mkv');
    expect(navigate).toHaveBeenCalledWith('p', 'movie.mkv', undefined);
  });

  it('keeps the image, PDF and editor branches (with the line)', () => {
    openFileInViewer('p', 'pic.png');
    expect(openImage).toHaveBeenCalledWith('p', 'pic.png');
    openFileInViewer('p', 'doc.pdf');
    expect(usePdfViewerStore.getState().openPdf).toEqual({ projectSlug: 'p', path: 'doc.pdf' });
    openFileInViewer('p', 'src/a.ts', { targetLine: 42 });
    expect(navigate).toHaveBeenCalledWith('p', 'src/a.ts', 42);
  });
});

describe('projectHolding', () => {
  it('finds the deepest project holding the path, in either separator and drive case', () => {
    expect(projectHolding('D:\\repo\\proj\\src\\a.ts', 'p')).toEqual({ projectSlug: 'p', path: 'src/a.ts' });
    expect(projectHolding('d:/REPO/proj/packages/inner/x')).toEqual({ projectSlug: 'nested', path: 'x' });
    expect(projectHolding('D:/repo/proj', 'p')).toEqual({ projectSlug: 'p', path: '.' });
  });

  it("keeps the conversation's own project when it holds the path, even with a deeper one inside (QA L6)", () => {
    expect(projectHolding('d:/REPO/proj/packages/inner/x', 'p')).toEqual({ projectSlug: 'p', path: 'packages/inner/x' });
    expect(projectHolding('d:/repo/proj/packages/inner/x', 'u')).toEqual({ projectSlug: 'nested', path: 'x' });
  });

  it('prefers the project asked for when two share a root', () => {
    expect(projectHolding('D:/repo/proj/a.ts', 'twin')?.projectSlug).toBe('twin');
    expect(projectHolding('D:/repo/proj/a.ts', 'p')?.projectSlug).toBe('p');
  });

  it('keeps Unix paths case-sensitive and a sibling with a shared prefix outside', () => {
    expect(projectHolding('/home/u/App/a.ts')).toEqual({ projectSlug: 'u', path: 'a.ts' });
    expect(projectHolding('/home/u/app/a.ts')).toBeNull();
    expect(projectHolding('D:/repo/project2/a.ts')).toBeNull();
  });
});

describe('openLinkTarget', () => {
  it('opens a folder of another project in that project, and names one no project holds', async () => {
    locate.mockResolvedValueOnce({ kind: 'directory', path: 'D:\\repo\\proj\\packages\\inner\\lib' });
    await openLinkTarget('u', 'D:/repo/proj/packages/inner/lib/');
    expect(useFolderRevealStore.getState().request).toMatchObject({ projectSlug: 'nested', path: 'lib' });

    locate.mockResolvedValueOnce({ kind: 'directory', path: 'C:\\tools' });
    await openLinkTarget('p', 'C:/tools/');
    expect(notices[0]).toContain('C:/tools');
  });

  it('opens as named when the lookup fails, and a missing path the same way', async () => {
    locate.mockRejectedValueOnce(new Error('offline'));
    await openLinkTarget('p', 'D:/repo/proj/src/x.ts', 7);
    expect(navigate).toHaveBeenLastCalledWith('p', 'D:/repo/proj/src/x.ts', 7);

    locate.mockResolvedValueOnce({ kind: 'missing', path: 'D:\\repo\\proj\\gone.md' });
    await openLinkTarget('p', 'D:/repo/proj/gone.md');
    expect(navigate).toHaveBeenLastCalledWith('p', 'gone.md', undefined);
  });

  it('acts only on the latest click when a lookup is slow', async () => {
    let answer: (v: unknown) => void = () => {};
    locate.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    const slow = openLinkTarget('p', 'docs/');
    await openLinkTarget('p', 'README.md');
    answer({ kind: 'directory', path: 'D:\\repo\\proj\\docs' });
    await slow;
    expect(useFolderRevealStore.getState().request).toBeNull();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith('p', 'README.md', undefined);
  });

  it('with the warning switched off, refuses a network share with a notice, asking no one', async () => {
    usePreferencesStore.setState((st) => ({ preferences: { ...st.preferences, securityOverrideEnabled: false } }));
    await openLinkTarget('p', '\\\\nas\\share\\a.ts');
    expect(locate).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(notices).toHaveLength(1);
  });
});
