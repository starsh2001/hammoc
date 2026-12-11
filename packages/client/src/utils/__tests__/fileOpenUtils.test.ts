import { describe, it, expect, vi } from 'vitest';
import { toRelativePath } from '../fileOpenUtils';

describe('toRelativePath', () => {
  it('converts absolute path to relative', () => {
    expect(toRelativePath('d:/repo/project/src/file.tsx', 'd:/repo/project')).toBe('src/file.tsx');
  });

  it('handles backslash paths', () => {
    expect(toRelativePath('d:\\repo\\project\\src\\file.tsx', 'd:\\repo\\project')).toBe('src/file.tsx');
  });

  it('handles mixed separators', () => {
    expect(toRelativePath('d:\\repo\\project/src/file.tsx', 'd:/repo/project')).toBe('src/file.tsx');
  });

  it('handles case-insensitive comparison on Windows', () => {
    expect(toRelativePath('D:\\Repo\\Project\\src\\file.tsx', 'd:\\repo\\project')).toBe('src/file.tsx');
  });

  it('returns original path when root does not match', () => {
    expect(toRelativePath('/other/path/file.tsx', '/repo/project')).toBe('/other/path/file.tsx');
  });

  it('returns original path when projectRoot is empty', () => {
    expect(toRelativePath('/repo/project/file.tsx', '')).toBe('/repo/project/file.tsx');
  });

  it('strips trailing slashes from root', () => {
    expect(toRelativePath('d:/repo/project/file.tsx', 'd:/repo/project/')).toBe('file.tsx');
  });

  it('handles already relative paths', () => {
    expect(toRelativePath('src/file.tsx', 'd:/repo/project')).toBe('src/file.tsx');
  });

  // RU-12.1.1 v2 #19: POSIX paths are case-sensitive — a sibling that differs from
  // the root only in case is another directory, not the project.
  it('keeps a POSIX path whose case differs from the root absolute', () => {
    expect(toRelativePath('/repo/app/file.txt', '/repo/App')).toBe('/repo/app/file.txt');
    expect(toRelativePath('/repo/App/file.txt', '/repo/App')).toBe('file.txt');
  });
});

// RU-12.1.1 v2 #18: two image clicks while the first one's folder listing is slow.
describe('openImageWithSiblings', () => {
  it('opens only the latest clicked image', async () => {
    vi.resetModules();
    const answers: Record<string, (v: unknown) => void> = {};
    vi.doMock('../../services/api/fileSystem', () => ({
      fileSystemApi: {
        listDirectory: (_slug: string, dir: string) => new Promise((r) => { answers[dir] = r; }),
      },
    }));
    const { openImageWithSiblings } = await import('../fileOpenUtils');
    const { useImageViewerStore } = await import('../../stores/imageViewerStore');
    const opened = vi.spyOn(useImageViewerStore.getState(), 'openImageViewerUrls');
    const listing = (dir: string, names: string[]) => ({
      path: dir,
      entries: names.map((name) => ({ name, type: 'file', size: 1, modifiedAt: '2026-10-27T00:00:00Z' })),
    });

    const first = openImageWithSiblings('p', 'big/a.png');
    const second = openImageWithSiblings('p', 'small/b.png');
    answers.small(listing('small', ['b.png', 'c.png']));
    await second;
    answers.big(listing('big', ['a.png', 'z.png']));
    await first;

    expect(opened).toHaveBeenCalledTimes(1);
    expect(opened.mock.calls[0][0][opened.mock.calls[0][1]].name).toBe('small/b.png');
    vi.doUnmock('../../services/api/fileSystem');
  });
});
