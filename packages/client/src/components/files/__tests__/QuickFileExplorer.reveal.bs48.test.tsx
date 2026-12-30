/**
 * Story BS-48: a folder link reveals the folder in the quick panel's tree (real FileTree)
 * — the folder and those above it expand and load, its row is focused and scrolled to.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import type { DirectoryEntry } from '@hammoc/shared';
import { QuickFileExplorer } from '../QuickFileExplorer';
import { useFolderRevealStore } from '../../../stores/folderRevealStore';

vi.mock('react-router-dom', () => ({
  useParams: () => ({ sessionId: 'test-session' }),
}));

vi.mock('../../../stores/fileStore.js', () => ({
  useFileStore: Object.assign(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (selector: any) => selector({ recentFiles: {}, openFile: null }),
    { getState: () => ({ requestFileNavigation: vi.fn(), addRecentFile: vi.fn() }) },
  ),
}));

vi.mock('../../../services/api/fileSystem.js', () => ({
  fileSystemApi: { listDirectory: vi.fn(), searchFiles: vi.fn() },
}));

import { fileSystemApi } from '../../../services/api/fileSystem.js';

const dir = (name: string): DirectoryEntry => ({ name, type: 'directory', size: 0, modifiedAt: '2026-12-21T00:00:00Z' });
const file = (name: string): DirectoryEntry => ({ name, type: 'file', size: 1, modifiedAt: '2026-12-21T00:00:00Z' });
const listings: Record<string, DirectoryEntry[]> = {
  '.': [dir('docs'), file('README.md')],
  docs: [dir('guides'), file('index.md')],
  'docs/guides': [file('setup.md')],
};

const row = (name: string) => screen.getByText(name).closest('[role="treeitem"]')!;

describe('QuickFileExplorer — folder reveal (BS-48)', () => {
  const scrollIntoView = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useFolderRevealStore.setState({ request: null });
    Element.prototype.scrollIntoView = scrollIntoView;
    vi.mocked(fileSystemApi.listDirectory).mockImplementation(async (_slug, p) => ({ path: p, entries: listings[p] ?? [] }));
    vi.mocked(fileSystemApi.searchFiles).mockResolvedValue({ query: 'x', results: [] });
  });

  afterEach(() => {
    // @ts-expect-error — jsdom has no scrollIntoView of its own
    delete Element.prototype.scrollIntoView;
  });

  it('expands down to the folder, loads it, focuses and scrolls to its row, and takes the request', async () => {
    render(<QuickFileExplorer projectSlug="proj" />);
    await waitFor(() => expect(screen.getByText('docs')).toBeInTheDocument());
    expect(screen.queryByText('guides')).toBeNull();

    act(() => useFolderRevealStore.getState().requestFolderReveal('proj', 'docs/guides'));

    await waitFor(() => expect(screen.getByText('setup.md')).toBeInTheDocument());
    expect(row('docs')).toHaveAttribute('aria-expanded', 'true');
    expect(row('guides')).toHaveAttribute('aria-expanded', 'true');
    expect(row('guides').className).toContain('ring-2');
    // The row's scroll runs in an effect after it is painted — wait for it, not just the paint.
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    expect(useFolderRevealStore.getState().request).toBeNull();
  });

  it('reveals a folder made after its parent was listed — the listings are read afresh (QA M1)', async () => {
    render(<QuickFileExplorer projectSlug="proj" />);
    await waitFor(() => expect(screen.getByText('docs')).toBeInTheDocument());
    act(() => useFolderRevealStore.getState().requestFolderReveal('proj', 'docs'));
    await waitFor(() => expect(screen.getByText('guides')).toBeInTheDocument());
    // An agent makes docs/report after docs was listed, then links it.
    listings.docs = [...listings.docs, dir('report')];
    listings['docs/report'] = [file('summary.md')];
    try {
      act(() => useFolderRevealStore.getState().requestFolderReveal('proj', 'docs/report'));
      await waitFor(() => expect(screen.getByText('summary.md')).toBeInTheDocument());
      expect(row('report').className).toContain('ring-2');
    } finally {
      listings.docs = listings.docs.filter((e) => e.name !== 'report');
      delete listings['docs/report'];
    }
  });

  it('turns hidden items on to reveal a folder under a hidden name (QA L4)', async () => {
    listings['.'] = [...listings['.'], dir('dist')];
    listings.dist = [file('bundle.js')];
    try {
      render(<QuickFileExplorer projectSlug="proj" />);
      await waitFor(() => expect(screen.getByText('docs')).toBeInTheDocument());
      expect(screen.queryByText('dist')).toBeNull();
      act(() => useFolderRevealStore.getState().requestFolderReveal('proj', 'dist'));
      await waitFor(() => expect(screen.getByText('bundle.js')).toBeInTheDocument());
    } finally {
      listings['.'] = listings['.'].filter((e) => e.name !== 'dist');
      delete listings.dist;
    }
  });

  it('ignores a stale request no explorer took in time (QA L5)', async () => {
    useFolderRevealStore.setState({ request: { projectSlug: 'proj', path: 'docs/guides', seq: 999, at: Date.now() - 60_000 } });
    render(<QuickFileExplorer projectSlug="proj" />);
    await waitFor(() => expect(screen.getByText('docs')).toBeInTheDocument());
    expect(row('docs')).toHaveAttribute('aria-expanded', 'false');
  });

  it('clears a search to show the tree', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<QuickFileExplorer projectSlug="proj" />);
      fireEvent.change(screen.getByPlaceholderText('파일 검색...'), { target: { value: 'x' } });
      await act(async () => { vi.advanceTimersByTime(300); });
      await waitFor(() => expect(screen.queryByRole('tree')).toBeNull());

      act(() => useFolderRevealStore.getState().requestFolderReveal('proj', 'docs'));
      await waitFor(() => expect(screen.getByRole('tree')).toBeInTheDocument());
      await waitFor(() => expect(screen.getByText('index.md')).toBeInTheDocument());
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves another project's request alone", async () => {
    render(<QuickFileExplorer projectSlug="proj" />);
    await waitFor(() => expect(screen.getByText('docs')).toBeInTheDocument());
    act(() => useFolderRevealStore.getState().requestFolderReveal('other', 'docs'));
    expect(useFolderRevealStore.getState().request).toMatchObject({ projectSlug: 'other' });
    expect(row('docs')).toHaveAttribute('aria-expanded', 'false');
  });
});
