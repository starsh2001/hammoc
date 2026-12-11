/**
 * Story 29.1: claudeMdStore tests.
 *
 * Covers:
 *  - load happy path + exists:false-as-empty (AC4, RU-10.2.2 v2 #32)
 *  - save STALE_WRITE → staleBanner
 *  - reload / overwrite resolution paths
 *  - external-change matching rule:
 *      user-scope CLAUDE.md   → user column
 *      project-scope ../CLAUDE.md → project column
 *      project-scope CLAUDE.md → IGNORED (that is the .claude/-internal sibling)
 *  - copyAppendSections + copyOverwrite write-through
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type {
  ClaudeMdMissingReadResponse,
  ClaudeMdPresentReadResponse,
  HarnessWriteResponse,
} from '@hammoc/shared';

vi.mock('../../services/api/claudeMdApi', () => ({
  readClaudeMd: vi.fn(),
  writeClaudeMd: vi.fn(),
  createClaudeMd: vi.fn(),
}));

import {
  readClaudeMd,
  writeClaudeMd,
  createClaudeMd,
} from '../../services/api/claudeMdApi';
import { useClaudeMdStore, splitMarkdownByH2 } from '../claudeMdStore';
import { ApiError } from '../../services/api/client';

const mockedRead = vi.mocked(readClaudeMd);
const mockedWrite = vi.mocked(writeClaudeMd);
const mockedCreate = vi.mocked(createClaudeMd);

/** RU-10.2.2 v2 #32: the server answers a missing CLAUDE.md as this 200 value. */
function missingResponse(absolutePath = '/abs/path/CLAUDE.md'): ClaudeMdMissingReadResponse {
  return { exists: false, scope: 'project', projectSlug: 'slug', path: 'CLAUDE.md', absolutePath };
}

function readResponse(content: string, mtime = '2026-05-06T00:00:00Z'): ClaudeMdPresentReadResponse {
  return {
    exists: true,
    scope: 'project',
    projectSlug: 'slug',
    path: 'CLAUDE.md',
    content,
    isBinary: false,
    isTruncated: false,
    size: content.length,
    mtime,
    mimeType: 'text/markdown',
    absolutePath: '/abs/path/CLAUDE.md',
  };
}

function writeResponse(mtime = '2026-05-06T00:01:00Z'): HarnessWriteResponse {
  return { success: true, size: 0, mtime };
}

