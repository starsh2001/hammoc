/**
 * QuickFileExplorer with the real FileTree — expanded folders survive a search.
 * [RU-12.1.1 v2 verify4 new-24Q]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { DirectoryEntry } from '@hammoc/shared';
import { QuickFileExplorer } from '../QuickFileExplorer';

vi.mock('react-router-dom', () => ({
  useParams: () => ({ sessionId: 'test-session' }),
}));

const mockRequestFileNavigation = vi.fn();

vi.mock('../../../stores/fileStore.js', () => ({
  useFileStore: Object.assign(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (selector: any) => selector({ recentFiles: {}, openFile: null }),
    {
      getState: () => ({
        requestFileNavigation: mockRequestFileNavigation,
        addRecentFile: vi.fn(),
      }),
    },
  ),
}));

vi.mock('../../../services/api/fileSystem.js', () => ({
  fileSystemApi: {
    listDirectory: vi.fn(),
    searchFiles: vi.fn(),
  },
}));

import { fileSystemApi } from '../../../services/api/fileSystem.js';

const rootEntries: DirectoryEntry[] = [
  { name: 'docs', type: 'directory', size: 0, modifiedAt: '2026-02-20T10:00:00Z' },
  { name: 'README.md', type: 'file', size: 512, modifiedAt: '2026-02-19T15:00:00Z' },
];
const docsEntries: DirectoryEntry[] = [
  { name: 'guide.md', type: 'file', size: 100, modifiedAt: '2026-02-20T10:00:00Z' },
];

const docsRow = () => screen.getByText('docs').closest('[role="treeitem"]')!;

describe('QuickFileExplorer — expanded folders across a search (RU-12.1.1 v2 verify4 new-24Q)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(fileSystemApi.listDirectory).mockImplementation(async (_slug, p) =>
      p === 'docs' ? { path: 'docs', entries: docsEntries } : { path: '.', entries: rootEntries });
    vi.mocked(fileSystemApi.searchFiles).mockResolvedValue({
      query: 'read',
      results: [{ path: 'README.md', name: 'README.md', type: 'file' }],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function expandDocsThenSearch() {
    render(<QuickFileExplorer projectSlug="test-project" />);
    await waitFor(() => expect(screen.getByText('docs')).toBeInTheDocument());
    fireEvent.click(screen.getByText('docs'));
    await waitFor(() => expect(screen.getByText('guide.md')).toBeInTheDocument());
    expect(docsRow()).toHaveAttribute('aria-expanded', 'true');

    fireEvent.change(screen.getByPlaceholderText('파일 검색...'), { target: { value: 'read' } });
    await act(async () => { vi.advanceTimersByTime(300); });
    await waitFor(() => expect(screen.queryByRole('tree')).toBeNull());
    await waitFor(() => expect(screen.getByRole('button', { name: /README\.md/ })).toBeInTheDocument());
  }

  it('keeps them after the search is cleared', async () => {
    await expandDocsThenSearch();
    fireEvent.click(screen.getByLabelText('검색어 지우기'));

    await waitFor(() => expect(screen.getByRole('tree')).toBeInTheDocument());
    await waitFor(() => expect(docsRow()).toHaveAttribute('aria-expanded', 'true'));
    expect(screen.getByText('guide.md')).toBeInTheDocument();
  });

  it('keeps them after a search result is opened', async () => {
    await expandDocsThenSearch();
    fireEvent.click(screen.getByRole('button', { name: /README\.md/ }));

    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-project', 'README.md', undefined);
    await waitFor(() => expect(screen.getByRole('tree')).toBeInTheDocument());
    await waitFor(() => expect(docsRow()).toHaveAttribute('aria-expanded', 'true'));
  });
});
