/**
 * FileGridView Tests
 * Grid view for file explorer — Finder-style directory navigation.
 */

import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useState, type ComponentProps } from 'react';
import { FileGridView } from '../FileGridView.js';
import type { DirectoryEntry } from '@hammoc/shared';

// Mock fileSystemApi
vi.mock('../../../services/api/fileSystem.js', () => ({
  fileSystemApi: {
    listDirectory: vi.fn(),
    createEntry: vi.fn(),
    deleteEntry: vi.fn(),
    renameEntry: vi.fn(),
  },
}));

// Mock fileStore
let mockOpenFile: { path: string } | null = null;
vi.mock('../../../stores/fileStore.js', () => ({
  useFileStore: Object.assign(
    (selector: (state: { openFile: { path: string } | null }) => unknown) =>
      selector({ openFile: mockOpenFile }),
    {
      getState: () => ({
        requestFileNavigation: vi.fn(),
      }),
    },
  ),
}));

import { fileSystemApi } from '../../../services/api/fileSystem.js';

const mockEntries: DirectoryEntry[] = [
  { name: 'src', type: 'directory', size: 0, modifiedAt: '2026-02-20T10:00:00Z' },
  { name: 'node_modules', type: 'directory', size: 0, modifiedAt: '2026-02-20T09:00:00Z' },
  { name: '.git', type: 'directory', size: 0, modifiedAt: '2026-02-20T08:00:00Z' },
  { name: 'package.json', type: 'file', size: 1024, modifiedAt: '2026-02-20T10:00:00Z' },
  { name: 'README.md', type: 'file', size: 512, modifiedAt: '2026-02-19T15:00:00Z' },
  { name: '.env', type: 'file', size: 128, modifiedAt: '2026-02-18T12:00:00Z' },
];

const defaultProps = {
  projectSlug: 'test-project',
  currentPath: '.',
  showHidden: false,
  onFileSelect: vi.fn(),
  onNavigate: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  mockOpenFile = null;
  vi.mocked(fileSystemApi.listDirectory).mockResolvedValue({ path: '.', entries: mockEntries });
});

