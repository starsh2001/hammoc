/**
 * FileExplorerTab Tests
 * [Source: Story 13.2 - Task 4.1]
 * [Extended: Story 13.3 - Task 6.3 — CRUD integration tests]
 */

import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { FileExplorerTab } from '../FileExplorerTab.js';
import type { DirectoryEntry } from '@hammoc/shared';

// Mock fileSystemApi
vi.mock('../../../services/api/fileSystem.js', () => ({
  fileSystemApi: {
    listDirectory: vi.fn(),
    searchFiles: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn(),
    createEntry: vi.fn(),
    deleteEntry: vi.fn(),
    renameEntry: vi.fn(),
  },
}));

// Mock fileStore
const mockRequestFileNavigation = vi.fn();
let mockOpenFile: { path: string } | null = null;
vi.mock('../../../stores/fileStore.js', () => ({
  useFileStore: Object.assign(
    (selector: (state: { openFile: { path: string } | null }) => unknown) =>
      selector({ openFile: mockOpenFile }),
    {
      getState: () => ({
        requestFileNavigation: mockRequestFileNavigation,
      }),
    },
  ),
}));

// Mock preferencesStore
vi.mock('../../../stores/preferencesStore.js', () => ({
  usePreferencesStore: (selector: (state: { preferences: { fileExplorerViewMode?: string } }) => unknown) =>
    selector({ preferences: { fileExplorerViewMode: 'list' } }),
}));

import { fileSystemApi } from '../../../services/api/fileSystem.js';
import { useFolderRevealStore } from '../../../stores/folderRevealStore.js';

const mockRootEntries: DirectoryEntry[] = [
  { name: 'src', type: 'directory', size: 0, modifiedAt: '2026-02-20T10:00:00Z' },
  { name: 'node_modules', type: 'directory', size: 0, modifiedAt: '2026-02-20T09:00:00Z' },
  { name: '.git', type: 'directory', size: 0, modifiedAt: '2026-02-20T08:00:00Z' },
  { name: 'package.json', type: 'file', size: 1024, modifiedAt: '2026-02-20T10:00:00Z' },
  { name: 'README.md', type: 'file', size: 512, modifiedAt: '2026-02-19T15:00:00Z' },
  { name: '.env', type: 'file', size: 128, modifiedAt: '2026-02-18T12:00:00Z' },
];

