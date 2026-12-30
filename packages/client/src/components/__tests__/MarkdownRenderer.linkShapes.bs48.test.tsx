/**
 * Story BS-48 — every common shape of a file/folder link opens the right thing:
 * relative / absolute, Unix / Windows separators, `/D:/` and `file:` forms, `~`, a
 * trailing slash or none, line suffixes, links into other projects and outside all
 * projects, network shares. The server's `locate` is stood in for by a small resolver
 * over a fixed disk (the real one is covered by the file system route tests).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, cleanup, act } from '@testing-library/react';
import type { ProjectInfo } from '@hammoc/shared';

const nav = vi.fn();
vi.mock('../../stores/fileStore', () => ({
  useFileStore: { getState: () => ({ requestFileNavigation: nav }) },
}));
vi.mock('../../stores/messageStore', () => ({
  useMessageStore: { getState: () => ({ currentProjectSlug: 'win' }) },
}));
const notices: string[] = [];
vi.mock('sonner', () => ({
  toast: { error: (m: string) => notices.push(`error ${m}`), info: (m: string) => notices.push(`info ${m}`) },
}));

const ROOTS: Record<string, string> = { win: 'D:/repo/proj', unix: '/home/u/proj' };
const DIRS = new Set(['d:/repo/proj', 'd:/repo/proj/src', 'd:/repo/proj/src/utils', 'd:/repo/other/src', 'd:/tools',
  '/home/u/proj', '/home/u/proj/src', '/home/u/proj/src/utils', '/home/u/other/docs', '/home/u', '/home/u/.claude']);
const FILES = new Set(['d:/repo/proj/src/a.ts', 'd:/repo/proj/my file.ts', 'd:/repo/proj/dockerfile', 'd:/repo/other/b.ts',
  '/home/u/proj/src/a.ts', '/home/u/proj/clip.mp4', '/home/u/notes.md']);

/** What the server does: `~` → home, relative → under the project root, `.`/`..` folded. */
function serverResolve(slug: string, p: string): string {
  let q = p.replace(/\\/g, '/');
  if (/^~(\/|$)/.test(q)) q = '/home/u' + q.slice(1);
  if (!/^[A-Za-z]:\//.test(q) && !q.startsWith('/')) q = `${ROOTS[slug]}/${q}`;
  const m = q.match(/^([A-Za-z]:)?\/(.*)$/)!;
  const parts: string[] = [];
  for (const s of m[2].split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') parts.pop();
    else parts.push(s);
  }
  return `${m[1] ?? ''}/${parts.join('/')}`;
}

const locate = vi.fn(async (slug: string, p: string) => {
  if (p.startsWith('//') || p.startsWith('\\\\')) throw new Error('PATH_TRAVERSAL');
  const abs = serverResolve(slug, p);
  const key = /^[A-Za-z]:/.test(abs) ? abs.toLowerCase() : abs;
  const kind = DIRS.has(key) ? 'directory' : FILES.has(key) ? 'file' : 'missing';
  // Windows answers in its own separators.
  return { kind, path: /^[A-Za-z]:/.test(abs) ? abs.replace(/\//g, '\\') : abs };
});
vi.mock('../../services/api/fileSystem', () => ({ fileSystemApi: { locate: (...a: [string, string]) => locate(...a) } }));

import { MarkdownRenderer } from '../MarkdownRenderer';
import { useFolderRevealStore } from '../../stores/folderRevealStore';
import { useMediaViewerStore } from '../../stores/mediaViewerStore';
import { useProjectStore } from '../../stores/projectStore';
import { usePreferencesStore } from '../../stores/preferencesStore';

/** Click the one link in `markdown` and say what opened. */
async function open(slug: string, markdown: string, basePath?: string): Promise<string> {
  nav.mockClear();
  notices.length = 0;
  useFolderRevealStore.setState({ request: null });
  useMediaViewerStore.setState({ openMedia: null });
  const { container } = render(<MarkdownRenderer content={markdown} projectSlug={slug} basePath={basePath} />);
  try {
    const a = container.querySelector('a');
    if (!a) return 'text';
    if (!a.getAttribute('href')) return 'no href';
    if (a.getAttribute('target') === '_blank') return 'new tab';
    fireEvent.click(a);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const folder = useFolderRevealStore.getState().request;
    const media = useMediaViewerStore.getState().openMedia;
    if (folder) return `folder ${folder.projectSlug}:${folder.path}`;
    if (media) return `media ${media.projectSlug}:${media.path}`;
    if (nav.mock.calls.length) {
      const [s, p, line] = nav.mock.calls[0];
      return `file ${s}:${p}${line ? `@${line}` : ''}`;
    }
    return notices[0]?.split(' ')[0] ?? 'nothing';
  } finally {
    cleanup();
  }
}

beforeEach(() => {
  locate.mockClear();
  // The security-override warning off: a network share link shows its notice (the warning
  // path, on by default, is covered in securityOverride.bs49.test.tsx).
  usePreferencesStore.setState((st) => ({ preferences: { ...st.preferences, securityOverrideEnabled: false } }));
  useProjectStore.setState({
    projects: [
      { projectSlug: 'win', originalPath: 'D:\\repo\\proj' } as ProjectInfo,
      { projectSlug: 'other', originalPath: 'D:\\repo\\other' } as ProjectInfo,
      { projectSlug: 'unix', originalPath: '/home/u/proj' } as ProjectInfo,
      { projectSlug: 'uother', originalPath: '/home/u/other' } as ProjectInfo,
    ],
  });
});

describe('link shapes (BS-48)', () => {
  it.each<[string, string, string, string?]>([
    // relative — files
    ['win', '[x](src/utils/a.ts)', 'file win:src/utils/a.ts'],
    ['win', '[x](./src/a.ts)', 'file win:src/a.ts'],
    ['win', '[x](src\\utils\\a.ts)', 'file win:src/utils/a.ts'],
    ['win', '[x](../a.ts)', 'file win:docs/a.ts', 'docs/x'],
    ['win', '[x](Dockerfile)', 'file win:Dockerfile'],
    ['win', '[x](src/a.ts:42:5)', 'file win:src/a.ts@42'],
    ['win', '[x](../other/b.ts)', 'file other:b.ts'],
    // relative — folders, with and without the trailing separator
    ['win', '[x](src/utils/)', 'folder win:src/utils'],
    ['win', '[x](src/utils)', 'folder win:src/utils'],
    ['win', '[x](./src/utils/)', 'folder win:src/utils'],
    ['win', '[x](src\\utils\\)', 'folder win:src/utils'],
    ['win', '[x](<src\\utils\\>)', 'folder win:src/utils'],
    ['win', '[x](.)', 'folder win:.'],
    ['win', '[x](./)', 'folder win:.'],
    ['win', '[x](../other/src/)', 'folder other:src'],
    ['unix', '[x](src//utils//)', 'folder unix:src/utils'],
    // Windows absolute — every separator and URI form
    ['win', '[x](D:/repo/proj/src/a.ts)', 'file win:src/a.ts'],
    ['win', '[x](D:\\repo\\proj\\src\\a.ts)', 'file win:src/a.ts'],
    ['win', '[x](<D:\\repo\\proj\\src\\a.ts>)', 'file win:src/a.ts'],
    ['win', '[x](/D:/repo/proj/src/a.ts)', 'file win:src/a.ts'],
    ['win', '[x](file:///D:/repo/proj/src/a.ts)', 'file win:src/a.ts'],
    ['win', '[x](file:///d:/repo/proj/my%20file.ts)', 'file win:my file.ts'],
    ['win', '[x](<D:/repo/proj/my file.ts>)', 'file win:my file.ts'],
    ['win', '[x](D:/repo/proj/src/a.ts:42)', 'file win:src/a.ts@42'],
    ['win', '[x](D:\\repo\\proj\\src\\a.ts:42)', 'file win:src/a.ts@42'],
    ['win', '[x](D:/repo/proj/src/a.ts#L42)', 'file win:src/a.ts@42'],
    ['win', '[x](d:/repo/proj/src/utils/)', 'folder win:src/utils'],
    ['win', '[x](D:/repo/proj/src/utils)', 'folder win:src/utils'],
    ['win', '[x](D:\\repo\\proj\\src\\utils\\)', 'folder win:src/utils'],
    ['win', '[x](<D:\\repo\\proj\\src\\utils\\>)', 'folder win:src/utils'],
    ['win', '[x](/D:/repo/proj/src/utils/)', 'folder win:src/utils'],
    ['win', '[x](file:///D:/repo/proj/src/utils/)', 'folder win:src/utils'],
    ['win', '[x](D:/repo/proj/)', 'folder win:.'],
    ['win', '[x](D:/repo/proj)', 'folder win:.'],
    // Unix absolute, file URLs and the home folder
    ['unix', '[x](/home/u/proj/src/a.ts)', 'file unix:src/a.ts'],
    ['unix', '[x](/home/u/proj/src/utils/)', 'folder unix:src/utils'],
    ['unix', '[x](/home/u/proj/src/utils)', 'folder unix:src/utils'],
    ['unix', '[x](/home/u/proj/)', 'folder unix:.'],
    ['unix', '[x](file:///home/u/proj/src/a.ts)', 'file unix:src/a.ts'],
    ['unix', '[x](file://localhost/home/u/proj/src/a.ts)', 'file unix:src/a.ts'],
    ['unix', '[x](file:///home/u/proj/src/utils/)', 'folder unix:src/utils'],
    ['unix', '[x](~/proj/src/a.ts)', 'file unix:src/a.ts'],
    ['unix', '[x](~/proj/src/)', 'folder unix:src'],
    ['unix', '[x](/home/u/proj/clip.mp4)', 'media unix:clip.mp4'],
    // other projects — opened in the project that holds them (so they save there)
    ['win', '[x](D:/repo/other/src/)', 'folder other:src'],
    ['win', '[x](D:/repo/other/b.ts)', 'file other:b.ts'],
    ['unix', '[x](/home/u/other/docs/)', 'folder uother:docs'],
    // outside every project: a file opens read-only by its path, a folder is named in a notice
    ['unix', '[x](~/notes.md)', 'file unix:/home/u/notes.md'],
    ['unix', '[x](~/.claude/)', 'info'],
    ['unix', '[x](~)', 'info'],
    ['win', '[x](D:/tools/)', 'info'],
    // network shares (warning switched off) are refused with a notice — never a new browser tab
    ['win', '[x](\\\\server\\share\\a.ts)', 'error'],
    ['win', '[x](//server/share/a.ts)', 'error'],
    ['win', '[x](file://server/share/a.ts)', 'error'],
    // nested documents: `~` is never under the document folder, `..` may climb above it (QA L1)
    ['unix', '[x](~/notes.md)', 'file unix:/home/u/notes.md', 'docs'],
    ['win', '[x](../../other/b.ts)', 'file other:b.ts', 'docs'],
    // web links stay web links; code stays code — every kind of code (QA M3, AC 19)
    ['win', '[x](https://example.com/a)', 'new tab'],
    ['win', '`[x](src\\utils\\)`', 'text'],
    ['win', '~~~\n[x](src\\utils\\)\n~~~', 'text'],
    ['win', '````\n```\n[x](src\\utils\\)\n````', 'text'],
    ['win', 'intro\n\n    [x](src\\utils\\)', 'text'],
    ['win', '`a\n[x](src\\utils\\) b`', 'text'],
    ['win', '``a ` [x](src\\utils\\) b``', 'text'],
    ['win', '```\ncode\n```\n[x](src\\utils\\)', 'folder win:src/utils'],
  ])('%s %s → %s', async (slug, markdown, expected, basePath) => {
    expect(await open(slug, markdown, basePath)).toBe(expected);
  });

  it.each([
    ['~~~ fence', '~~~\n[x](src\\utils\\)\n~~~'],
    ['four-backtick fence', '````\n[x](src\\utils\\)\n````'],
    ['indented block', 'intro\n\n    [x](src\\utils\\)'],
    ['inline code across lines', 'see `a\n[x](src\\utils\\)` here'],
  ])('leaves the backslash of %s as written (QA M3)', (_name, markdown) => {
    const { container } = render(<MarkdownRenderer content={markdown} projectSlug="win" />);
    expect(container.textContent).toContain('[x](src\\utils\\)');
    expect(container.textContent).not.toContain('src\\utils\\\\');
    cleanup();
  });

  it('opens a plain relative file name without asking the server', async () => {
    await open('win', '[x](src/a.ts)');
    await open('win', '[x](docs/guide.md#L3)');
    expect(locate).not.toHaveBeenCalled();
  });
});
