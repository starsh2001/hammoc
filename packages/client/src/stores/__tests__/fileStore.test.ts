/**
 * File Store Tests
 * [Source: Story 11.3 - Task 5.1]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useFileStore } from '../fileStore';
import { useMediaViewerStore } from '../mediaViewerStore';
import { usePdfViewerStore } from '../pdfViewerStore';
import { useImageViewerStore } from '../imageViewerStore';

vi.mock('../../services/api/fileSystem', () => ({
  fileSystemApi: {
    readFile: vi.fn(),
    writeFile: vi.fn(),
  },
}));

import { fileSystemApi } from '../../services/api/fileSystem';

const mockedReadFile = vi.mocked(fileSystemApi.readFile);
const mockedWriteFile = vi.mocked(fileSystemApi.writeFile);

const initialState = {
  openFile: null,
  content: '',
  originalContent: '',
  isDirty: false,
  isLoading: false,
  isSaving: false,
  isLarge: false,
  isMarkdownPreview: false,
  error: null,
  pendingNavigation: null,
  targetLine: null,
  recentFiles: {},
};

describe('useFileStore', () => {
  beforeEach(() => {
    useFileStore.setState(initialState);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('openFileInEditor', () => {
    it('TC-FS1: should load file content successfully', async () => {
      mockedReadFile.mockResolvedValue({
        content: 'hello world',
        isBinary: false,
        isLarge: false,
        size: 11,
        mimeType: 'text/plain',
      });

      await useFileStore.getState().openFileInEditor('my-project', 'src/index.ts');

      const state = useFileStore.getState();
      expect(state.content).toBe('hello world');
      expect(state.originalContent).toBe('hello world');
      expect(state.isLoading).toBe(false);
      expect(state.isDirty).toBe(false);
      expect(state.openFile).toEqual({ projectSlug: 'my-project', path: 'src/index.ts' });
    });

    it('TC-FS2: should set error for binary files', async () => {
      mockedReadFile.mockResolvedValue({
        content: null,
        isBinary: true,
        isLarge: false,
        size: 1024,
        mimeType: 'application/octet-stream',
      });

      await useFileStore.getState().openFileInEditor('my-project', 'archive.zip');

      const state = useFileStore.getState();
      expect(state.error).toBe('바이너리 파일은 편집할 수 없습니다.');
      expect(state.isLoading).toBe(false);
    });

    it('TC-FS3: should set error on API failure', async () => {
      mockedReadFile.mockRejectedValue(new Error('Network error'));

      await useFileStore.getState().openFileInEditor('my-project', 'src/index.ts');

      const state = useFileStore.getState();
      expect(state.error).toBe('Network error');
      expect(state.isLoading).toBe(false);
    });

    it('TC-FS10: a large file stops at the prompt, then opens in full, and a reload stays in full', async () => {
      mockedReadFile.mockResolvedValueOnce({
        content: null,
        isBinary: false,
        isLarge: true,
        size: 6 * 1024 * 1024,
        mimeType: 'text/plain',
        mtime: 'm0',
      });

      await useFileStore.getState().openFileInEditor('my-project', 'large-file.txt', 7);

      let state = useFileStore.getState();
      expect(mockedReadFile).toHaveBeenLastCalledWith('my-project', 'large-file.txt', { full: undefined });
      expect(state).toMatchObject({ isLarge: true, content: '', isLoading: false, error: null, fileSize: 6 * 1024 * 1024 });

      const whole = 'whole text\n'.repeat(3);
      mockedReadFile.mockResolvedValue({
        content: whole, isBinary: false, isLarge: false, size: whole.length, mimeType: 'text/plain', mtime: 'm1', version: 'v1',
      });
      await useFileStore.getState().openLargeFileInFull();

      state = useFileStore.getState();
      expect(mockedReadFile).toHaveBeenLastCalledWith('my-project', 'large-file.txt', { full: true });
      expect(state).toMatchObject({ isLarge: false, content: whole, originalContent: whole, version: 'v1', targetLine: 7 });

      await useFileStore.getState().reloadFromDisk();
      expect(mockedReadFile).toHaveBeenLastCalledWith('my-project', 'large-file.txt', { full: true });
    });
  });

  describe('setContent', () => {
    it('TC-FS4: should mark as dirty when content changes', () => {
      useFileStore.setState({ originalContent: 'original', content: 'original' });

      useFileStore.getState().setContent('modified');

      const state = useFileStore.getState();
      expect(state.content).toBe('modified');
      expect(state.isDirty).toBe(true);
    });

    it('TC-FS5: should not be dirty when content matches original', () => {
      useFileStore.setState({ originalContent: 'original', content: 'modified', isDirty: true });

      useFileStore.getState().setContent('original');

      const state = useFileStore.getState();
      expect(state.content).toBe('original');
      expect(state.isDirty).toBe(false);
    });
  });

  describe('saveFile', () => {
    it('TC-FS6: should save file successfully', async () => {
      useFileStore.setState({
        openFile: { projectSlug: 'my-project', path: 'src/index.ts' },
        content: 'updated content',
        originalContent: 'original content',
        isDirty: true,
      });

      mockedWriteFile.mockResolvedValue({ success: true, size: 15 });

      const result = await useFileStore.getState().saveFile();

      expect(result).toBe(true);
      const state = useFileStore.getState();
      expect(state.originalContent).toBe('updated content');
      expect(state.isDirty).toBe(false);
      expect(state.isSaving).toBe(false);
    });

    it('TC-FS7: should return false on API failure', async () => {
      useFileStore.setState({
        openFile: { projectSlug: 'my-project', path: 'src/index.ts' },
        content: 'updated content',
      });

      mockedWriteFile.mockRejectedValue(new Error('Write failed'));

      const result = await useFileStore.getState().saveFile();

      expect(result).toBe(false);
      expect(useFileStore.getState().isSaving).toBe(false);
    });

    it('TC-FS8: should return false when no file is open', async () => {
      useFileStore.setState({ openFile: null });

      const result = await useFileStore.getState().saveFile();

      expect(result).toBe(false);
      expect(mockedWriteFile).not.toHaveBeenCalled();
    });
  });

  describe('closeEditor', () => {
    it('TC-FS9: should reset all state including isLarge', () => {
      useFileStore.setState({
        openFile: { projectSlug: 'my-project', path: 'src/index.ts' },
        content: 'some content',
        originalContent: 'original',
        isDirty: true,
        isLoading: false,
        isSaving: false,
        isLarge: true,
        error: 'some error',
      });

      useFileStore.getState().closeEditor();

      const state = useFileStore.getState();
      expect(state.openFile).toBeNull();
      expect(state.content).toBe('');
      expect(state.originalContent).toBe('');
      expect(state.isDirty).toBe(false);
      expect(state.isLoading).toBe(false);
      expect(state.isSaving).toBe(false);
      expect(state.isLarge).toBe(false);
      expect(state.error).toBeNull();
    });

    it('TC-FS-REC-5: should preserve recentFiles across closeEditor', () => {
      useFileStore.setState({
        openFile: { projectSlug: 'my-project', path: 'src/index.ts' },
        content: 'some content',
        recentFiles: { 'session-1': ['a.ts', 'b.ts'] },
      });

      useFileStore.getState().closeEditor();

      expect(useFileStore.getState().recentFiles).toEqual({ 'session-1': ['a.ts', 'b.ts'] });
    });
  });

  // Story BS-48: screens that open "a file" straight through the editor (overview and
  // WeaveDoc cards, harness panels, the board) — a viewer's file goes to its viewer.
  describe('a viewer file asked of the editor', () => {
    it.each([
      ['clip.mp4', () => useMediaViewerStore.getState().openMedia],
      ['song.mp3', () => useMediaViewerStore.getState().openMedia],
      ['doc.pdf', () => usePdfViewerStore.getState().openPdf],
    ])('opens %s in its viewer, not the editor — dirty edits untouched', async (path, opened) => {
      useMediaViewerStore.setState({ openMedia: null });
      usePdfViewerStore.setState({ openPdf: null });
      useFileStore.setState({ openFile: { projectSlug: 'p', path: 'a.ts' }, isDirty: true, content: 'edited' });
      useFileStore.getState().requestFileNavigation('p', path);
      await useFileStore.getState().openFileInEditor('p', path);
      expect(opened()).toEqual({ projectSlug: 'p', path });
      expect(mockedReadFile).not.toHaveBeenCalled();
      expect(useFileStore.getState()).toMatchObject({ openFile: { path: 'a.ts' }, pendingNavigation: null, content: 'edited' });
    });

    it('opens an image in the image viewer', async () => {
      await useFileStore.getState().openFileInEditor('p', 'shot.png');
      expect(useImageViewerStore.getState().openImage).toMatchObject({ projectSlug: 'p', path: 'shot.png' });
      expect(mockedReadFile).not.toHaveBeenCalled();
    });
  });

  describe('requestFileNavigation', () => {
    it('TC-FS-PN1: should call openFileInEditor directly when isDirty is false', async () => {
      mockedReadFile.mockResolvedValue({
        content: 'file content',
        isBinary: false,
        isLarge: false,
        size: 12,
        mimeType: 'text/plain',
      });

      useFileStore.getState().requestFileNavigation('my-project', 'src/app.ts');

      // Wait for async openFileInEditor to complete
      await vi.waitFor(() => {
        expect(useFileStore.getState().isLoading).toBe(false);
      });

      const state = useFileStore.getState();
      expect(state.openFile).toEqual({ projectSlug: 'my-project', path: 'src/app.ts' });
      expect(state.pendingNavigation).toBeNull();
    });

    it('TC-FS-PN2: should set pendingNavigation when isDirty is true', () => {
      useFileStore.setState({
        openFile: { projectSlug: 'my-project', path: 'src/old.ts' },
        content: 'modified',
        originalContent: 'original',
        isDirty: true,
      });

      useFileStore.getState().requestFileNavigation('my-project', 'src/new.ts');

      const state = useFileStore.getState();
      expect(state.pendingNavigation).toEqual({ projectSlug: 'my-project', path: 'src/new.ts' });
      // openFile should not change
      expect(state.openFile).toEqual({ projectSlug: 'my-project', path: 'src/old.ts' });
    });

    it('TC-FS-PN3: confirmPendingNavigation should open target file and clear pending', async () => {
      mockedReadFile.mockResolvedValue({
        content: 'new file content',
        isBinary: false,
        isLarge: false,
        size: 16,
        mimeType: 'text/plain',
      });

      useFileStore.setState({
        openFile: { projectSlug: 'my-project', path: 'src/old.ts' },
        isDirty: true,
        pendingNavigation: { projectSlug: 'my-project', path: 'src/new.ts' },
      });

      useFileStore.getState().confirmPendingNavigation();

      await vi.waitFor(() => {
        expect(useFileStore.getState().isLoading).toBe(false);
      });

      const state = useFileStore.getState();
      expect(state.pendingNavigation).toBeNull();
      expect(state.openFile).toEqual({ projectSlug: 'my-project', path: 'src/new.ts' });
      expect(state.content).toBe('new file content');
    });

    it('TC-FS-PN4: cancelPendingNavigation should clear pendingNavigation only', () => {
      useFileStore.setState({
        openFile: { projectSlug: 'my-project', path: 'src/old.ts' },
        isDirty: true,
        pendingNavigation: { projectSlug: 'my-project', path: 'src/new.ts' },
      });

      useFileStore.getState().cancelPendingNavigation();

      const state = useFileStore.getState();
      expect(state.pendingNavigation).toBeNull();
      // openFile should remain unchanged
      expect(state.openFile).toEqual({ projectSlug: 'my-project', path: 'src/old.ts' });
    });

    it('TC-FS-PN5: confirmPendingNavigation should do nothing when no pending', () => {
      const stateBefore = useFileStore.getState();

      useFileStore.getState().confirmPendingNavigation();

      const stateAfter = useFileStore.getState();
      expect(stateAfter.openFile).toEqual(stateBefore.openFile);
      expect(stateAfter.pendingNavigation).toBeNull();
    });
  });

  describe('resetError', () => {
    it('TC-FS11: should reset error to null', () => {
      useFileStore.setState({ error: 'some error' });

      useFileStore.getState().resetError();

      expect(useFileStore.getState().error).toBeNull();
    });
  });

  describe('toggleMarkdownPreview', () => {
    it('TC-FS12: should toggle isMarkdownPreview false → true → false', () => {
      expect(useFileStore.getState().isMarkdownPreview).toBe(false);

      useFileStore.getState().toggleMarkdownPreview();
      expect(useFileStore.getState().isMarkdownPreview).toBe(true);

      useFileStore.getState().toggleMarkdownPreview();
      expect(useFileStore.getState().isMarkdownPreview).toBe(false);
    });

    it('TC-FS13: closeEditor should reset isMarkdownPreview to false', () => {
      useFileStore.setState({
        openFile: { projectSlug: 'test', path: 'README.md' },
        isMarkdownPreview: true,
      });

      useFileStore.getState().closeEditor();

      expect(useFileStore.getState().isMarkdownPreview).toBe(false);
    });

    it('TC-FS14: openFileInEditor should reset isMarkdownPreview to false', async () => {
      mockedReadFile.mockResolvedValue({
        content: '# New file',
        isBinary: false,
        isLarge: false,
        size: 10,
        mimeType: 'text/plain',
      });

      // Set preview mode on current file
      useFileStore.setState({
        openFile: { projectSlug: 'test', path: 'README.md' },
        isMarkdownPreview: true,
      });

      // Open a different file — should reset preview state
      await useFileStore.getState().openFileInEditor('test', 'OTHER.md');

      expect(useFileStore.getState().isMarkdownPreview).toBe(false);
    });
  });

  describe('recentFiles', () => {
    beforeEach(() => {
      useFileStore.setState({ recentFiles: {} });
    });

    it('TC-FS-REC-1: adds a file to recent files for a session', () => {
      useFileStore.getState().addRecentFile('session-1', 'src/App.tsx');
      expect(useFileStore.getState().recentFiles['session-1']).toEqual(['src/App.tsx']);
    });

    it('TC-FS-REC-2: moves duplicate to top', () => {
      const store = useFileStore.getState();
      store.addRecentFile('session-1', 'a.ts');
      store.addRecentFile('session-1', 'b.ts');
      store.addRecentFile('session-1', 'a.ts');
      expect(useFileStore.getState().recentFiles['session-1']).toEqual(['a.ts', 'b.ts']);
    });

    it('TC-FS-REC-3: limits to 5 recent files', () => {
      const store = useFileStore.getState();
      for (let i = 1; i <= 7; i++) {
        store.addRecentFile('session-1', `file${i}.ts`);
      }
      const recent = useFileStore.getState().recentFiles['session-1'];
      expect(recent).toHaveLength(5);
      expect(recent![0]).toBe('file7.ts');
    });

    it('TC-FS-REC-4: keeps sessions independent', () => {
      const store = useFileStore.getState();
      store.addRecentFile('session-1', 'a.ts');
      store.addRecentFile('session-2', 'b.ts');
      expect(useFileStore.getState().recentFiles['session-1']).toEqual(['a.ts']);
      expect(useFileStore.getState().recentFiles['session-2']).toEqual(['b.ts']);
    });
  });

  // RU-12.1.1 v2 — responses that answer an earlier request
  describe('late responses (RU-12.1.1 v2 #2, #3)', () => {
    function deferred<T>() {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>((r) => { resolve = r; });
      return { promise, resolve };
    }
    const textFile = (content: string, mtime: string) =>
      ({ content, isBinary: false, isLarge: false, size: content.length, mimeType: 'text/plain', mtime });

    it('#2 a slow read of the previous file does not land under the file opened since', async () => {
      const slowA = deferred<ReturnType<typeof textFile>>();
      mockedReadFile
        .mockImplementationOnce(() => slowA.promise as never)
        .mockResolvedValueOnce(textFile('B body', 'mtime-B') as never);

      const openA = useFileStore.getState().openFileInEditor('p', 'a.ts');
      await useFileStore.getState().openFileInEditor('p', 'b.ts');
      slowA.resolve(textFile('A body', 'mtime-A'));
      await openA;

      const s = useFileStore.getState();
      expect(s.openFile?.path).toBe('b.ts');
      expect(s.content).toBe('B body');
      expect(s.mtime).toBe('mtime-B');
    });

    it('#3 keeps what was typed during a save as unsaved', async () => {
      useFileStore.setState({
        openFile: { projectSlug: 'p', path: 'a.ts' }, content: 'v1', originalContent: 'v0', isDirty: true, mtime: 'm0',
      });
      const write = deferred<{ success: true; size: number; mtime: string }>();
      mockedWriteFile.mockImplementationOnce(() => write.promise as never);

      const saving = useFileStore.getState().saveFile();
      useFileStore.getState().setContent('v1 and more');
      write.resolve({ success: true, size: 2, mtime: 'm1' });
      await saving;

      const s = useFileStore.getState();
      expect(s.originalContent).toBe('v1');
      expect(s.content).toBe('v1 and more');
      expect(s.isDirty).toBe(true);
      expect(s.mtime).toBe('m1');
    });

    it('#3 a save answered after another file was opened leaves that file alone', async () => {
      useFileStore.setState({
        openFile: { projectSlug: 'p', path: 'a.ts' }, content: 'A edited', originalContent: 'A', isDirty: true, mtime: 'mA',
      });
      const write = deferred<{ success: true; size: number; mtime: string }>();
      mockedWriteFile.mockImplementationOnce(() => write.promise as never);
      mockedReadFile.mockResolvedValueOnce(textFile('B body', 'mB') as never);

      const saving = useFileStore.getState().saveFile();
      await useFileStore.getState().openFileInEditor('p', 'b.ts');
      write.resolve({ success: true, size: 8, mtime: 'mA2' });
      await saving;

      const s = useFileStore.getState();
      expect(s.openFile?.path).toBe('b.ts');
      expect(s.originalContent).toBe('B body');
      expect(s.mtime).toBe('mB');
      expect(s.isSaving).toBe(false);
    });
  });

  // RU-15.1 v2 #3 (hole 2): on a coarse-mtime volume an external write in the same
  // tick keeps the mtime — the content version is what refuses the save.
  describe('RU-15.1 v2 #3 — content version guard', () => {
    const generation = { externalStatus: 'synced' as const, externalMtime: null, externalVersion: null };

    it('a save sends the mtime and version the read returned, and keeps the ones the write returned', async () => {
      mockedReadFile.mockResolvedValueOnce({
        content: 'v0', isBinary: false, isLarge: false, size: 2, mimeType: 'text/plain', mtime: 'm0', version: '2:aaa',
      });
      await useFileStore.getState().openFileInEditor('p', 'a.md');
      useFileStore.getState().setContent('v1');
      mockedWriteFile.mockResolvedValueOnce({ success: true, size: 2, mtime: 'm1', version: '2:bbb' });

      await useFileStore.getState().saveFile();
      expect(mockedWriteFile).toHaveBeenLastCalledWith('p', 'a.md', 'v1', { mtime: 'm0', version: '2:aaa' });
      expect(useFileStore.getState()).toMatchObject({ mtime: 'm1', version: '2:bbb' });

      useFileStore.getState().setContent('v2');
      mockedWriteFile.mockResolvedValueOnce({ success: true, size: 2, mtime: 'm2', version: '2:ccc' });
      await useFileStore.getState().saveFile();
      expect(mockedWriteFile).toHaveBeenLastCalledWith('p', 'a.md', 'v2', { mtime: 'm1', version: '2:bbb' });
    });

    it('overwrite after a conflict resends the conflict mtime and version, not an unguarded write', async () => {
      const { ApiError } = await import('../../services/api/client');
      useFileStore.setState({
        ...generation,
        openFile: { projectSlug: 'p', path: 'a.md' }, content: 'mine', originalContent: 'v0', isDirty: true, mtime: 'm0', version: '2:aaa',
      });
      mockedWriteFile
        .mockRejectedValueOnce(new ApiError(409, 'STALE_WRITE', 'stale', { currentMtime: 'm0', currentVersion: '6:theirs' }))
        .mockResolvedValueOnce({ success: true, size: 4, mtime: 'm5', version: '4:mine' });

      expect(await useFileStore.getState().saveFile()).toBe(false);
      expect(useFileStore.getState()).toMatchObject({ externalStatus: 'saveConflict', externalMtime: 'm0', externalVersion: '6:theirs' });

      expect(await useFileStore.getState().saveFile({ overwrite: true })).toBe(true);
      expect(mockedWriteFile).toHaveBeenLastCalledWith('p', 'a.md', 'mine', { mtime: 'm0', version: '6:theirs' });
      expect(useFileStore.getState()).toMatchObject({
        externalStatus: 'synced', externalMtime: null, externalVersion: null, mtime: 'm5', version: '4:mine',
      });
    });

    it('a conflict on a deleted file reports no generation, so overwrite re-creates it', async () => {
      const { ApiError } = await import('../../services/api/client');
      useFileStore.setState({
        ...generation,
        openFile: { projectSlug: 'p', path: 'a.md' }, content: 'mine', originalContent: 'v0', isDirty: true, mtime: 'm0', version: '2:aaa',
      });
      mockedWriteFile
        .mockRejectedValueOnce(new ApiError(409, 'STALE_WRITE', 'stale', { currentMtime: '' }))
        .mockResolvedValueOnce({ success: true, size: 4, mtime: 'm5', version: '4:mine' });

      await useFileStore.getState().saveFile();
      await useFileStore.getState().saveFile({ overwrite: true });
      expect(mockedWriteFile).toHaveBeenLastCalledWith('p', 'a.md', 'mine', { mtime: '', version: null });
    });
  });

  // RU-12.1.1 v2 #31: the watcher waits for writes to settle, so its event for the
  // external write usually lands after the 409 — it must not replace the conflict.
  describe('RU-12.1.1 v2 #31 — watcher event after a save conflict', () => {
    async function conflicted() {
      const { ApiError } = await import('../../services/api/client');
      useFileStore.setState({
        externalStatus: 'synced', externalMtime: null, externalVersion: null,
        openFile: { projectSlug: 'p', path: 'a.md' }, content: 'mine', originalContent: 'v0', isDirty: true,
        mtime: 'm-open', version: '2:open',
      });
      mockedWriteFile.mockRejectedValueOnce(new ApiError(409, 'STALE_WRITE', 'stale', { currentMtime: 'm-ext', currentVersion: '5:ext' }));
      expect(await useFileStore.getState().saveFile()).toBe(false);
    }

    it('a late event for the same write keeps the conflict and its generation for overwrite', async () => {
      await conflicted();
      useFileStore.getState().notifyExternalChange('p', 'a.md', 'modified', 'm-ext');
      expect(useFileStore.getState()).toMatchObject({
        externalStatus: 'saveConflict', externalMtime: 'm-ext', externalVersion: '5:ext', isDirty: true,
      });

      mockedWriteFile.mockResolvedValueOnce({ success: true, size: 4, mtime: 'm5', version: '4:mine' });
      expect(await useFileStore.getState().saveFile({ overwrite: true })).toBe(true);
      expect(mockedWriteFile).toHaveBeenLastCalledWith('p', 'a.md', 'mine', { mtime: 'm-ext', version: '5:ext' });
    });

    it('an event for a newer write still keeps the conflict', async () => {
      await conflicted();
      useFileStore.getState().notifyExternalChange('p', 'a.md', 'modified', 'm-newer');
      expect(useFileStore.getState()).toMatchObject({
        externalStatus: 'saveConflict', externalMtime: 'm-ext', externalVersion: '5:ext',
      });
    });

    it('a delete event replaces the conflict with the deleted state', async () => {
      await conflicted();
      useFileStore.getState().notifyExternalChange('p', 'a.md', 'deleted');
      expect(useFileStore.getState()).toMatchObject({ externalStatus: 'externalDelete', externalVersion: null });
    });

    // RU-12.1.1 verify19 신규-A: the file was missing when the save checked it (a
    // delete-then-recreate the watcher folds into one change), so the 409 names no
    // generation. The event for the re-created file must guard the overwrite.
    it('after a conflict on a missing file, the re-create event guards the overwrite', async () => {
      const { ApiError } = await import('../../services/api/client');
      useFileStore.setState({
        externalStatus: 'synced', externalMtime: null, externalVersion: null,
        openFile: { projectSlug: 'p', path: 'a.md' }, content: 'mine', originalContent: 'v0', isDirty: true,
        mtime: 'm-open', version: '2:open',
      });
      mockedWriteFile.mockRejectedValueOnce(new ApiError(409, 'STALE_WRITE', 'deleted', { currentMtime: '' }));
      expect(await useFileStore.getState().saveFile()).toBe(false);

      useFileStore.getState().notifyExternalChange('p', 'a.md', 'modified', 'm-recreated');
      expect(useFileStore.getState()).toMatchObject({
        externalStatus: 'saveConflict', externalMtime: 'm-recreated', externalVersion: null, isDirty: true,
      });

      mockedWriteFile.mockResolvedValueOnce({ success: true, size: 4, mtime: 'm5', version: '4:mine' });
      expect(await useFileStore.getState().saveFile({ overwrite: true })).toBe(true);
      expect(mockedWriteFile).toHaveBeenLastCalledWith('p', 'a.md', 'mine', { mtime: 'm-recreated', version: null });
    });

    it('without a conflict a modified event still marks an external change', () => {
      useFileStore.setState({
        externalStatus: 'synced', externalMtime: null, externalVersion: null,
        openFile: { projectSlug: 'p', path: 'a.md' }, content: 'mine', originalContent: 'v0', isDirty: true,
        mtime: 'm-open', version: '2:open',
      });
      useFileStore.getState().notifyExternalChange('p', 'a.md', 'modified', 'm-ext');
      expect(useFileStore.getState()).toMatchObject({ externalStatus: 'externalChange', externalMtime: 'm-ext' });
    });
  });
});