describe('claudeMdStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useClaudeMdStore.getState().reset();
  });
  afterEach(() => {
    useClaudeMdStore.getState().reset();
  });

  it('load populates the column on success', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('# project content'));
    await useClaudeMdStore.getState().load('project', 'slug');
    const col = useClaudeMdStore.getState().project;
    expect(col.exists).toBe(true);
    expect(col.content).toBe('# project content');
    expect(col.mtime).toBe('2026-05-06T00:00:00Z');
    expect(col.isLoading).toBe(false);
    expect(col.error).toBeUndefined();
  });

  it('RU-10.2.2 v2 #32: load surfaces a 200 exists:false answer as the empty state (AC4)', async () => {
    mockedRead.mockResolvedValueOnce(missingResponse());
    await useClaudeMdStore.getState().load('user');
    const col = useClaudeMdStore.getState().user;
    expect(col.exists).toBe(false);
    expect(col.content).toBe('');
    expect(col.mtime).toBe('');
    expect(col.version).toBeUndefined();
    expect(col.staleBanner).toBeNull();
    expect(col.error).toBeUndefined();
  });

  // AC4.c: the empty-state confirm dialog must show the resolved absolute
  // path. The server's exists:false answer carries it so the client can render
  // it before any file exists on disk.
  it('RU-10.2.2 v2 #32: load captures absolutePath from the exists:false answer (AC4.c)', async () => {
    mockedRead.mockResolvedValueOnce(missingResponse('/home/user/.claude/CLAUDE.md'));
    await useClaudeMdStore.getState().load('user');
    const col = useClaudeMdStore.getState().user;
    expect(col.exists).toBe(false);
    expect(col.absolutePath).toBe('/home/user/.claude/CLAUDE.md');
  });

  it('RU-10.2.2 v2 #32: a save refused as stale whose re-read finds no file shows the deleted banner', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('original'));
    await useClaudeMdStore.getState().load('user');
    useClaudeMdStore.getState().setDraft('user', 'mine');
    mockedWrite.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: '' }));
    mockedRead.mockResolvedValueOnce(missingResponse());
    await useClaudeMdStore.getState().save('user');
    const col = useClaudeMdStore.getState().user;
    expect(col.staleBanner).toEqual({ freshContent: '', freshMtime: '', deleted: true });
    expect(col.content).toBe('mine');
    expect(col.error).toBeUndefined();
  });

  it('RU-10.2.2 v2 #32: an outside change whose re-read finds no file empties a saved column', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('seed', 'M0'));
    await useClaudeMdStore.getState().load('project', 'slug');
    mockedRead.mockResolvedValueOnce(missingResponse());
    useClaudeMdStore.getState().handleExternalChange(
      { scope: 'project', projectSlug: 'slug', path: '../CLAUDE.md', type: 'modified' } as never,
      'slug',
    );
    await vi.waitFor(() => expect(useClaudeMdStore.getState().project.exists).toBe(false));
    const col = useClaudeMdStore.getState().project;
    expect(col.content).toBe('');
    expect(col.mtime).toBe('');
    expect(col.staleBanner).toBeNull();
  });

  it('load captures absolutePath from 200 response body', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('hi'));
    await useClaudeMdStore.getState().load('user');
    expect(useClaudeMdStore.getState().user.absolutePath).toBe('/abs/path/CLAUDE.md');
  });

  it('save bumps mtime on success and sets saveAcked', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('hello'));
    await useClaudeMdStore.getState().load('user');
    useClaudeMdStore.getState().setDraft('user', 'hello edited');
    mockedWrite.mockResolvedValueOnce(writeResponse('2026-05-06T00:02:00Z'));
    await useClaudeMdStore.getState().save('user');
    const col = useClaudeMdStore.getState().user;
    expect(col.mtime).toBe('2026-05-06T00:02:00Z');
    expect(col.saveAcked).toBe(true);
  });

  it('save with STALE_WRITE re-reads disk and shows the staleBanner', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('original'));
    await useClaudeMdStore.getState().load('user');
    useClaudeMdStore.getState().setDraft('user', 'mine');
    mockedWrite.mockRejectedValueOnce(
      new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: '2026-05-06T00:05:00Z' }),
    );
    mockedRead.mockResolvedValueOnce(readResponse('disk-version', '2026-05-06T00:05:00Z'));
    await useClaudeMdStore.getState().save('user');
    const col = useClaudeMdStore.getState().user;
    expect(col.staleBanner).toEqual({
      freshContent: 'disk-version',
      freshMtime: '2026-05-06T00:05:00Z',
    });
    expect(col.content).toBe('mine'); // draft preserved until user picks
  });

  it('applyReload swaps draft for disk content and clears staleBanner', async () => {
    // Set up a column with a stale banner.
    useClaudeMdStore.setState({
      user: {
        content: 'mine',
        mtime: '2026-05-06T00:00:00Z',
        exists: true,
        absolutePath: '/abs/CLAUDE.md',
        isLoading: false,
        saveAcked: false,
        staleBanner: { freshContent: 'disk', freshMtime: '2026-05-06T00:05:00Z' },
      },
      project: useClaudeMdStore.getState().project,
    });
    useClaudeMdStore.getState().applyReload('user');
    const col = useClaudeMdStore.getState().user;
    expect(col.content).toBe('disk');
    expect(col.mtime).toBe('2026-05-06T00:05:00Z');
    expect(col.staleBanner).toBeNull();
  });

  it('applyOverwrite bumps expected mtime to disk and re-tries save', async () => {
    useClaudeMdStore.setState({
      user: {
        content: 'mine',
        mtime: '2026-05-06T00:00:00Z',
        exists: true,
        absolutePath: '/abs/CLAUDE.md',
        isLoading: false,
        saveAcked: false,
        staleBanner: { freshContent: 'disk', freshMtime: '2026-05-06T00:05:00Z' },
      },
      project: useClaudeMdStore.getState().project,
    });
    mockedWrite.mockResolvedValueOnce(writeResponse('2026-05-06T00:06:00Z'));
    await useClaudeMdStore.getState().applyOverwrite('user');
    expect(mockedWrite).toHaveBeenCalledWith(
      { scope: 'user', projectSlug: undefined },
      'mine',
      { mtime: '2026-05-06T00:05:00Z' },
    );
    expect(useClaudeMdStore.getState().user.mtime).toBe('2026-05-06T00:06:00Z');
  });

  it('create transitions empty-state column to exists:true', async () => {
    mockedCreate.mockResolvedValueOnce(writeResponse('2026-05-06T00:10:00Z'));
    await useClaudeMdStore.getState().create('user');
    const col = useClaudeMdStore.getState().user;
    expect(col.exists).toBe(true);
    expect(col.content).toBe('');
    expect(col.mtime).toBe('2026-05-06T00:10:00Z');
  });

  // ────────── handleExternalChange matching ──────────

  it('handleExternalChange routes user "CLAUDE.md" to the user column', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('disk-user'));
    useClaudeMdStore.getState().handleExternalChange({
      scope: 'user',
      path: 'CLAUDE.md',
      type: 'modified',
      mtime: '2026-05-06T00:00:00Z',
    });
    // Allow the async callback inside handleExternalChange to flush.
    await new Promise((r) => setTimeout(r, 0));
    expect(mockedRead).toHaveBeenCalledWith({ scope: 'user', projectSlug: undefined });
  });

  it('handleExternalChange routes project "../CLAUDE.md" to the project column', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('disk-proj'));
    useClaudeMdStore.getState().handleExternalChange({
      scope: 'project',
      projectSlug: 'slug',
      path: '../CLAUDE.md',
      type: 'modified',
      mtime: '2026-05-06T00:00:00Z',
    }, 'slug');
    await new Promise((r) => setTimeout(r, 0));
    expect(mockedRead).toHaveBeenCalledWith({ scope: 'project', projectSlug: 'slug' });
  });

  it('handleExternalChange IGNORES project "CLAUDE.md" (the inner .claude/ sibling)', () => {
    useClaudeMdStore.getState().handleExternalChange({
      scope: 'project',
      projectSlug: 'slug',
      path: 'CLAUDE.md', // NOT the outer one — outer is `../CLAUDE.md`
      type: 'modified',
    }, 'slug');
    expect(mockedRead).not.toHaveBeenCalled();
  });

  it('handleExternalChange IGNORES events for a different projectSlug', () => {
    useClaudeMdStore.getState().handleExternalChange({
      scope: 'project',
      projectSlug: 'other',
      path: '../CLAUDE.md',
      type: 'modified',
    }, 'slug');
    expect(mockedRead).not.toHaveBeenCalled();
  });

  // ────────── copy actions ──────────

  it('copyAppendSections appends source sections to target and writes through', async () => {
    useClaudeMdStore.setState({
      user: {
        content: '# global\n',
        mtime: '2026-05-06T00:00:00Z',
        exists: true,
        absolutePath: '/abs/CLAUDE.md',
        isLoading: false,
        saveAcked: false,
        staleBanner: null,
      },
      project: useClaudeMdStore.getState().project,
    });
    mockedWrite.mockResolvedValueOnce(writeResponse('2026-05-06T00:11:00Z'));
    await useClaudeMdStore.getState().copyAppendSections(
      'toUser',
      [{ heading: '## Alpha', body: 'a' }],
      'slug',
    );
    expect(mockedWrite).toHaveBeenCalledWith(
      { scope: 'user', projectSlug: undefined },
      '# global\n\n## Alpha\na\n',
      { mtime: '2026-05-06T00:00:00Z' },
    );
    expect(useClaudeMdStore.getState().user.content).toBe('# global\n\n## Alpha\na\n');
  });

  it('copyOverwrite writes the source content to the target', async () => {
    useClaudeMdStore.setState({
      user: {
        content: 'global content',
        mtime: '2026-05-06T00:00:00Z',
        exists: true,
        absolutePath: '/abs/user/CLAUDE.md',
        isLoading: false,
        saveAcked: false,
        staleBanner: null,
      },
      project: {
        content: 'project content',
        mtime: '2026-05-06T00:00:00Z',
        exists: true,
        absolutePath: '/abs/project/CLAUDE.md',
        isLoading: false,
        saveAcked: false,
        staleBanner: null,
      },
    });
    mockedWrite.mockResolvedValueOnce(writeResponse('2026-05-06T00:12:00Z'));
    await useClaudeMdStore.getState().copyOverwrite('toUser', 'slug');
    expect(mockedWrite).toHaveBeenCalledWith(
      { scope: 'user', projectSlug: undefined },
      'project content',
      { mtime: '2026-05-06T00:00:00Z' },
    );
    expect(useClaudeMdStore.getState().user.content).toBe('project content');
  });
});

