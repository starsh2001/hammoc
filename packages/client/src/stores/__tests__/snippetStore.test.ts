/**
 * Story 29.2 (Task 4.3): snippetStore unit tests.
 *
 * Covers:
 *  - load: populates cards / lastProjectSlug, reuses warm cache, surfaces errors
 *  - open: sets active draft from server content
 *  - save: roundtrips updateSnippet, refreshes the card list, handles errors
 *  - create / remove: trigger a follow-up load with the last slug
 *  - copy: surfaces HARNESS_FILE_EXISTS so the panel can render the conflict modal
 *  - bundled scope is rejected client-side (defensive guard)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type {
  SnippetCard,
  SnippetCopyResponse,
  SnippetListResponse,
  SnippetReadResponse,
  SnippetWriteResponse,
} from '@hammoc/shared';

vi.mock('../../services/api/snippetsApi', () => ({
  listSnippets: vi.fn(),
  readSnippet: vi.fn(),
  createSnippet: vi.fn(),
  updateSnippet: vi.fn(),
  deleteSnippet: vi.fn(),
  copySnippet: vi.fn(),
}));

import {
  listSnippets,
  readSnippet,
  createSnippet,
  updateSnippet,
  deleteSnippet,
  copySnippet,
} from '../../services/api/snippetsApi';
import { useSnippetStore } from '../snippetStore';
import { ApiError } from '../../services/api/client';

const mockedList = vi.mocked(listSnippets);
const mockedRead = vi.mocked(readSnippet);
const mockedCreate = vi.mocked(createSnippet);
const mockedUpdate = vi.mocked(updateSnippet);
const mockedDelete = vi.mocked(deleteSnippet);
const mockedCopy = vi.mocked(copySnippet);

function sampleCard(overrides: Partial<SnippetCard> = {}): SnippetCard {
  return {
    scope: 'project',
    name: 'commit-and-done',
    preview: 'first line of body',
    mtime: '2026-05-07T00:00:00.000Z',
    size: 42,
    ...overrides,
  };
}

function sampleListResponse(cards: SnippetCard[] = [sampleCard()]): SnippetListResponse {
  return { snippets: cards };
}

function sampleReadResponse(overrides: Partial<SnippetReadResponse> = {}): SnippetReadResponse {
  return {
    scope: 'project',
    name: 'commit-and-done',
    content: 'body content',
    mtime: '2026-05-07T00:00:00.000Z',
    size: 12,
    absolutePath: '/tmp/.hammoc/snippets/commit-and-done.md',
    ...overrides,
  };
}

function sampleWriteResponse(): SnippetWriteResponse {
  return { success: true, size: 24, mtime: '2026-05-07T00:01:00.000Z' };
}

describe('snippetStore (Story 29.2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSnippetStore.getState().reset();
  });
  afterEach(() => {
    useSnippetStore.getState().reset();
  });

  it('load populates cards and lastProjectSlug', async () => {
    mockedList.mockResolvedValueOnce(sampleListResponse());
    await useSnippetStore.getState().load('slug');
    const s = useSnippetStore.getState();
    expect(s.cards).toHaveLength(1);
    expect(s.cards[0].name).toBe('commit-and-done');
    expect(s.lastProjectSlug).toBe('slug');
    expect(s.isLoading).toBe(false);
  });

  it('load surfaces ApiError code/message on failure', async () => {
    mockedList.mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await useSnippetStore.getState().load('slug');
    const s = useSnippetStore.getState();
    expect(s.error?.code).toBe('INTERNAL_ERROR');
    expect(s.error?.message).toBe('boom');
    expect(s.isLoading).toBe(false);
  });

  it('load is warm when called twice with same slug — preserves cards while refetching', async () => {
    // First call populates the store.
    mockedList.mockResolvedValueOnce(sampleListResponse());
    await useSnippetStore.getState().load('slug');
    expect(useSnippetStore.getState().cards).toHaveLength(1);
    // Second call — simulate slow response and assert cards are NOT cleared
    // before the new payload arrives (stale-while-revalidate semantics).
    let resolveSecond!: (v: SnippetListResponse) => void;
    mockedList.mockReturnValueOnce(
      new Promise<SnippetListResponse>((r) => {
        resolveSecond = r;
      }),
    );
    const pending = useSnippetStore.getState().load('slug');
    expect(useSnippetStore.getState().cards).toHaveLength(1);
    expect(useSnippetStore.getState().isLoading).toBe(false);
    resolveSecond(sampleListResponse([sampleCard({ name: 'fresh' })]));
    await pending;
    expect(useSnippetStore.getState().cards[0].name).toBe('fresh');
  });

  it('open populates active.draft from the server content', async () => {
    mockedRead.mockResolvedValueOnce(sampleReadResponse());
    await useSnippetStore
      .getState()
      .open({ scope: 'project', name: 'commit-and-done', projectSlug: 'slug' });
    const s = useSnippetStore.getState();
    expect(s.active?.draft).toBe('body content');
    expect(s.active?.projectSlug).toBe('slug');
  });

  it('save updates the active snippet and refreshes the card list', async () => {
    // Seed: open a snippet so active is non-null.
    mockedRead.mockResolvedValueOnce(sampleReadResponse());
    await useSnippetStore
      .getState()
      .open({ scope: 'project', name: 'commit-and-done', projectSlug: 'slug' });

    useSnippetStore.getState().setActiveDraft('new body');
    mockedUpdate.mockResolvedValueOnce(sampleWriteResponse());
    mockedList.mockResolvedValueOnce(sampleListResponse());

    const result = await useSnippetStore.getState().save('/tmp/proj');
    expect(result.ok).toBe(true);
    expect(mockedUpdate).toHaveBeenCalledWith(
      { scope: 'project', name: 'commit-and-done', projectSlug: 'slug' },
      'new body',
      expect.objectContaining({ mtime: '2026-05-07T00:00:00.000Z' }),
      { workingDirectory: '/tmp/proj' },
    );
    expect(mockedList).toHaveBeenCalled();
    expect(useSnippetStore.getState().active?.content).toBe('new body');
    expect(useSnippetStore.getState().active?.mtime).toBe('2026-05-07T00:01:00.000Z');
  });

  it('save rejects bundled scope client-side without calling the API', async () => {
    mockedRead.mockResolvedValueOnce(sampleReadResponse({ scope: 'bundled' }));
    await useSnippetStore.getState().open({ scope: 'bundled', name: 'std' });
    useSnippetStore.getState().setActiveDraft('hacked');
    const result = await useSnippetStore.getState().save();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('HARNESS_BUNDLED_READONLY');
    }
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  it('create triggers a follow-up load with the last project slug', async () => {
    mockedList.mockResolvedValue(sampleListResponse());
    await useSnippetStore.getState().load('slug');
    mockedCreate.mockResolvedValueOnce(sampleWriteResponse());
    mockedList.mockClear();
    await useSnippetStore.getState().create({
      scope: 'project',
      projectSlug: 'slug',
      name: 'new-one',
      content: 'hi',
    });
    expect(mockedCreate).toHaveBeenCalled();
    expect(mockedList).toHaveBeenCalledWith('slug');
  });

  it('remove drops the active snippet when it matches and reloads the list', async () => {
    mockedList.mockResolvedValue(sampleListResponse());
    await useSnippetStore.getState().load('slug');
    mockedRead.mockResolvedValueOnce(sampleReadResponse());
    await useSnippetStore
      .getState()
      .open({ scope: 'project', name: 'commit-and-done', projectSlug: 'slug' });
    expect(useSnippetStore.getState().active).not.toBeNull();
    mockedDelete.mockResolvedValueOnce({ success: true });
    mockedList.mockClear();
    await useSnippetStore.getState().remove({
      scope: 'project',
      projectSlug: 'slug',
      name: 'commit-and-done',
    });
    expect(useSnippetStore.getState().active).toBeNull();
    expect(mockedList).toHaveBeenCalledWith('slug');
  });

  it('copy surfaces HARNESS_FILE_EXISTS so the panel can render the conflict modal', async () => {
    mockedCopy.mockRejectedValueOnce(
      new ApiError(409, 'HARNESS_FILE_EXISTS', 'snippet exists at target'),
    );
    await expect(
      useSnippetStore.getState().copy({
        sourceScope: 'project',
        sourceName: 'a',
        sourceProjectSlug: 'slug',
        targetScope: 'user',
      }),
    ).rejects.toBeInstanceOf(ApiError);
    expect(useSnippetStore.getState().error?.code).toBe('HARNESS_FILE_EXISTS');
  });

  it('copy reload reuses the last project slug', async () => {
    mockedList.mockResolvedValue(sampleListResponse());
    await useSnippetStore.getState().load('slug');
    const ok: SnippetCopyResponse = {
      success: true,
      target: { scope: 'user', name: 'a', absolutePath: '/tmp/u/.hammoc/snippets/a.md' },
    };
    mockedCopy.mockResolvedValueOnce(ok);
    mockedList.mockClear();
    await useSnippetStore.getState().copy({
      sourceScope: 'project',
      sourceName: 'a',
      sourceProjectSlug: 'slug',
      targetScope: 'user',
    });
    expect(mockedList).toHaveBeenCalledWith('slug');
  });

  it('forceOverwriteNext rewrites the active mtime so the next save bypasses STALE_WRITE', async () => {
    mockedRead.mockResolvedValueOnce(sampleReadResponse());
    await useSnippetStore
      .getState()
      .open({ scope: 'project', name: 'commit-and-done', projectSlug: 'slug' });
    useSnippetStore.getState().forceOverwriteNext('2026-05-07T99:99:99.000Z');
    expect(useSnippetStore.getState().active?.mtime).toBe('2026-05-07T99:99:99.000Z');
  });
});

describe('snippetStore — RU-11.2 v2 regressions', () => {
  const st = () => useSnippetStore.getState();
  const A = { scope: 'project' as const, name: 'a', projectSlug: 'slug' };
  const B = { scope: 'project' as const, name: 'b', projectSlug: 'slug' };

  beforeEach(() => {
    vi.clearAllMocks();
    st().reset();
    mockedList.mockResolvedValue(sampleListResponse([]));
  });

  it('#11 a late open answer for a closed snippet does not replace the one opened after it', async () => {
    let finishA!: (v: SnippetReadResponse) => void;
    mockedRead
      .mockImplementationOnce(() => new Promise((r) => { finishA = r; }))
      .mockResolvedValueOnce(sampleReadResponse({ name: 'b', content: 'B body', mtime: 'mb' }));
    const openA = st().open(A);
    st().closeActive();
    await st().open(B);
    finishA(sampleReadResponse({ name: 'a', content: 'A body', mtime: 'ma' }));
    await openA;
    expect(st().active?.name).toBe('b');
    expect(st().active?.draft).toBe('B body');
  });

  it('#11 a late save answer for a closed snippet does not stamp the one opened after it', async () => {
    mockedRead.mockResolvedValueOnce(sampleReadResponse({ name: 'a', content: 'A body', mtime: 'ma' }));
    await st().open(A);
    st().setActiveDraft('A edited');
    let finishSave!: (v: SnippetWriteResponse) => void;
    mockedUpdate.mockImplementationOnce(() => new Promise((r) => { finishSave = r; }));
    const saving = st().save();
    st().closeActive();
    mockedRead.mockResolvedValueOnce(sampleReadResponse({ name: 'b', content: 'B body', mtime: 'mb' }));
    await st().open(B);
    finishSave({ success: true, size: 1, mtime: 'ma2' });
    await saving;
    expect(st().active?.name).toBe('b');
    expect(st().active?.content).toBe('B body');
    expect(st().active?.mtime).toBe('mb');
  });

  it('#12 a save during a slow save waits for it and carries the mtime it produced', async () => {
    mockedRead.mockResolvedValueOnce(sampleReadResponse({ name: 'a', content: 'v0', mtime: 'm0' }));
    await st().open(A);
    st().setActiveDraft('v1');
    let finishFirst!: (v: SnippetWriteResponse) => void;
    mockedUpdate
      .mockImplementationOnce(() => new Promise((r) => { finishFirst = r; }))
      .mockResolvedValueOnce({ success: true, size: 2, mtime: 'm2' });
    const first = st().save();
    st().setActiveDraft('v2');
    const second = st().save();
    await Promise.resolve();
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    finishFirst({ success: true, size: 2, mtime: 'm1' });
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.ok && r2.ok).toBe(true);
    expect(mockedUpdate.mock.calls[1][1]).toBe('v2');
    expect(mockedUpdate.mock.calls[1][2]).toMatchObject({ mtime: 'm1' });
    expect(st().active?.mtime).toBe('m2');
    expect(st().saveAcked).toBe(true);
    expect(st().isSaving).toBe(false);
  });
});

// RU-15.1 v2 #3 (hole 2): on a coarse-mtime volume an outside write in the same tick keeps
// the mtime — the content version the editor read is what refuses the save.
describe('snippetStore — RU-15.1 v2 #3 content version guard', () => {
  const st = () => useSnippetStore.getState();
  const A = { scope: 'project' as const, name: 'a', projectSlug: 'slug' };

  beforeEach(() => {
    vi.clearAllMocks();
    st().reset();
    mockedList.mockResolvedValue(sampleListResponse([]));
  });

  it('RU-15.1 v2 #3 a save sends the read mtime and version; the next one carries what the write returned', async () => {
    mockedRead.mockResolvedValueOnce(sampleReadResponse({ name: 'a', content: 'v0', mtime: 'm0', version: '2:v0' }));
    await st().open(A);
    st().setActiveDraft('v1');
    mockedUpdate
      .mockResolvedValueOnce({ success: true, size: 2, mtime: 'm1', version: '2:v1' })
      .mockResolvedValueOnce({ success: true, size: 2, mtime: 'm2', version: '2:v2' });

    await st().save();
    expect(mockedUpdate).toHaveBeenLastCalledWith(A, 'v1', { mtime: 'm0', version: '2:v0' }, undefined);
    expect(st().active).toMatchObject({ mtime: 'm1', version: '2:v1' });

    st().setActiveDraft('v2');
    await st().save();
    expect(mockedUpdate).toHaveBeenLastCalledWith(A, 'v2', { mtime: 'm1', version: '2:v1' }, undefined);
  });

  it('RU-15.1 v2 #3 overwrite after a conflict resends the conflict mtime and version', async () => {
    mockedRead.mockResolvedValueOnce(sampleReadResponse({ name: 'a', content: 'v0', mtime: 'm0', version: '2:v0' }));
    await st().open(A);
    st().setActiveDraft('mine');
    mockedUpdate
      .mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: 'm0', currentVersion: '6:theirs' }))
      .mockResolvedValueOnce({ success: true, size: 4, mtime: 'm5', version: '4:mine' });

    const failed = await st().save();
    expect(failed.ok).toBe(false);
    const details = (failed as { ok: false; error: { details?: Record<string, string> } }).error.details!;
    st().forceOverwriteNext(details.currentMtime, details.currentVersion);
    await st().save();
    expect(mockedUpdate).toHaveBeenLastCalledWith(A, 'mine', { mtime: 'm0', version: '6:theirs' }, undefined);
  });

  it('RU-15.1 v2 #3 remove passes the read mtime and version as the delete guard', async () => {
    mockedDelete.mockResolvedValueOnce({ success: true });
    await st().remove({ scope: 'project', projectSlug: 'slug', name: 'a', expectedMtime: 'm0', expectedVersion: '2:v0' });
    expect(mockedDelete).toHaveBeenCalledWith(A, { mtime: 'm0', version: '2:v0' }, undefined);
  });
});
