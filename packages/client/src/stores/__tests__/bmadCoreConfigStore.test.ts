/**
 * Story 31.1: Tests for bmadCoreConfigStore — load, debounced patchKey,
 * STALE_WRITE → staleConflict capture + overwrite retry, mode toggle, and
 * external-change routing.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ApiError } from '../../services/api/client';

vi.mock('../../services/api/bmadCoreConfigApi', () => ({
  readBmadConfig: vi.fn(),
  patchBmadConfig: vi.fn(),
  writeRawBmadConfig: vi.fn(),
}));

import {
  readBmadConfig,
  patchBmadConfig,
  writeRawBmadConfig,
} from '../../services/api/bmadCoreConfigApi';
import { useBmadCoreConfigStore } from '../bmadCoreConfigStore';

const mockRead = readBmadConfig as unknown as ReturnType<typeof vi.fn>;
const mockPatch = patchBmadConfig as unknown as ReturnType<typeof vi.fn>;
const mockWriteRaw = writeRawBmadConfig as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  useBmadCoreConfigStore.getState().reset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('load', () => {
  it('populates known/unknown keys + mtime on success', async () => {
    mockRead.mockResolvedValue({
      content: 'devStoryLocation: docs/stories\n',
      mtime: 'M1',
      knownKeys: { devStoryLocation: 'docs/stories' },
      unknownKeys: { customFooBar: 'hello' },
    });
    await useBmadCoreConfigStore.getState().load('slug');
    const s = useBmadCoreConfigStore.getState();
    expect(s.knownKeys.devStoryLocation).toBe('docs/stories');
    expect(s.unknownKeys).toEqual({ customFooBar: 'hello' });
    expect(s.mtime).toBe('M1');
    expect(s.isLoading).toBe(false);
    expect(s.error).toBeUndefined();
  });

  it('records an error on failure', async () => {
    mockRead.mockRejectedValue(new ApiError(404, 'HARNESS_FILE_NOT_FOUND', 'not found'));
    await useBmadCoreConfigStore.getState().load('slug');
    const s = useBmadCoreConfigStore.getState();
    expect(s.error?.code).toBe('HARNESS_FILE_NOT_FOUND');
    expect(s.isLoading).toBe(false);
  });
});

describe('patchKey (debounced)', () => {
  it('updates the value optimistically and calls the API once after the debounce', async () => {
    vi.useFakeTimers();
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M1', knownKeys: {} });
    mockPatch.mockResolvedValue({ mtime: 'M2' });

    useBmadCoreConfigStore.getState().patchKey(['devStoryLocation'], 'docs/v2-stories');
    // Optimistic: reflected immediately, no API call yet.
    expect(useBmadCoreConfigStore.getState().knownKeys.devStoryLocation).toBe('docs/v2-stories');
    expect(mockPatch).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(300);
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPatch).toHaveBeenCalledWith('slug', [{ path: ['devStoryLocation'], value: 'docs/v2-stories' }], { mtime: 'M1' });
    expect(useBmadCoreConfigStore.getState().mtime).toBe('M2');
  });

  it('collapses rapid edits of the same key into a single op', async () => {
    vi.useFakeTimers();
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M1', knownKeys: {} });
    mockPatch.mockResolvedValue({ mtime: 'M2' });

    const patchKey = useBmadCoreConfigStore.getState().patchKey;
    patchKey(['slashPrefix'], 'B');
    patchKey(['slashPrefix'], 'BM');
    patchKey(['slashPrefix'], 'BMad');

    await vi.advanceTimersByTimeAsync(300);
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPatch).toHaveBeenCalledWith('slug', [{ path: ['slashPrefix'], value: 'BMad' }], { mtime: 'M1' });
  });

  it('captures a STALE_WRITE conflict with the pending ops for retry', async () => {
    vi.useFakeTimers();
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M1', knownKeys: {} });
    mockPatch.mockRejectedValue(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: 'M9' }));

    useBmadCoreConfigStore.getState().patchKey(['slashPrefix'], 'X');
    await vi.advanceTimersByTimeAsync(300);

    const s = useBmadCoreConfigStore.getState();
    expect(s.staleConflict?.currentMtime).toBe('M9');
    expect(s.staleConflict?.pendingOps).toEqual([{ path: ['slashPrefix'], value: 'X' }]);
  });
});

describe('setMode', () => {
  it('toggles between form and raw', () => {
    expect(useBmadCoreConfigStore.getState().mode).toBe('form');
    useBmadCoreConfigStore.getState().setMode('raw');
    expect(useBmadCoreConfigStore.getState().mode).toBe('raw');
  });
});

describe('handleExternalChange', () => {
  it('flags externalChangePending for the matching core-config path', () => {
    useBmadCoreConfigStore.setState({ projectSlug: 'slug' });
    useBmadCoreConfigStore.getState().handleExternalChange({
      scope: 'project',
      projectSlug: 'slug',
      path: '../.bmad-core/core-config.yaml',
      type: 'modified',
    });
    expect(useBmadCoreConfigStore.getState().externalChangePending).toBe(true);
  });

  it('ignores non-matching paths and other projects', () => {
    useBmadCoreConfigStore.setState({ projectSlug: 'slug' });
    const handle = useBmadCoreConfigStore.getState().handleExternalChange;
    handle({ scope: 'project', projectSlug: 'slug', path: '../CLAUDE.md', type: 'modified' });
    handle({ scope: 'project', projectSlug: 'other', path: '../.bmad-core/core-config.yaml', type: 'modified' });
    expect(useBmadCoreConfigStore.getState().externalChangePending).toBe(false);
  });
});

describe('resolveStale', () => {
  it('overwrite retries the captured ops with the server mtime', async () => {
    useBmadCoreConfigStore.setState({
      projectSlug: 'slug',
      staleConflict: { currentMtime: 'M9', pendingOps: [{ path: ['slashPrefix'], value: 'X' }] },
    });
    mockPatch.mockResolvedValue({ mtime: 'M10' });
    mockRead.mockResolvedValue({ content: 'slashPrefix: X\n', mtime: 'M10', knownKeys: { slashPrefix: 'X' }, unknownKeys: {} });

    await useBmadCoreConfigStore.getState().resolveStale('overwrite');

    expect(mockPatch).toHaveBeenCalledWith('slug', [{ path: ['slashPrefix'], value: 'X' }], { mtime: 'M9' });
    const s = useBmadCoreConfigStore.getState();
    expect(s.mtime).toBe('M10');
    expect(s.staleConflict).toBeUndefined();
  });

  it('reload discards the conflict and re-reads', async () => {
    useBmadCoreConfigStore.setState({
      projectSlug: 'slug',
      staleConflict: { currentMtime: 'M9', pendingOps: [{ path: ['slashPrefix'], value: 'X' }] },
    });
    mockRead.mockResolvedValue({ content: '', mtime: 'M9', knownKeys: {}, unknownKeys: {} });

    await useBmadCoreConfigStore.getState().resolveStale('reload');

    expect(mockRead).toHaveBeenCalledWith('slug');
    expect(useBmadCoreConfigStore.getState().staleConflict).toBeUndefined();
    expect(mockWriteRaw).not.toHaveBeenCalled();
  });
});

describe('RU-11.2 v2 regressions', () => {
  const st = () => useBmadCoreConfigStore.getState();

  it('#2 entering Raw after a form save shows the file as the save left it', async () => {
    vi.useFakeTimers();
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M1', rawContent: 'markdownExploder: false\n', knownKeys: {} });
    mockPatch.mockResolvedValue({ mtime: 'M2' });
    mockRead.mockResolvedValue({ content: 'markdownExploder: true\n', mtime: 'M2', knownKeys: { markdownExploder: true }, unknownKeys: {} });
    st().patchKey(['markdownExploder'], true);
    await vi.advanceTimersByTimeAsync(300);
    await st().enterRaw();
    expect(st().mode).toBe('raw');
    expect(st().rawContent).toBe('markdownExploder: true\n');
    expect(st().mtime).toBe('M2');
  });

  it('#5 leaving the panel sends the form edit still waiting', async () => {
    vi.useFakeTimers();
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M1', knownKeys: {} });
    mockPatch.mockResolvedValue({ mtime: 'M2' });
    st().patchKey(['devStoryLocation'], 'docs/x');
    st().reset();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockPatch).toHaveBeenCalledWith('slug', [{ path: ['devStoryLocation'], value: 'docs/x' }], { mtime: 'M1' });
  });

  it('#5 an edit queued behind a slow save and then taken on leaving carries that save\'s mtime', async () => {
    vi.useFakeTimers();
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M0', knownKeys: {} });
    let finishFirst!: (v: unknown) => void;
    mockPatch
      .mockImplementationOnce(() => new Promise((r) => { finishFirst = r; }))
      .mockResolvedValueOnce({ mtime: 'M2' });
    st().patchKey(['slashPrefix'], 'A');
    await vi.advanceTimersByTimeAsync(300);
    st().patchKey(['devStoryLocation'], 'docs/b');
    // B's timer fires: its flush waits behind PATCH#1.
    await vi.advanceTimersByTimeAsync(300);
    // Leaving takes B out of that flush and sends it detached.
    st().reset();
    expect(mockPatch).toHaveBeenCalledTimes(1);
    finishFirst({ mtime: 'M1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(mockPatch).toHaveBeenCalledTimes(2);
    expect(mockPatch).toHaveBeenLastCalledWith('slug', [{ path: ['devStoryLocation'], value: 'docs/b' }], { mtime: 'M1' });
  });

  it('#5 a reload sends the waiting form edit before reading the file', async () => {
    vi.useFakeTimers();
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M1', knownKeys: {} });
    mockPatch.mockResolvedValue({ mtime: 'M2' });
    mockRead.mockResolvedValue({ content: 'devStoryLocation: docs/x\n', mtime: 'M2', knownKeys: { devStoryLocation: 'docs/x' }, unknownKeys: {} });
    st().patchKey(['devStoryLocation'], 'docs/x');
    await st().load('slug');
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPatch.mock.invocationCallOrder[0]).toBeLessThan(mockRead.mock.invocationCallOrder[0]);
    expect(st().knownKeys.devStoryLocation).toBe('docs/x');
    expect(st().isSaving).toBe(false);
  });

  it('#15 an edit during a slow save waits for it and carries the mtime it produced', async () => {
    vi.useFakeTimers();
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M1', knownKeys: {} });
    let finishFirst!: (v: { mtime: string }) => void;
    mockPatch
      .mockImplementationOnce(() => new Promise((r) => { finishFirst = r; }))
      .mockResolvedValueOnce({ mtime: 'M3' });
    st().patchKey(['slashPrefix'], 'A');
    await vi.advanceTimersByTimeAsync(300);
    st().patchKey(['devStoryLocation'], 'B');
    await vi.advanceTimersByTimeAsync(300);
    expect(mockPatch).toHaveBeenCalledTimes(1);
    finishFirst({ mtime: 'M2' });
    await vi.advanceTimersByTimeAsync(0);
    expect(mockPatch).toHaveBeenCalledTimes(2);
    expect(mockPatch.mock.calls[1][2]).toEqual({ mtime: 'M2' });
    expect(st().staleConflict).toBeUndefined();
    expect(st().mtime).toBe('M3');
    expect(st().isSaving).toBe(false);
  });

  it('#17 "discard & switch" drops the waiting form edit and shows the file again', async () => {
    vi.useFakeTimers();
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M1', knownKeys: {} });
    mockRead.mockResolvedValue({ content: '', mtime: 'M1', knownKeys: {}, unknownKeys: {} });
    st().patchKey(['slashPrefix'], 'X');
    await st().enterRaw({ discardPending: true });
    await vi.advanceTimersByTimeAsync(300);
    expect(mockPatch).not.toHaveBeenCalled();
    expect(st().knownKeys.slashPrefix).toBeUndefined();
    expect(st().mode).toBe('raw');
  });

  it('#4 a failed form save keeps the error and shows the value on disk again', async () => {
    vi.useFakeTimers();
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M1', knownKeys: { slashPrefix: 'BMad' } });
    mockPatch.mockRejectedValue(new ApiError(422, 'HARNESS_PARSE_ERROR', 'broken yaml'));
    mockRead.mockResolvedValue({ content: 'slashPrefix: BMad\n', mtime: 'M1', knownKeys: { slashPrefix: 'BMad' }, unknownKeys: {} });
    st().patchKey(['slashPrefix'], 'X');
    await vi.advanceTimersByTimeAsync(300);
    expect(st().error?.code).toBe('HARNESS_PARSE_ERROR');
    expect(st().knownKeys.slashPrefix).toBe('BMad');
    expect(st().isSaving).toBe(false);
  });
});

// RU-15.1 v2 #3 hole 2: on a coarse-mtime volume an external write in the same tick keeps the
// mtime, so the mtime alone let a save overwrite it — the store keeps the content version the
// server named and sends it beside the mtime, and an "overwrite" resends both halves.
describe('RU-15.1 v2 #3 — content version beside the mtime', () => {
  const store = () => useBmadCoreConfigStore.getState();

  it('RU-15.1 v2 #3: the version last read / written is sent with every form and raw save', async () => {
    vi.useFakeTimers();
    mockRead.mockResolvedValue({ content: 'slashPrefix: BMad\n', mtime: 'M1', version: 'V1', knownKeys: { slashPrefix: 'BMad' }, unknownKeys: {} });
    await store().load('slug');
    expect(store().version).toBe('V1');

    mockPatch.mockResolvedValue({ mtime: 'M2', version: 'V2' });
    store().patchKey(['slashPrefix'], 'X');
    await vi.advanceTimersByTimeAsync(300);
    expect(mockPatch).toHaveBeenLastCalledWith('slug', [{ path: ['slashPrefix'], value: 'X' }], { mtime: 'M1', version: 'V1' });
    expect(store().version).toBe('V2');

    // The next write carries the generation the previous one produced.
    mockWriteRaw.mockResolvedValue({ mtime: 'M3', version: 'V3' });
    mockRead.mockResolvedValue({ content: 'slashPrefix: Y\n', mtime: 'M3', version: 'V3', knownKeys: { slashPrefix: 'Y' }, unknownKeys: {} });
    await store().writeRaw('slashPrefix: Y\n');
    expect(mockWriteRaw).toHaveBeenLastCalledWith('slug', 'slashPrefix: Y\n', { mtime: 'M2', version: 'V2' });
    expect(store().version).toBe('V3');
  });

  it('RU-15.1 v2 #3: a conflict keeps the version on disk and "overwrite" resends it with the mtime', async () => {
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M1', version: 'V1', knownKeys: {} });
    mockWriteRaw.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: 'M1', currentVersion: 'V9' }));
    await store().writeRaw('slashPrefix: mine\n');
    expect(store().staleConflict).toMatchObject({ currentMtime: 'M1', currentVersion: 'V9', pendingRaw: 'slashPrefix: mine\n' });

    mockWriteRaw.mockResolvedValueOnce({ mtime: 'M10', version: 'V10' });
    mockRead.mockResolvedValue({ content: 'slashPrefix: mine\n', mtime: 'M10', version: 'V10', knownKeys: {}, unknownKeys: {} });
    await store().resolveStale('overwrite');
    expect(mockWriteRaw).toHaveBeenLastCalledWith('slug', 'slashPrefix: mine\n', { mtime: 'M1', version: 'V9' });
    expect(store().version).toBe('V10');

    // A form conflict too.
    useBmadCoreConfigStore.setState({
      staleConflict: { currentMtime: 'M10', currentVersion: 'V11', pendingOps: [{ path: ['slashPrefix'], value: 'Z' }] },
    });
    mockPatch.mockResolvedValueOnce({ mtime: 'M12', version: 'V12' });
    // A landed form overwrite re-reads the file (RU-11.2 v2 #30).
    mockRead.mockResolvedValue({ content: 'slashPrefix: Z\n', mtime: 'M12', version: 'V12', knownKeys: { slashPrefix: 'Z' }, unknownKeys: {} });
    await store().resolveStale('overwrite');
    expect(mockPatch).toHaveBeenLastCalledWith('slug', [{ path: ['slashPrefix'], value: 'Z' }], { mtime: 'M10', version: 'V11' });
    expect(store().version).toBe('V12');
  });
});

// RU-11.2 v2 verify6 (Story 65.6 G-source): #29 the confirm modal holds the waiting edit,
// #30 "overwrite" ends like any save, #31 a Raw draft equal to the file is no edit.
describe('RU-11.2 v2 #29–#31', () => {
  const st = () => useBmadCoreConfigStore.getState();

  it('#29 a held edit is not sent while the modal is open, and "discard & switch" drops it', async () => {
    vi.useFakeTimers();
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M1', knownKeys: { slashPrefix: 'BMad' } });
    mockRead.mockResolvedValue({ content: 'slashPrefix: BMad\n', mtime: 'M1', knownKeys: { slashPrefix: 'BMad' }, unknownKeys: {} });
    st().patchKey(['slashPrefix'], 'Pending');
    expect(st().holdPending()).toBe(true);
    // The user reads the modal for a second — the debounce must not save behind it.
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockPatch).not.toHaveBeenCalled();
    expect(st().isSaving).toBe(true); // still unsaved — the leave-page probe sees it
    await st().enterRaw({ discardPending: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockPatch).not.toHaveBeenCalled();
    expect(st().mode).toBe('raw');
    expect(st().knownKeys.slashPrefix).toBe('BMad');
  });

  it('#29 "cancel" releases the held edit and saves it once', async () => {
    vi.useFakeTimers();
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M1', knownKeys: {} });
    mockPatch.mockResolvedValue({ mtime: 'M2' });
    st().patchKey(['slashPrefix'], 'Kept');
    expect(st().holdPending()).toBe(true);
    // An edit arriving during the hold joins it instead of restarting the timer.
    st().patchKey(['devStoryLocation'], 'docs/kept');
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockPatch).not.toHaveBeenCalled();
    await st().releasePending();
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPatch).toHaveBeenCalledWith('slug', [
      { path: ['slashPrefix'], value: 'Kept' },
      { path: ['devStoryLocation'], value: 'docs/kept' },
    ], { mtime: 'M1' });
    expect(st().isSaving).toBe(false);
  });

  it('#29 with only a write on the wire there is nothing to hold (no modal)', async () => {
    vi.useFakeTimers();
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M1', knownKeys: {} });
    let finish!: (v: unknown) => void;
    mockPatch.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
    st().patchKey(['slashPrefix'], 'Sent');
    await vi.advanceTimersByTimeAsync(300);
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(st().isSaving).toBe(true);
    expect(st().holdPending()).toBe(false);
    finish({ mtime: 'M2' });
    await vi.advanceTimersByTimeAsync(0);
  });

  it('#29 leaving the panel with the modal open still sends the held edit', async () => {
    vi.useFakeTimers();
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M1', knownKeys: {} });
    mockPatch.mockResolvedValue({ mtime: 'M2' });
    st().patchKey(['slashPrefix'], 'Held');
    st().holdPending();
    st().reset();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockPatch).toHaveBeenCalledWith('slug', [{ path: ['slashPrefix'], value: 'Held' }], { mtime: 'M1' });
    // The hold ended with the panel — the next panel's edits debounce as usual.
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', mtime: 'M2', knownKeys: {} });
    st().patchKey(['slashPrefix'], 'Next');
    await vi.advanceTimersByTimeAsync(300);
    expect(mockPatch).toHaveBeenCalledTimes(2);
  });

  it('#30 (a) an overwrite refused for another reason shows the error and the value on disk', async () => {
    useBmadCoreConfigStore.setState({
      projectSlug: 'slug', mtime: 'M1', knownKeys: { slashPrefix: 'Edit422' },
      staleConflict: { currentMtime: 'M9', pendingOps: [{ path: ['slashPrefix'], value: 'Edit422' }] },
    });
    mockPatch.mockRejectedValueOnce(new ApiError(422, 'HARNESS_PARSE_ERROR', 'broken yaml'));
    mockRead.mockResolvedValue({ content: 'slashPrefix: LeaveSave\n', mtime: 'M9', knownKeys: { slashPrefix: 'LeaveSave' }, unknownKeys: {} });
    await st().resolveStale('overwrite');
    expect(st().error?.code).toBe('HARNESS_PARSE_ERROR');
    expect(st().knownKeys.slashPrefix).toBe('LeaveSave');
    expect(st().staleConflict).toBeUndefined();
  });

  it('#30 (b) an overwrite that meets another outside change asks again with the new generation', async () => {
    useBmadCoreConfigStore.setState({
      projectSlug: 'slug', mtime: 'M1', knownKeys: {},
      staleConflict: { currentMtime: 'M9', currentVersion: 'V9', pendingOps: [{ path: ['slashPrefix'], value: 'Mine' }] },
    });
    mockPatch.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: 'M10', currentVersion: 'V10' }));
    await st().resolveStale('overwrite');
    expect(st().staleConflict).toEqual({ currentMtime: 'M10', currentVersion: 'V10', pendingOps: [{ path: ['slashPrefix'], value: 'Mine' }] });
    expect(st().error).toBeUndefined();

    // Same for a Raw overwrite.
    useBmadCoreConfigStore.setState({ staleConflict: { currentMtime: 'M10', pendingRaw: 'slashPrefix: raw\n' } });
    mockWriteRaw.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: 'M11' }));
    await st().resolveStale('overwrite');
    expect(st().staleConflict).toEqual({ currentMtime: 'M11', pendingRaw: 'slashPrefix: raw\n' });
  });

  it('#30 (c) a form overwrite that lands re-reads the file: outside keys, my key, no banner', async () => {
    useBmadCoreConfigStore.setState({
      projectSlug: 'slug', mtime: 'M1', externalChangePending: true,
      knownKeys: { slashPrefix: 'Mine', devStoryLocation: 'docs/old' },
      staleConflict: { currentMtime: 'M9', pendingOps: [{ path: ['slashPrefix'], value: 'Mine' }] },
    });
    mockPatch.mockResolvedValueOnce({ mtime: 'M10' });
    mockRead.mockResolvedValue({
      content: 'slashPrefix: Mine\ndevStoryLocation: docs/outside\n', mtime: 'M10',
      knownKeys: { slashPrefix: 'Mine', devStoryLocation: 'docs/outside' }, unknownKeys: {},
    });
    await st().resolveStale('overwrite');
    expect(mockRead).toHaveBeenCalledWith('slug');
    expect(st().knownKeys).toEqual({ slashPrefix: 'Mine', devStoryLocation: 'docs/outside' });
    expect(st().externalChangePending).toBe(false);
    expect(st().mtime).toBe('M10');
  });

  it('#31 a Raw draft typed back to the file as read is no draft', async () => {
    const { hasUnsavedEdits } = await import('../../utils/unsavedEdits');
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', rawContent: 'slashPrefix: BMad\n', mode: 'raw' });
    st().setDirtyRawDraft('slashPrefix: BMadx\n');
    expect(st().dirtyRawDraft).toBe('slashPrefix: BMadx\n');
    expect(hasUnsavedEdits()).toBe(true);
    st().setDirtyRawDraft('slashPrefix: BMad\n'); // undo
    expect(st().dirtyRawDraft).toBeUndefined();
    expect(hasUnsavedEdits()).toBe(false);
  });

  it('#31 a CRLF file typed back through the Raw editor is no draft', async () => {
    const { hasUnsavedEdits } = await import('../../utils/unsavedEdits');
    const { EditorState } = await import('@codemirror/state');
    const file = 'slashPrefix: BMad\r\ndevStoryLocation: docs/stories\r\n';
    useBmadCoreConfigStore.setState({ projectSlug: 'slug', rawContent: file, mode: 'raw' });
    // What the editor hands back after one character typed and undone — its doc joined by "\n".
    const typed = EditorState.create({ doc: file }).update({ changes: { from: 17, insert: 'x' } }).state;
    const undone = typed.update({ changes: { from: 17, to: 18 } }).state;
    st().setDirtyRawDraft(typed.doc.toString());
    expect(st().dirtyRawDraft).toBe('slashPrefix: BMadx\ndevStoryLocation: docs/stories\n');
    expect(hasUnsavedEdits()).toBe(true);
    st().setDirtyRawDraft(undone.doc.toString());
    expect(st().dirtyRawDraft).toBeUndefined();
    expect(hasUnsavedEdits()).toBe(false);
  });
});