describe('claudeMdStore — RU-11.2 v2 regressions', () => {
  const st = () => useClaudeMdStore.getState();
  // `savedContent` follows `content` unless a test gives it — a column with no unsaved edit.
  const column = (over: Record<string, unknown>) => ({
    content: '', mtime: 'm0', exists: true, absolutePath: '', isLoading: false, saveAcked: false, staleBanner: null,
    savedContent: over.content ?? '', ...over,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    st().reset();
  });

  it('#8 a failed append-copy puts the target column back, so a retry does not stack the sections', async () => {
    useClaudeMdStore.setState({ project: column({ content: '## Mine\nm' }), user: column({ content: '## A\na' }) });
    mockedWrite.mockRejectedValueOnce(new ApiError(403, 'HARNESS_PERMISSION_DENIED', 'denied'));
    const sections = splitMarkdownByH2('## A\na');
    await expect(st().copyAppendSections('toProject', sections, 'slug')).rejects.toBeTruthy();
    expect(st().project.content).toBe('## Mine\nm');
    expect(st().project.error?.code).toBe('HARNESS_PERMISSION_DENIED');
  });

  it('#8 a failed overwrite-copy puts the target column back', async () => {
    useClaudeMdStore.setState({ project: column({ content: 'project text' }), user: column({ content: 'user text' }) });
    mockedWrite.mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await expect(st().copyOverwrite('toUser', 'slug')).rejects.toBeTruthy();
    expect(st().user.content).toBe('user text');
  });

  it('#13 a save during a slow save waits for it and carries the mtime it produced', async () => {
    useClaudeMdStore.setState({ user: column({ content: 'v1' }) });
    let finishFirst!: (v: HarnessWriteResponse) => void;
    mockedWrite
      .mockImplementationOnce(() => new Promise((r) => { finishFirst = r; }))
      .mockResolvedValueOnce(writeResponse('m2'));
    const first = st().save('user');
    st().setDraft('user', 'v2');
    const second = st().save('user');
    await Promise.resolve();
    expect(mockedWrite).toHaveBeenCalledTimes(1);
    finishFirst(writeResponse('m1'));
    await first;
    await second;
    expect(mockedWrite).toHaveBeenCalledTimes(2);
    expect(mockedWrite.mock.calls[1][1]).toBe('v2');
    expect(mockedWrite.mock.calls[1][2]).toEqual({ mtime: 'm1' });
    expect(st().user.staleBanner).toBeNull();
    expect(st().user.mtime).toBe('m2');
    expect(st().user.saveAcked).toBe(true);
  });

  it('#10 a delete under unsaved edits asks instead of wiping them', async () => {
    useClaudeMdStore.setState({ user: column({ content: 'my unsaved text', savedContent: 'saved text' }) });
    st().handleExternalChange({ scope: 'user', path: 'CLAUDE.md', type: 'deleted' } as never);
    await vi.waitFor(() => expect(st().user.staleBanner?.deleted).toBe(true));
    expect(st().user.content).toBe('my unsaved text');
  });

  it('#10 a save waiting when the file was deleted does not create an empty file', async () => {
    useClaudeMdStore.setState({ user: column({ content: '' }) });
    st().handleExternalChange({ scope: 'user', path: 'CLAUDE.md', type: 'deleted' } as never);
    await vi.waitFor(() => expect(st().user.exists).toBe(false));
    await st().save('user');
    expect(mockedWrite).not.toHaveBeenCalled();
  });

  it('#10 an emptied draft is a local edit too — an outside change asks before replacing it', async () => {
    useClaudeMdStore.setState({ user: column({ content: '', savedContent: 'saved text' }) });
    mockedRead.mockResolvedValueOnce(readResponse('outside text', 'm5'));
    st().handleExternalChange({ scope: 'user', path: 'CLAUDE.md', type: 'modified' } as never);
    await vi.waitFor(() => expect(st().user.staleBanner?.freshContent).toBe('outside text'));
    expect(st().user.content).toBe('');
  });

  it('#10 text typed while the outside change is read is judged too', async () => {
    useClaudeMdStore.setState({ user: column({ content: 'same' }) });
    let finishRead!: (v: HarnessReadResponse) => void;
    mockedRead.mockImplementationOnce(() => new Promise((r) => { finishRead = r; }));
    st().handleExternalChange({ scope: 'user', path: 'CLAUDE.md', type: 'modified' } as never);
    st().setDraft('user', 'same + typed');
    finishRead(readResponse('outside', 'm5'));
    await vi.waitFor(() => expect(st().user.staleBanner).not.toBeNull());
    expect(st().user.content).toBe('same + typed');
  });

  // ────────── verify12 신규-A (#36): unsaved edit = draft vs the text last read / written ──────────

  it('#36 a second overlapping read keeps text typed after the first, and the save sends it', async () => {
    let first!: (v: HarnessReadResponse) => void;
    let second!: (v: HarnessReadResponse) => void;
    mockedRead
      .mockImplementationOnce(() => new Promise((r) => { first = r; }))
      .mockImplementationOnce(() => new Promise((r) => { second = r; }));
    const a = st().load('project', 'slug');
    const b = st().load('project', 'slug');
    first(readResponse('seed', 'M0'));
    await a;
    expect(st().project).toMatchObject({ isLoading: false, exists: true, content: 'seed' });
    st().setDraft('project', 'seed TYPED');
    second(readResponse('seed', 'M0'));
    await b;
    expect(st().project.content).toBe('seed TYPED');
    expect(st().project.staleBanner).toBeNull();
    mockedWrite.mockResolvedValueOnce(writeResponse('M1'));
    await st().save('project', 'slug');
    expect(mockedWrite).toHaveBeenLastCalledWith({ scope: 'project', projectSlug: 'slug' }, 'seed TYPED', { mtime: 'M0' });
    expect(st().project.saveAcked).toBe(true);
  });

  it('#36 a read under unsaved text that finds the disk changed asks instead of replacing it', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('seed', 'M0'));
    await st().load('project', 'slug');
    st().setDraft('project', 'seed TYPED');
    mockedRead.mockResolvedValueOnce(readResponse('imported', 'M2'));
    await st().load('project', 'slug');
    expect(st().project.content).toBe('seed TYPED');
    expect(st().project.staleBanner).toMatchObject({ freshContent: 'imported', freshMtime: 'M2' });
    expect(st().project.mtime).toBe('M0');
  });

  it('#36 a read under unsaved text that finds the file gone asks instead of emptying the column', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('seed', 'M0'));
    await st().load('user');
    st().setDraft('user', 'seed TYPED');
    mockedRead.mockResolvedValueOnce(missingResponse());
    await st().load('user');
    expect(st().user).toMatchObject({ content: 'seed TYPED', exists: true, staleBanner: { deleted: true } });
  });

  it('#36 a read for another project still replaces the column', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('A text', 'MA'));
    await st().load('project', 'a');
    st().setDraft('project', 'A text typed');
    mockedRead.mockResolvedValueOnce(readResponse('B text', 'MB'));
    await st().load('project', 'b');
    expect(st().project).toMatchObject({ content: 'B text', mtime: 'MB', staleBanner: null });
  });

  it('#36 (a) a saved column whose file is deleted outside goes empty without a banner', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('seed', 'M0'));
    await st().load('project', 'slug');
    st().handleExternalChange({ scope: 'project', projectSlug: 'slug', path: '../CLAUDE.md', type: 'deleted' } as never, 'slug');
    await vi.waitFor(() => expect(st().project.exists).toBe(false));
    expect(st().project.staleBanner).toBeNull();
    expect(st().project.content).toBe('');
  });

  it('#36 (b) an empty file changed outside takes the new text without a banner', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('', 'M0'));
    await st().load('project', 'slug');
    mockedRead.mockResolvedValueOnce(readResponse('EXT1\n', 'M1'));
    st().handleExternalChange({ scope: 'project', projectSlug: 'slug', path: '../CLAUDE.md', type: 'modified' } as never, 'slug');
    await vi.waitFor(() => expect(st().project.content).toBe('EXT1\n'));
    expect(st().project.staleBanner).toBeNull();
    expect(st().project.mtime).toBe('M1');
  });

  it('#36 (c) a saved column changed outside takes the new text without a banner', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('A', 'M0'));
    await st().load('user');
    mockedWrite.mockResolvedValueOnce(writeResponse('M1'));
    st().setDraft('user', 'A2');
    await st().save('user');
    mockedRead.mockResolvedValueOnce(readResponse('B', 'M2'));
    st().handleExternalChange({ scope: 'user', path: 'CLAUDE.md', type: 'modified' } as never);
    await vi.waitFor(() => expect(st().user.content).toBe('B'));
    expect(st().user.staleBanner).toBeNull();
    expect(st().user.mtime).toBe('M2');
  });

  it('#36 an outside change that leaves the text the draft started from keeps the draft and takes the generation', async () => {
    mockedRead.mockResolvedValueOnce(readResponse('A', 'M0'));
    await st().load('user');
    st().setDraft('user', 'A typed');
    mockedRead.mockResolvedValueOnce(readResponse('A', 'M1'));
    st().handleExternalChange({ scope: 'user', path: 'CLAUDE.md', type: 'modified' } as never);
    await vi.waitFor(() => expect(st().user.mtime).toBe('M1'));
    expect(st().user.content).toBe('A typed');
    expect(st().user.staleBanner).toBeNull();
  });

  it('#36 after "reload" the column counts as saved — a later outside change syncs silently', async () => {
    useClaudeMdStore.setState({
      user: column({ content: 'mine', savedContent: 'base', staleBanner: { freshContent: 'disk', freshMtime: 'M5' } }),
    });
    st().applyReload('user');
    mockedRead.mockResolvedValueOnce(readResponse('disk 2', 'M6'));
    st().handleExternalChange({ scope: 'user', path: 'CLAUDE.md', type: 'modified' } as never);
    await vi.waitFor(() => expect(st().user.content).toBe('disk 2'));
    expect(st().user.staleBanner).toBeNull();
  });

  it('#23 a save for the project shown before does not write the column now showing another project', async () => {
    useClaudeMdStore.setState({ lastProjectSlug: 'b', project: column({ content: '', exists: false, mtime: '' }) });
    await st().save('project', 'a');
    expect(mockedWrite).not.toHaveBeenCalled();
  });
});