function renderWithRouter(initialPath = '/project/test-project/files') {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/project/:projectSlug/files" element={<FileExplorerTab />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockOpenFile = null;
  vi.mocked(fileSystemApi.listDirectory).mockResolvedValue({ path: '.', entries: mockRootEntries });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('FileExplorerTab', () => {
  // TC-FET-1: FileExplorerTab renders and FileTree is displayed (AC2)
  it('renders and displays FileTree', async () => {
    renderWithRouter();

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    expect(screen.getByText('package.json')).toBeInTheDocument();
    expect(screen.getByRole('tree')).toBeInTheDocument();
  });

  // TC-FET-2: Breadcrumb shows initial "Root" (AC3)
  it('displays breadcrumb with Root initially', async () => {
    renderWithRouter();

    await waitFor(() => {
      expect(screen.getByText('Root')).toBeInTheDocument();
    });

    const breadcrumbNav = screen.getByRole('navigation', { name: '경로' });
    expect(breadcrumbNav).toBeInTheDocument();

    const currentPage = breadcrumbNav.querySelector('[aria-current="page"]');
    expect(currentPage?.textContent).toBe('Root');
  });

  // TC-FET-3: Search input exists with placeholder (AC4)
  it('has search input with placeholder', async () => {
    renderWithRouter();

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText('검색...');
    expect(searchInput).toBeInTheDocument();
  });

  // TC-FET-4: Search input shows search results from server API (AC4)
  it('shows search results from server API when typing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    vi.mocked(fileSystemApi.searchFiles).mockResolvedValue({
      query: 'App',
      results: [
        { path: 'src/App.tsx', name: 'App.tsx', type: 'file' },
      ],
    });

    renderWithRouter();

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText('검색...');
    fireEvent.change(searchInput, { target: { value: 'App' } });

    // Advance debounce timer
    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    await waitFor(() => {
      expect(fileSystemApi.searchFiles).toHaveBeenCalledWith('test-project', 'App', false, expect.any(AbortSignal));
    });

    await waitFor(() => {
      expect(screen.getByText('App.tsx')).toBeInTheDocument();
    });

    // FileTree should be replaced by search results (tree role gone)
    expect(screen.queryByRole('tree')).not.toBeInTheDocument();

    vi.useRealTimers();
  });

  // TC-FET-5: Hidden files toggle works
  it('toggles hidden files visibility', async () => {
    renderWithRouter();

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    // Hidden files should be hidden by default
    expect(screen.queryByText('.git')).not.toBeInTheDocument();
    expect(screen.queryByText('node_modules')).not.toBeInTheDocument();

    // Click toggle button
    const toggleButton = screen.getByLabelText('숨김 파일 표시');
    fireEvent.click(toggleButton);

    // Now hidden files should be visible
    await waitFor(() => {
      expect(screen.getByText('.git')).toBeInTheDocument();
    });
    expect(screen.getByText('node_modules')).toBeInTheDocument();
  });

  // TC-FET-6: File selection calls requestFileNavigation (AC2)
  it('calls requestFileNavigation when file is selected', async () => {
    renderWithRouter();

    await waitFor(() => {
      expect(screen.getByText('package.json')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('package.json'));

    expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-project', 'package.json', undefined);
  });

  // TC-FET-7: Clear button resets search text and shows FileTree (AC4)
  it('clears search text when X button is clicked', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    vi.mocked(fileSystemApi.searchFiles).mockResolvedValue({
      query: 'App',
      results: [
        { path: 'src/App.tsx', name: 'App.tsx', type: 'file' },
      ],
    });

    renderWithRouter();

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText('검색...');
    fireEvent.change(searchInput, { target: { value: 'App' } });

    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    // Should show search results (no tree)
    await waitFor(() => {
      expect(screen.queryByRole('tree')).not.toBeInTheDocument();
    });

    // Click clear button
    const clearButton = screen.getByLabelText('검색어 지우기');
    fireEvent.click(clearButton);

    // FileTree should be back
    await waitFor(() => {
      expect(screen.getByRole('tree')).toBeInTheDocument();
    });
    expect((searchInput as HTMLInputElement).value).toBe('');

    vi.useRealTimers();
  });

  // TC-FET-8: Breadcrumb updates on directory navigation (AC3)
  it('updates breadcrumb when directory is expanded', async () => {
    vi.mocked(fileSystemApi.listDirectory)
      .mockResolvedValueOnce({ path: '.', entries: mockRootEntries })
      .mockResolvedValueOnce({
        path: 'src',
        entries: [
          { name: 'components', type: 'directory', size: 0, modifiedAt: '2026-02-20T10:00:00Z' },
          { name: 'App.tsx', type: 'file', size: 2048, modifiedAt: '2026-02-20T10:00:00Z' },
          { name: 'main.tsx', type: 'file', size: 256, modifiedAt: '2026-02-19T14:00:00Z' },
        ],
      });

    renderWithRouter();

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    // Expand src directory (triggers onNavigate)
    fireEvent.click(screen.getByText('src'));

    await waitFor(() => {
      expect(screen.getByText('App.tsx')).toBeInTheDocument();
    });

    // Breadcrumb should now show "Root > src"
    const breadcrumbNav = screen.getByRole('navigation', { name: '경로' });
    const currentPage = breadcrumbNav.querySelector('[aria-current="page"]');
    expect(currentPage?.textContent).toBe('src');

    // Root should be clickable (not aria-current)
    const rootButton = breadcrumbNav.querySelector('button');
    expect(rootButton?.textContent).toBe('Root');

    // Click Root to reset breadcrumb
    fireEvent.click(rootButton!);

    // Now Root should be aria-current again
    const updatedCurrent = breadcrumbNav.querySelector('[aria-current="page"]');
    expect(updatedCurrent?.textContent).toBe('Root');
  });

  // --- Story 13.3: CRUD Integration Tests ---

  // TC-FET-9: FileTree receives enableContextMenu={true} prop
  it('passes enableContextMenu={true} to FileTree', async () => {
    renderWithRouter();

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    // Verify context menu works (which means enableContextMenu=true was passed)
    fireEvent.contextMenu(screen.getByText('src'));

    await waitFor(() => {
      expect(screen.getByText('새 파일')).toBeInTheDocument();
    });
  });

  // TC-FET-10: FileTree receives CRUD callback props
  it('passes CRUD callbacks to FileTree', async () => {
    vi.mocked(fileSystemApi.createEntry).mockResolvedValue({ success: true, type: 'file', path: 'src/test.txt' });

    renderWithRouter();

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    // Test that create callback works through the flow
    fireEvent.contextMenu(screen.getByText('src'));
    await waitFor(() => {
      expect(screen.getByText('새 파일')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('새 파일'));
    await waitFor(() => {
      expect(screen.getByLabelText('새 항목 이름')).toBeInTheDocument();
    });

    const input = screen.getByLabelText('새 항목 이름');
    fireEvent.change(input, { target: { value: 'test.txt' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(fileSystemApi.createEntry).toHaveBeenCalledWith('test-project', 'src/test.txt', 'file');
    });
  });

  // --- View Mode Toggle Tests ---

  // TC-FET-11: View mode toggle button exists and switches between list/grid
  it('toggles between list and grid view', async () => {
    renderWithRouter();

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    // Default is list view (tree role present)
    expect(screen.getByRole('tree')).toBeInTheDocument();

    // Toggle to grid view
    const toggleButton = screen.getByLabelText('그리드 뷰');
    fireEvent.click(toggleButton);

    // Tree should be gone, grid items should appear
    await waitFor(() => {
      expect(screen.queryByRole('tree')).not.toBeInTheDocument();
    });

    // Should still show entries (loaded by FileGridView)
    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    // Toggle back to list view
    const listButton = screen.getByLabelText('리스트 뷰');
    fireEvent.click(listButton);

    await waitFor(() => {
      expect(screen.getByRole('tree')).toBeInTheDocument();
    });
  });

  // TC-FET-12: Grid view shows current directory items
  it('shows grid view with current directory items', async () => {
    renderWithRouter();

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    // Switch to grid
    fireEvent.click(screen.getByLabelText('그리드 뷰'));

    await waitFor(() => {
      expect(screen.queryByRole('tree')).not.toBeInTheDocument();
    });

    // Grid should show non-hidden entries
    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });
    expect(screen.getByText('package.json')).toBeInTheDocument();
    expect(screen.getByText('README.md')).toBeInTheDocument();
  });

  // Story BS-48 AC 14: in the list view the folder and those above it expand and its row is focused.
  it('expands down to a folder a link reveals, in the list view', async () => {
    vi.mocked(fileSystemApi.listDirectory).mockImplementation(async (_slug, p) =>
      p === 'src'
        ? { path: 'src', entries: [{ name: 'lib', type: 'directory', size: 0, modifiedAt: '2026-02-20T10:00:00Z' }] }
        : p === 'src/lib'
          ? { path: 'src/lib', entries: [{ name: 'util.ts', type: 'file', size: 10, modifiedAt: '2026-02-20T10:00:00Z' }] }
          : { path: '.', entries: mockRootEntries });
    renderWithRouter();
    await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());

    act(() => useFolderRevealStore.getState().requestFolderReveal('test-project', 'src/lib'));

    await waitFor(() => expect(screen.getByText('util.ts')).toBeInTheDocument());
    const libRow = screen.getAllByText('lib').map((el) => el.closest('[role="treeitem"]')).find(Boolean)!;
    expect(libRow).toHaveAttribute('aria-expanded', 'true');
    expect(libRow.className).toContain('ring-2');
    expect(screen.getAllByText('src').map((el) => el.closest('[role="treeitem"]')).find(Boolean)).toHaveAttribute('aria-expanded', 'true');
  });

  // Story BS-48: a folder link enters the folder in the grid view (and the breadcrumb).
  it('enters a folder a link reveals, in the grid view', async () => {
    vi.mocked(fileSystemApi.listDirectory).mockImplementation(async (_slug, p) =>
      p === 'src'
        ? { path: 'src', entries: [{ name: 'App.tsx', type: 'file', size: 2048, modifiedAt: '2026-02-20T10:00:00Z' }] }
        : { path: '.', entries: mockRootEntries });
    renderWithRouter();
    await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());
    fireEvent.click(screen.getByLabelText('그리드 뷰'));
    await waitFor(() => expect(screen.queryByRole('tree')).not.toBeInTheDocument());

    act(() => useFolderRevealStore.getState().requestFolderReveal('test-project', 'src'));

    await waitFor(() => expect(screen.getByText('App.tsx')).toBeInTheDocument());
    const currentPage = screen.getByRole('navigation', { name: '경로' }).querySelector('[aria-current="page"]');
    expect(currentPage?.textContent).toBe('src');
    expect(useFolderRevealStore.getState().request).toBeNull();
  });

  // TC-FET-13: Grid view folder click updates breadcrumb
  it('updates breadcrumb when folder is clicked in grid view', async () => {
    vi.mocked(fileSystemApi.listDirectory)
      .mockResolvedValueOnce({ path: '.', entries: mockRootEntries })
      .mockResolvedValueOnce({ path: '.', entries: mockRootEntries })
      .mockResolvedValueOnce({
        path: 'src',
        entries: [
          { name: 'App.tsx', type: 'file', size: 2048, modifiedAt: '2026-02-20T10:00:00Z' },
        ],
      });

    renderWithRouter();

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    // Switch to grid
    fireEvent.click(screen.getByLabelText('그리드 뷰'));

    await waitFor(() => {
      expect(screen.queryByRole('tree')).not.toBeInTheDocument();
    });

    // Click src folder in grid
    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('src'));

    // Breadcrumb should update to "Root > src"
    await waitFor(() => {
      expect(screen.getByText('App.tsx')).toBeInTheDocument();
    });

    const breadcrumbNav = screen.getByRole('navigation', { name: '경로' });
    const currentPage = breadcrumbNav.querySelector('[aria-current="page"]');
    expect(currentPage?.textContent).toBe('src');
  });

  // RU-12.1.1 v2 #6: tapping into the name input (to place the caret, or to raise
  // the mobile keyboard) must not hand focus to the explorer and blur the input.
  it('keeps an inline name input open when it is clicked', async () => {
    renderWithRouter();
    await waitFor(() => expect(screen.getByText('package.json')).toBeInTheDocument());

    fireEvent.contextMenu(screen.getByText('package.json'));
    fireEvent.click(screen.getByText('새 파일'));
    const input = screen.getByLabelText('새 항목 이름');
    expect(document.activeElement).toBe(input);

    fireEvent.click(input);

    expect(document.activeElement).toBe(input);
    expect(screen.getByLabelText('새 항목 이름')).toBeInTheDocument();
    expect(fileSystemApi.createEntry).not.toHaveBeenCalled();
  });

  // RU-12.1.1 v2 #15: an answer for a query the user typed past, or cleared.
  describe('late search answers', () => {
    function stubSearch() {
      const pending: Record<string, (r: { query: string; results: { path: string; name: string; type: 'file' }[] }) => void> = {};
      vi.mocked(fileSystemApi.searchFiles).mockImplementation((_slug, query) =>
        new Promise((resolve) => { pending[query] = resolve; }));
      const answer = async (query: string) => {
        await act(async () => {
          pending[query]({ query, results: [{ path: `${query}-hit.ts`, name: `${query}-hit.ts`, type: 'file' }] });
        });
      };
      return answer;
    }

    it('shows the latest query results even when an earlier answer arrives last', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const answer = stubSearch();
      renderWithRouter();
      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());
      const box = screen.getByPlaceholderText('검색...');

      fireEvent.change(box, { target: { value: 'ab' } });
      await act(async () => { vi.advanceTimersByTime(300); });
      fireEvent.change(box, { target: { value: 'abc' } });
      await act(async () => { vi.advanceTimersByTime(300); });
      await answer('abc');
      await answer('ab');

      expect(screen.getByText('abc-hit.ts')).toBeInTheDocument();
      expect(screen.queryByText('ab-hit.ts')).toBeNull();
    });

    it('stays on the tree when the answer comes after the search box was cleared', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const answer = stubSearch();
      renderWithRouter();
      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());
      const box = screen.getByPlaceholderText('검색...');

      fireEvent.change(box, { target: { value: 'ab' } });
      await act(async () => { vi.advanceTimersByTime(300); });
      fireEvent.change(box, { target: { value: '' } });
      await answer('ab');

      expect(screen.queryByText('ab-hit.ts')).toBeNull();
      expect(screen.getByRole('tree')).toBeInTheDocument();
    });

    it('cancels the request of a query the user typed past', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      stubSearch();
      renderWithRouter();
      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());
      const box = screen.getByPlaceholderText('검색...');

      fireEvent.change(box, { target: { value: 'ab' } });
      await act(async () => { vi.advanceTimersByTime(300); });
      const signal = vi.mocked(fileSystemApi.searchFiles).mock.calls[0][3] as AbortSignal;
      expect(signal.aborted).toBe(false);
      fireEvent.change(box, { target: { value: 'abc' } });

      expect(signal.aborted).toBe(true);
    });
  });
  // RU-12.1.1 v2 #24: the list view's expanded folders outlive the tree being swapped
  // out — by the grid view, by search results, and by opening a search result.
  describe('expanded folders after the tree is swapped out (RU-12.1.1 v2 #24)', () => {
    const srcEntries: DirectoryEntry[] = [
      { name: 'lib', type: 'directory', size: 0, modifiedAt: '2026-02-20T10:00:00Z' },
      { name: 'App.tsx', type: 'file', size: 2048, modifiedAt: '2026-02-20T10:00:00Z' },
    ];
    const row = (name: string) => within(screen.getByRole('tree')).getByText(name).closest('[role="treeitem"]')!;

    beforeEach(() => {
      vi.mocked(fileSystemApi.listDirectory).mockImplementation(async (_slug, p) =>
        p === 'src' ? { path: 'src', entries: srcEntries }
          : p === 'src/lib' ? { path: 'src/lib', entries: [] }
          : { path: '.', entries: mockRootEntries });
      vi.mocked(fileSystemApi.searchFiles).mockResolvedValue({
        query: 'guide',
        results: [{ path: 'docs/guide.md', name: 'guide.md', type: 'file' }],
      });
    });

    async function expandSrc() {
      renderWithRouter();
      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());
      fireEvent.click(row('src'));
      await waitFor(() => expect(screen.getByText('App.tsx')).toBeInTheDocument());
      expect(row('src')).toHaveAttribute('aria-expanded', 'true');
    }

    async function search() {
      fireEvent.change(screen.getByPlaceholderText('검색...'), { target: { value: 'guide' } });
      await act(async () => { vi.advanceTimersByTime(300); });
      await waitFor(() => expect(screen.getByText('guide.md')).toBeInTheDocument());
      expect(screen.queryByRole('tree')).toBeNull();
    }

    it('keeps them across a trip to the grid view and back', async () => {
      await expandSrc();
      fireEvent.click(screen.getByLabelText('그리드 뷰'));
      await waitFor(() => expect(screen.queryByRole('tree')).toBeNull());
      fireEvent.click(screen.getByLabelText('리스트 뷰'));

      await waitFor(() => expect(screen.getByRole('tree')).toBeInTheDocument());
      await waitFor(() => expect(row('src')).toHaveAttribute('aria-expanded', 'true'));
      expect(screen.getByText('App.tsx')).toBeInTheDocument();
      // A folder left collapsed stays collapsed.
      expect(row('lib')).toHaveAttribute('aria-expanded', 'false');
    });

    it('keeps them after a search is typed and cleared', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await expandSrc();
      await search();
      fireEvent.click(screen.getByLabelText('검색어 지우기'));

      await waitFor(() => expect(screen.getByRole('tree')).toBeInTheDocument());
      await waitFor(() => expect(row('src')).toHaveAttribute('aria-expanded', 'true'));
    });

    it('keeps them after a search result is opened', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await expandSrc();
      await search();
      fireEvent.click(screen.getByText('guide.md'));

      expect(mockRequestFileNavigation).toHaveBeenCalledWith('test-project', 'docs/guide.md', undefined);
      await waitFor(() => expect(screen.getByRole('tree')).toBeInTheDocument());
      await waitFor(() => expect(row('src')).toHaveAttribute('aria-expanded', 'true'));
    });
  });
  // RU-12.1.1 v2 #27 — on a phone the breadcrumb shared one line with the fixed-width
  // search box and icons and was squeezed to ~58px; every segment shrank alike, so the
  // current folder name vanished and chevrons piled on top of each other. jsdom does not
  // lay out boxes, so these tests pin the class structure that gives the path its own line
  // and lets it scroll instead of squeeze; the real widths are checked by the Z-04-12
  // layout scenario.
  describe('breadcrumb layout on narrow screens (RU-12.1.1 v2 #27)', () => {
    const srcEntries: DirectoryEntry[] = [
      { name: 'App.tsx', type: 'file', size: 2048, modifiedAt: '2026-02-20T10:00:00Z' },
    ];

    async function openSrc() {
      vi.mocked(fileSystemApi.listDirectory)
        .mockResolvedValueOnce({ path: '.', entries: mockRootEntries })
        .mockResolvedValueOnce({ path: 'src', entries: srcEntries });
      renderWithRouter();
      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());
      fireEvent.click(screen.getByText('src'));
      await waitFor(() => expect(screen.getByText('App.tsx')).toBeInTheDocument());
      return screen.getByRole('navigation', { name: '경로' });
    }

    it('puts the breadcrumb on its own line below sm instead of sharing it with the actions', async () => {
      const nav = await openSrc();
      const row = nav.parentElement!;
      expect(row).toHaveClass('flex-col', 'sm:flex-row');
      // The search box sits in the other child of the same row.
      expect(row.contains(screen.getByPlaceholderText('검색...'))).toBe(true);
    });

    it('scrolls the segments instead of squeezing them, keeping the current folder readable', async () => {
      const nav = await openSrc();
      const list = nav.querySelector('ol')!;
      expect(list).toHaveClass('overflow-x-auto');

      const items = Array.from(list.querySelectorAll('li'));
      expect(items).toHaveLength(2);
      for (const item of items) expect(item).toHaveClass('flex-shrink-0');
      expect(items[1]).toHaveClass('max-w-full');

      // Ellipsis needs truncate on the element that holds the text itself.
      const current = nav.querySelector<HTMLElement>('[aria-current="page"]')!;
      expect(within(current).getByText('src')).toHaveClass('truncate');
      const rootButton = within(items[0]).getByRole('button');
      expect(rootButton).toHaveClass('max-w-[10rem]');
      expect(within(rootButton).getByText('Root')).toHaveClass('truncate');
    });

    it('scrolls the path to the current folder when it changes', async () => {
      const scrollWidth = vi
        .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
        .mockReturnValue(480);
      try {
        const nav = await openSrc();
        expect(nav.querySelector('ol')!.scrollLeft).toBe(480);
      } finally {
        scrollWidth.mockRestore();
      }
    });
  });
});