describe('FileGridView', () => {
  // TC-FGV-1: Directory loads and items are displayed as grid
  it('displays entries in a grid after loading', async () => {
    render(<FileGridView {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    expect(screen.getByText('package.json')).toBeInTheDocument();
    expect(screen.getByText('README.md')).toBeInTheDocument();
    expect(fileSystemApi.listDirectory).toHaveBeenCalledWith('test-project', '.');
  });

  // TC-FGV-2: Folder click calls onNavigate
  it('calls onNavigate when folder is clicked', async () => {
    const onNavigate = vi.fn();
    render(<FileGridView {...defaultProps} onNavigate={onNavigate} />);

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('src'));
    expect(onNavigate).toHaveBeenCalledWith('src');
  });

  // TC-FGV-3: File click calls onFileSelect
  it('calls onFileSelect when file is clicked', async () => {
    const onFileSelect = vi.fn();
    render(<FileGridView {...defaultProps} onFileSelect={onFileSelect} />);

    await waitFor(() => {
      expect(screen.getByText('package.json')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('package.json'));
    expect(onFileSelect).toHaveBeenCalledWith('package.json');
  });

  // TC-FGV-4: Hidden files are filtered when showHidden=false
  it('filters hidden files when showHidden is false', async () => {
    render(<FileGridView {...defaultProps} showHidden={false} />);

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    expect(screen.queryByText('.git')).not.toBeInTheDocument();
    expect(screen.queryByText('node_modules')).not.toBeInTheDocument();
    expect(screen.queryByText('.env')).not.toBeInTheDocument();
  });

  // TC-FGV-4b: Hidden files shown when showHidden=true
  it('shows hidden files when showHidden is true', async () => {
    render(<FileGridView {...defaultProps} showHidden={true} />);

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    expect(screen.getByText('.git')).toBeInTheDocument();
    expect(screen.getByText('node_modules')).toBeInTheDocument();
  });

  // TC-FGV-5: Loading spinner is displayed after delay
  it('shows loading spinner after 300ms delay', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(fileSystemApi.listDirectory).mockReturnValue(new Promise(() => {}));
    render(<FileGridView {...defaultProps} />);

    // Spinner should NOT be visible immediately
    expect(screen.queryByText('로딩 중...')).not.toBeInTheDocument();

    // After 300ms, spinner should appear
    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    expect(screen.getByText('로딩 중...')).toBeInTheDocument();
    vi.useRealTimers();
  });

  // TC-FGV-6: Context menu on right-click
  it('shows context menu on right-click when enableContextMenu is true', async () => {
    render(<FileGridView {...defaultProps} enableContextMenu={true} />);

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    fireEvent.contextMenu(screen.getByText('src'));

    await waitFor(() => {
      expect(screen.getByText('새 파일')).toBeInTheDocument();
    });
  });

  // TC-FGV-7: Reloads when currentPath changes
  it('reloads directory when currentPath changes', async () => {
    const { rerender } = render(<FileGridView {...defaultProps} currentPath="." />);

    await waitFor(() => {
      expect(screen.getByText('src')).toBeInTheDocument();
    });

    vi.mocked(fileSystemApi.listDirectory).mockResolvedValue({
      path: 'src',
      entries: [
        { name: 'App.tsx', type: 'file', size: 2048, modifiedAt: '2026-02-20T10:00:00Z' },
      ],
    });

    rerender(<FileGridView {...defaultProps} currentPath="src" />);

    await waitFor(() => {
      expect(screen.getByText('App.tsx')).toBeInTheDocument();
    });

    expect(fileSystemApi.listDirectory).toHaveBeenCalledWith('test-project', 'src');
  });

  // TC-FGV-8: Error state with retry
  it('shows error message and retry button on load failure', async () => {
    vi.mocked(fileSystemApi.listDirectory).mockRejectedValue(new Error('Network error'));

    render(<FileGridView {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('Network error')).toBeInTheDocument();
    });

    expect(screen.getByText('다시 시도')).toBeInTheDocument();
  });

  // TC-FGV-9: Empty folder message
  it('shows empty folder message when directory is empty', async () => {
    vi.mocked(fileSystemApi.listDirectory).mockResolvedValue({ path: '.', entries: [] });

    render(<FileGridView {...defaultProps} />);

    await waitFor(() => {
      expect(screen.getByText('빈 폴더')).toBeInTheDocument();
    });
  });

  // TC-FGV-10: Full path for nested directories
  it('builds correct full path for nested currentPath', async () => {
    const onNavigate = vi.fn();
    vi.mocked(fileSystemApi.listDirectory).mockResolvedValue({
      path: 'src',
      entries: [
        { name: 'components', type: 'directory', size: 0, modifiedAt: '2026-02-20T10:00:00Z' },
      ],
    });

    render(<FileGridView {...defaultProps} currentPath="src" onNavigate={onNavigate} />);

    await waitFor(() => {
      expect(screen.getByText('components')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('components'));
    expect(onNavigate).toHaveBeenCalledWith('src/components');
  });

  // RU-12.1.1 v2 #1: the background menu's target is the folder being viewed —
  // at the top level that is the whole project.
  // RU-12.1.1 v2 #25: copy and cut on the background would target the viewed folder
  // itself ('.' at the root), so the menu offers only create and paste there.
  it.each(['.', 'docs'])('offers no copy, cut, rename or delete on empty grid space (%s)', async (currentPath) => {
    const crud = { onDeleteEntry: vi.fn(), onRenameEntry: vi.fn(), onCopy: vi.fn(), onCut: vi.fn(), onPaste: vi.fn().mockResolvedValue({}) };
    render(<FileGridView {...defaultProps} currentPath={currentPath} enableContextMenu={true} {...crud} />);
    await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());

    fireEvent.contextMenu(screen.getByText('src').closest('.grid')!);

    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['새 파일', '새 폴더', '붙여넣기']);
  });

  it('still offers copy, cut, rename and delete on an entry', async () => {
    const crud = { onDeleteEntry: vi.fn(), onRenameEntry: vi.fn(), onCopy: vi.fn(), onCut: vi.fn(), onPaste: vi.fn().mockResolvedValue({}) };
    render(<FileGridView {...defaultProps} enableContextMenu={true} {...crud} />);
    await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());

    fireEvent.contextMenu(screen.getByText('package.json'));

    expect(screen.getByRole('menuitem', { name: '이름 변경' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '삭제' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: '복사' }));
    expect(crud.onCopy).toHaveBeenCalledWith('package.json');
    fireEvent.contextMenu(screen.getByText('package.json'));
    expect(screen.getByRole('menuitem', { name: '잘라내기' })).toBeInTheDocument();
  });

  // RU-12.1.1 v2 #4: a slow listing of a folder already left.
  it('ignores a listing answered after the user moved to another folder', async () => {
    let answerBig!: (v: { path: string; entries: DirectoryEntry[] }) => void;
    vi.mocked(fileSystemApi.listDirectory).mockImplementation((_slug, p) =>
      p === 'big'
        ? new Promise((r) => { answerBig = r; })
        : Promise.resolve({ path: '.', entries: mockEntries }));

    const { rerender } = render(<FileGridView {...defaultProps} currentPath="big" />);
    rerender(<FileGridView {...defaultProps} currentPath="." />);
    await waitFor(() => expect(screen.getByText('package.json')).toBeInTheDocument());

    await act(async () => {
      answerBig({ path: 'big', entries: [{ name: 'only-in-big.txt', type: 'file', size: 1, modifiedAt: '2026-02-20T10:00:00Z' }] });
    });

    expect(screen.queryByText('only-in-big.txt')).toBeNull();
    expect(screen.getByText('package.json')).toBeInTheDocument();
  });

  // RU-12.1.1 v2 #22: Enter, then a click elsewhere before the rename returns.
  it('renames once when the input loses focus after Enter', async () => {
    const onRenameEntry = vi.fn(() => new Promise<void>(() => {}));
    render(<FileGridView {...defaultProps} enableContextMenu={true} onRenameEntry={onRenameEntry} />);
    await waitFor(() => expect(screen.getByText('package.json')).toBeInTheDocument());

    fireEvent.contextMenu(screen.getByText('package.json'));
    fireEvent.click(screen.getByRole('menuitem', { name: '이름 변경' }));
    const input = screen.getByDisplayValue('package.json');
    fireEvent.change(input, { target: { value: 'pkg.json' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);

    expect(onRenameEntry).toHaveBeenCalledTimes(1);
    expect(onRenameEntry).toHaveBeenCalledWith('package.json', 'pkg.json');
  });

  // RU-12.1.1 v2 #32: a folder's "new file" creates inside that folder, so the grid
  // opens it and shows the input there — not on the folder being viewed.
  describe('creating from a folder entry (#32)', () => {
    const srcEntries: DirectoryEntry[] = [
      { name: 'App.tsx', type: 'file', size: 1, modifiedAt: '2026-02-20T10:00:00Z' },
    ];

    beforeEach(() => {
      vi.mocked(fileSystemApi.listDirectory).mockImplementation((_slug, p) =>
        Promise.resolve({ path: p, entries: p === 'src' ? srcEntries : mockEntries }));
    });

    it.each([
      ['right-click', () => fireEvent.contextMenu(screen.getByText('src'))],
      ['⋮', () => fireEvent.click(screen.getByText('src').parentElement!.querySelector('button')!)],
    ])('opens the folder and creates there (%s)', async (_way, openMenu) => {
      const onNavigate = vi.fn();
      const onCreateEntry = vi.fn().mockResolvedValue(undefined);
      const props = { ...defaultProps, enableContextMenu: true, onNavigate, onCreateEntry };
      const { rerender } = render(<FileGridView {...props} currentPath="." />);
      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());

      openMenu();
      fireEvent.click(screen.getByRole('menuitem', { name: '새 파일' }));

      expect(onNavigate).toHaveBeenCalledWith('src');
      // Not on the root list it is leaving
      expect(screen.queryByLabelText('새 항목 이름')).toBeNull();

      rerender(<FileGridView {...props} currentPath="src" />);
      const input = await screen.findByLabelText('새 항목 이름');
      expect(screen.getByText('App.tsx')).toBeInTheDocument();
      fireEvent.change(input, { target: { value: 'new.ts' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      await waitFor(() => expect(onCreateEntry).toHaveBeenCalledWith('src', 'file', 'new.ts'));
      await waitFor(() => expect(screen.queryByLabelText('새 항목 이름')).toBeNull());
      expect(vi.mocked(fileSystemApi.listDirectory).mock.calls.at(-1)).toEqual(['test-project', 'src']);
    });

    it.each([
      ['empty grid space', () => fireEvent.contextMenu(screen.getByText('src').closest('.grid')!)],
      ['a file entry', () => fireEvent.contextMenu(screen.getByText('package.json'))],
    ])('stays in the viewed folder from %s', async (_way, openMenu) => {
      const onNavigate = vi.fn();
      const onCreateEntry = vi.fn().mockResolvedValue(undefined);
      render(<FileGridView {...defaultProps} enableContextMenu={true} onNavigate={onNavigate} onCreateEntry={onCreateEntry} />);
      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());

      openMenu();
      fireEvent.click(screen.getByRole('menuitem', { name: '새 폴더' }));

      expect(onNavigate).not.toHaveBeenCalled();
      const input = screen.getByLabelText('새 항목 이름');
      fireEvent.change(input, { target: { value: 'lib' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(onCreateEntry).toHaveBeenCalledWith('.', 'directory', 'lib'));
    });

    it('drops the input when the user leaves its folder another way', async () => {
      const onCreateEntry = vi.fn();
      const props = { ...defaultProps, enableContextMenu: true, onCreateEntry };
      const { rerender } = render(<FileGridView {...props} currentPath="." />);
      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());

      fireEvent.contextMenu(screen.getByText('src'));
      fireEvent.click(screen.getByRole('menuitem', { name: '새 파일' }));
      rerender(<FileGridView {...props} currentPath="src" />);
      await screen.findByLabelText('새 항목 이름');

      // Breadcrumb back to the root, then into src again
      rerender(<FileGridView {...props} currentPath="." />);
      await waitFor(() => expect(screen.getByText('package.json')).toBeInTheDocument());
      expect(screen.queryByLabelText('새 항목 이름')).toBeNull();
      rerender(<FileGridView {...props} currentPath="src" />);
      await waitFor(() => expect(screen.getByText('App.tsx')).toBeInTheDocument());
      expect(screen.queryByLabelText('새 항목 이름')).toBeNull();
      expect(onCreateEntry).not.toHaveBeenCalled();
    });

    it('drops the input when the folder it opened fails to list', async () => {
      const props = { ...defaultProps, enableContextMenu: true, onCreateEntry: vi.fn() };
      const { rerender } = render(<FileGridView {...props} currentPath="." />);
      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());
      fireEvent.contextMenu(screen.getByText('src'));
      fireEvent.click(screen.getByRole('menuitem', { name: '새 파일' }));

      vi.mocked(fileSystemApi.listDirectory).mockRejectedValueOnce(new Error('EACCES'));
      rerender(<FileGridView {...props} currentPath="src" />);
      await waitFor(() => expect(screen.getByText('EACCES')).toBeInTheDocument());

      fireEvent.click(screen.getByText('다시 시도'));
      await waitFor(() => expect(screen.getByText('App.tsx')).toBeInTheDocument());
      expect(screen.queryByLabelText('새 항목 이름')).toBeNull();
    });
  });

  // RU-12.1.1 v2 verify22 new-B: a name input settles on blur — the press that
  // moves the user elsewhere — so its request ends after the move. Its reload must
  // list the folder on screen, and its cleanup must leave an input started since.
  describe('a create or rename that settles after the user moved', () => {
    const srcEntries: DirectoryEntry[] = [
      { name: 'App.tsx', type: 'file', size: 1, modifiedAt: '2026-02-20T10:00:00Z' },
    ];

    // The explorer tab's path state, so the grid's navigation really moves it.
    function Explorer(props: Partial<ComponentProps<typeof FileGridView>>) {
      const [path, setPath] = useState('.');
      return <FileGridView {...defaultProps} enableContextMenu={true} {...props} currentPath={path} onNavigate={setPath} />;
    }

    let finish!: () => void;
    const slowRequest = () => vi.fn(() => new Promise<void>((r) => { finish = r; }));

    beforeEach(() => {
      vi.mocked(fileSystemApi.listDirectory).mockImplementation((_slug, p) =>
        Promise.resolve({ path: p, entries: p === 'src' ? srcEntries : mockEntries }));
    });

    async function typeNewFileAtRootAndBlur() {
      fireEvent.contextMenu(screen.getByText('src').closest('.grid')!);
      fireEvent.click(screen.getByRole('menuitem', { name: '새 파일' }));
      const input = screen.getByLabelText('새 항목 이름');
      fireEvent.change(input, { target: { value: 'a.txt' } });
      fireEvent.blur(input);
    }

    async function expectSrcListAfter(settle: () => void) {
      await waitFor(() => expect(screen.getByText('App.tsx')).toBeInTheDocument());
      await act(async () => { settle(); });
      await waitFor(() => expect(vi.mocked(fileSystemApi.listDirectory).mock.calls.at(-1)).toEqual(['test-project', 'src']));
      await waitFor(() => expect(screen.getByText('App.tsx')).toBeInTheDocument());
      expect(screen.queryByText('package.json')).toBeNull();
    }

    it('keeps the folder opened by a folder\'s "new file", and its input', async () => {
      const onCreateEntry = slowRequest();
      render(<Explorer onCreateEntry={onCreateEntry} />);
      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());

      await typeNewFileAtRootAndBlur();
      expect(onCreateEntry).toHaveBeenCalledWith('.', 'file', 'a.txt');
      fireEvent.contextMenu(screen.getByText('src'));
      fireEvent.click(screen.getByRole('menuitem', { name: '새 파일' }));

      await expectSrcListAfter(finish);
      expect(screen.getByLabelText('새 항목 이름')).toBeInTheDocument();
    });

    it('keeps the folder the user clicked into while a create was in flight', async () => {
      const onCreateEntry = slowRequest();
      render(<Explorer onCreateEntry={onCreateEntry} />);
      await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());

      await typeNewFileAtRootAndBlur();
      fireEvent.click(screen.getByText('src'));

      await expectSrcListAfter(finish);
    });

    it('keeps the folder the user clicked into while a rename was in flight', async () => {
      const onRenameEntry = slowRequest();
      render(<Explorer onRenameEntry={onRenameEntry} />);
      await waitFor(() => expect(screen.getByText('package.json')).toBeInTheDocument());

      fireEvent.contextMenu(screen.getByText('package.json'));
      fireEvent.click(screen.getByRole('menuitem', { name: '이름 변경' }));
      const input = screen.getByDisplayValue('package.json');
      fireEvent.change(input, { target: { value: 'pkg.json' } });
      fireEvent.blur(input);
      expect(onRenameEntry).toHaveBeenCalledWith('package.json', 'pkg.json');
      fireEvent.click(screen.getByText('src'));

      await expectSrcListAfter(finish);
    });

    // RU-12.1.1 v2 verify23 new-A: the input started while another settles is its
    // own fresh box, and the settled one's reload does not tear it down.
    describe('an input started while another settles', () => {
      it('is a fresh box in the same folder', async () => {
        const onCreateEntry = slowRequest();
        render(<Explorer onCreateEntry={onCreateEntry} />);
        await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());

        await typeNewFileAtRootAndBlur();
        fireEvent.contextMenu(screen.getByText('src').closest('.grid')!);
        fireEvent.click(screen.getByRole('menuitem', { name: '새 파일' }));

        const input = screen.getByLabelText('새 항목 이름') as HTMLInputElement;
        expect(input.value).toBe('');
        fireEvent.change(input, { target: { value: 'b.txt' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onCreateEntry).toHaveBeenCalledTimes(2);
        expect(onCreateEntry).toHaveBeenLastCalledWith('.', 'file', 'b.txt');
      });

      it.each(['Enter', 'Escape'])('still answers %s after the earlier create failed', async (key) => {
        let fail!: (e: Error) => void;
        const onCreateEntry = vi.fn()
          .mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }))
          .mockResolvedValue(undefined);
        render(<Explorer onCreateEntry={onCreateEntry} />);
        await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());

        await typeNewFileAtRootAndBlur();
        fireEvent.contextMenu(screen.getByText('src').closest('.grid')!);
        fireEvent.click(screen.getByRole('menuitem', { name: '새 파일' }));
        await act(async () => { fail(new Error('exists')); });

        const input = screen.getByLabelText('새 항목 이름') as HTMLInputElement;
        expect(input.value).toBe('');
        fireEvent.change(input, { target: { value: 'b.txt' } });
        fireEvent.keyDown(input, { key });
        if (key === 'Enter') {
          expect(onCreateEntry).toHaveBeenLastCalledWith('.', 'file', 'b.txt');
        } else {
          expect(screen.queryByLabelText('새 항목 이름')).toBeNull();
          expect(onCreateEntry).toHaveBeenCalledTimes(1);
        }
      });

      it('keeps the name typed in the folder it moved to through the late reload', async () => {
        const onCreateEntry = slowRequest();
        render(<Explorer onCreateEntry={onCreateEntry} />);
        await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument());

        await typeNewFileAtRootAndBlur();
        fireEvent.contextMenu(screen.getByText('src'));
        fireEvent.click(screen.getByRole('menuitem', { name: '새 파일' }));
        await waitFor(() => expect(screen.getByText('App.tsx')).toBeInTheDocument());
        fireEvent.change(screen.getByLabelText('새 항목 이름'), { target: { value: 'b.txt' } });

        let answerReload!: () => void;
        vi.mocked(fileSystemApi.listDirectory).mockImplementationOnce((_slug, p) =>
          new Promise((r) => { answerReload = () => r({ path: p, entries: srcEntries }); }));
        await act(async () => { finish(); });

        expect(vi.mocked(fileSystemApi.listDirectory).mock.calls.at(-1)).toEqual(['test-project', 'src']);
        expect((screen.getByLabelText('새 항목 이름') as HTMLInputElement).value).toBe('b.txt');
        await act(async () => { answerReload(); });
        expect((screen.getByLabelText('새 항목 이름') as HTMLInputElement).value).toBe('b.txt');
        expect(screen.getByText('App.tsx')).toBeInTheDocument();
      });
    });
  });
});