// RU-15.1 v2 #3 hole 2: on a coarse-mtime volume an external write in the same tick keeps the
// mtime, so the mtime alone let a save overwrite it — the column keeps the content version the
// server named and sends it beside the mtime, and "overwrite" resends both halves of the disk.
describe('claudeMdStore — RU-15.1 v2 #3 content version', () => {
  const st = () => useClaudeMdStore.getState();

  beforeEach(() => {
    vi.clearAllMocks();
    st().reset();
  });

  it('RU-15.1 v2 #3: the version last read / written is sent with each save', async () => {
    mockedRead.mockResolvedValueOnce({ ...readResponse('hello', 'm1'), version: 'v1' });
    await st().load('user');
    expect(st().user.version).toBe('v1');
    st().setDraft('user', 'hello edited');
    mockedWrite.mockResolvedValueOnce({ ...writeResponse('m2'), version: 'v2' });
    await st().save('user');
    expect(mockedWrite).toHaveBeenLastCalledWith({ scope: 'user', projectSlug: undefined }, 'hello edited', { mtime: 'm1', version: 'v1' });
    expect(st().user.version).toBe('v2');
    st().setDraft('user', 'again');
    mockedWrite.mockResolvedValueOnce({ ...writeResponse('m3'), version: 'v3' });
    await st().save('user');
    expect(mockedWrite).toHaveBeenLastCalledWith({ scope: 'user', projectSlug: undefined }, 'again', { mtime: 'm2', version: 'v2' });
  });

  it('RU-15.1 v2 #3: a same-mtime conflict keeps the disk version and "overwrite" resends it with the mtime', async () => {
    mockedRead.mockResolvedValueOnce({ ...readResponse('original', 'm1'), version: 'v1' });
    await st().load('user');
    st().setDraft('user', 'mine');
    mockedWrite.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: 'm1', currentVersion: 'v9' }));
    mockedRead.mockResolvedValueOnce({ ...readResponse('external', 'm1'), version: 'v9' });
    await st().save('user');
    expect(st().user.staleBanner).toMatchObject({ freshContent: 'external', freshMtime: 'm1', freshVersion: 'v9' });

    mockedWrite.mockResolvedValueOnce({ ...writeResponse('m5'), version: 'v5' });
    await st().applyOverwrite('user');
    expect(mockedWrite).toHaveBeenLastCalledWith({ scope: 'user', projectSlug: undefined }, 'mine', { mtime: 'm1', version: 'v9' });
    expect(st().user.version).toBe('v5');
  });

  it('RU-15.1 v2 #3: a copy into an existing column carries its version', async () => {
    mockedRead.mockResolvedValueOnce({ ...readResponse('user text', 'mu'), version: 'vu' });
    await st().load('user');
    st().setDraft('project', 'project text');
    mockedWrite.mockResolvedValueOnce({ ...writeResponse('mu2'), version: 'vu2' });
    await st().copyOverwrite('toUser', 'slug');
    expect(mockedWrite).toHaveBeenLastCalledWith({ scope: 'user', projectSlug: undefined }, 'project text', { mtime: 'mu', version: 'vu' });
    expect(st().user.version).toBe('vu2');
  });
});
