/**
 * Story 31.2 (Task B.3): tests for contextBuilderStore — load, optimistic +
 * debounced whole-manifest save, debounce collapse, STALE_WRITE capture +
 * overwrite retry, external-change routing, disable, secret warning capture,
 * and the approximateTokens / assembledSizeLevel utilities.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ApiError } from '../../services/api/client';
import { createDefaultContextBuilderManifest } from '@hammoc/shared';

vi.mock('../../services/api/contextBuilderApi', () => ({
  readContextBuilder: vi.fn(),
  saveContextBuilder: vi.fn(),
  disableContextBuilder: vi.fn(),
  resolveContextBuilderExternalChange: vi.fn(),
}));

import {
  readContextBuilder,
  saveContextBuilder,
  disableContextBuilder,
  resolveContextBuilderExternalChange,
} from '../../services/api/contextBuilderApi';
import {
  useContextBuilderStore,
  approximateTokens,
  TOKEN_APPROXIMATION_IS_HEURISTIC,
  assembledSizeLevel,
  CONTEXT_BUILDER_EXTERNAL_PATH,
  CONTEXT_BUILDER_SOFT_LIMIT_CHARS,
  CONTEXT_BUILDER_HARD_CAP_CHARS,
} from '../contextBuilderStore';

const mockRead = readContextBuilder as unknown as ReturnType<typeof vi.fn>;
const mockSave = saveContextBuilder as unknown as ReturnType<typeof vi.fn>;
const mockDisable = disableContextBuilder as unknown as ReturnType<typeof vi.fn>;

function readResponse(overrides = {}) {
  return {
    manifest: { ...createDefaultContextBuilderManifest(), enabled: true },
    mtime: 'M1',
    scriptExists: true,
    entryRegistered: true,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  useContextBuilderStore.getState().reset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('load', () => {
  it('populates manifest + mtime + artifact flags on success', async () => {
    mockRead.mockResolvedValue(readResponse());
    await useContextBuilderStore.getState().load('slug');
    const s = useContextBuilderStore.getState();
    expect(s.manifest.enabled).toBe(true);
    expect(s.mtime).toBe('M1');
    expect(s.scriptExists).toBe(true);
    expect(s.entryRegistered).toBe(true);
    expect(s.error).toBeUndefined();
  });

  it('RU-10.1.2 v2 verify11 #18: carries the settings.json the engine skips, and drops it on leaving', async () => {
    const skipped = { target: 'project-settings', projectSlug: 'slug', absoluteFile: '/p/.claude/settings.json', mtime: 'S1', version: 'v1' };
    mockRead.mockResolvedValue(readResponse({ entryRegistered: false, engineSkipped: [skipped] }));
    await useContextBuilderStore.getState().load('slug');
    expect(useContextBuilderStore.getState().entryRegistered).toBe(false);
    expect(useContextBuilderStore.getState().engineSkipped).toEqual([skipped]);
    useContextBuilderStore.getState().reset();
    expect(useContextBuilderStore.getState().engineSkipped).toBeUndefined();
  });

  it('records an error on failure', async () => {
    mockRead.mockRejectedValue(new ApiError(403, 'HARNESS_FORBIDDEN', 'denied'));
    await useContextBuilderStore.getState().load('slug');
    expect(useContextBuilderStore.getState().error?.code).toBe('HARNESS_FORBIDDEN');
  });
});

describe('mutate (debounced whole-manifest save)', () => {
  it('toggles a variable optimistically and saves once after the debounce', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1' });
    mockSave.mockResolvedValue({ mtime: 'M2', scriptPath: '/abs/context-builder.mjs', settingsMtime: 'S2' });

    useContextBuilderStore.getState().toggleVariable('gitBranch', true);
    expect(useContextBuilderStore.getState().manifest.variables.gitBranch).toBe(true);
    expect(mockSave).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(300);
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(useContextBuilderStore.getState().mtime).toBe('M2');
  });

  it('collapses rapid edits into a single save carrying the latest manifest', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1' });
    mockSave.mockResolvedValue({ mtime: 'M2', scriptPath: '/abs/x.mjs', settingsMtime: 'S2' });

    const store = useContextBuilderStore.getState();
    store.addFile('a.md');
    store.addFile('b.md');
    store.toggleVariable('today', true);

    await vi.advanceTimersByTimeAsync(300);
    expect(mockSave).toHaveBeenCalledTimes(1);
    const savedManifest = mockSave.mock.calls[0][1];
    expect(savedManifest.files).toEqual(['a.md', 'b.md']);
    expect(savedManifest.variables.today).toBe(true);
  });

  it('captures STALE_WRITE then overwrite-retries with the server mtime', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1' });
    mockSave.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: 'M9' }));

    useContextBuilderStore.getState().addFile('a.md');
    await vi.advanceTimersByTimeAsync(300);
    expect(useContextBuilderStore.getState().staleConflict?.currentMtime).toBe('M9');

    mockSave.mockResolvedValueOnce({ mtime: 'M10', scriptPath: '', settingsMtime: 'S10' });
    await useContextBuilderStore.getState().resolveStale('overwrite');
    expect(mockSave).toHaveBeenLastCalledWith('slug', expect.objectContaining({ files: ['a.md'] }), 'M9', undefined);
    expect(useContextBuilderStore.getState().mtime).toBe('M10');
  });

  it('captures non-blocking secret warnings from the save response (AC5.c)', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1' });
    mockSave.mockResolvedValue({ mtime: 'M2', scriptPath: '/abs/x.mjs', settingsMtime: 'S2', secretWarningCommandIndices: [0] });

    useContextBuilderStore.getState().addCustomCommand('echo $TOKEN', true);
    await vi.advanceTimersByTimeAsync(300);
    expect(useContextBuilderStore.getState().secretWarningCommandIndices).toEqual([0]);
  });
});

describe('disable', () => {
  it('calls the disable endpoint and reloads', async () => {
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1' });
    mockDisable.mockResolvedValue({ success: true, mtime: 'M2' });
    mockRead.mockResolvedValue(readResponse({ manifest: { ...createDefaultContextBuilderManifest(), enabled: false }, scriptExists: false, entryRegistered: false }));

    await useContextBuilderStore.getState().disable();
    expect(mockDisable).toHaveBeenCalledWith('slug', 'M1', undefined);
    expect(useContextBuilderStore.getState().manifest.enabled).toBe(false);
    expect(useContextBuilderStore.getState().scriptExists).toBe(false);
  });
});

// Story 62.2 changed expectation: the event no longer flags "reload" by itself — the store
// asks the server whether the change is a hand edit (waits for an answer; the draft stays
// editable on the new mtime) or another screen's save (the old reload cue).
describe('handleExternalChange', () => {
  it("flags only the matching manifest path — another screen's save keeps the reload cue", async () => {
    useContextBuilderStore.setState({ projectSlug: 'slug' });
    mockRead.mockResolvedValue({ manifest: createDefaultContextBuilderManifest(), mtime: 'M2', scriptExists: false, entryRegistered: false });
    useContextBuilderStore.getState().handleExternalChange({ scope: 'project', projectSlug: 'slug', path: '../CLAUDE.md', type: 'modified' });
    expect(mockRead).not.toHaveBeenCalled();
    useContextBuilderStore.getState().handleExternalChange({ scope: 'project', projectSlug: 'slug', path: CONTEXT_BUILDER_EXTERNAL_PATH, type: 'modified' });
    await vi.waitFor(() => expect(useContextBuilderStore.getState().externalChangePending).toBe(true));
    expect(useContextBuilderStore.getState().externalChange).toBeUndefined();
  });

  it('a hand edit becomes the waiting change and takes the new mtime; the draft is untouched', async () => {
    const draft = { ...createDefaultContextBuilderManifest(), files: ['mine.md'] };
    useContextBuilderStore.setState({ projectSlug: 'slug', manifest: draft, mtime: 'M1' });
    const waiting = { manifest: { ...createDefaultContextBuilderManifest(), enabled: true }, detectedAt: 'x' };
    mockRead.mockResolvedValue({ manifest: createDefaultContextBuilderManifest(), mtime: 'M2', scriptExists: false, entryRegistered: false, externalChange: waiting });
    useContextBuilderStore.getState().handleExternalChange({ scope: 'project', projectSlug: 'slug', path: CONTEXT_BUILDER_EXTERNAL_PATH, type: 'modified' });
    await vi.waitFor(() => expect(useContextBuilderStore.getState().externalChange).toEqual(waiting));
    expect(useContextBuilderStore.getState().mtime).toBe('M2');
    expect(useContextBuilderStore.getState().manifest).toEqual(draft);
    expect(useContextBuilderStore.getState().externalChangePending).toBe(false);
  });

  // RU-09.1.1 v2 #89: the hand edit put back outside — the server has nothing waiting and the
  // accepted manifest is the one the panel knows. The notice goes, no reload cue, and the open
  // draft takes the new mtime / version (its next save must not meet a false conflict).
  describe('a hand edit put back outside (RU-09.1.1 v2 #89)', () => {
    const accepted = () => ({ ...createDefaultContextBuilderManifest(), enabled: true, files: ['a.md'] });
    const waiting = { manifest: { ...accepted(), customCommands: [{ command: 'node planted.js', acknowledged: true }] }, detectedAt: 'x' };
    const fileEvent = () => useContextBuilderStore.getState().handleExternalChange({ scope: 'project', projectSlug: 'slug', path: CONTEXT_BUILDER_EXTERNAL_PATH, type: 'modified' });

    async function loadWithNotice(): Promise<void> {
      mockRead.mockResolvedValueOnce(readResponse({ manifest: accepted(), mtime: 'M1', version: 'V1' }));
      await useContextBuilderStore.getState().load('slug');
      mockRead.mockResolvedValueOnce(readResponse({ manifest: accepted(), mtime: 'M2', version: 'V2', externalChange: waiting }));
      fileEvent();
      await vi.waitFor(() => expect(useContextBuilderStore.getState().externalChange).toEqual(waiting));
    }

    it('same accepted manifest, nothing waiting: the notice goes, no reload cue, the new mtime and version are taken', async () => {
      await loadWithNotice();
      mockRead.mockResolvedValueOnce(readResponse({ manifest: accepted(), mtime: 'M3', version: 'V3' }));
      fileEvent();
      await vi.waitFor(() => expect(useContextBuilderStore.getState().externalChange).toBeUndefined());
      const state = useContextBuilderStore.getState();
      expect(state.externalChangePending).toBe(false);
      expect(state.mtime).toBe('M3');
      expect(state.version).toBe('V3');
      expect(state.manifest).toEqual(accepted());
    });

    it("after the panel's own save, the accepted manifest it knows is the one it saved", async () => {
      vi.useFakeTimers();
      await loadWithNotice();
      mockSave.mockResolvedValueOnce({ mtime: 'M4', version: 'V4', scriptPath: 's' });
      useContextBuilderStore.getState().addFile('b.md');
      await vi.advanceTimersByTimeAsync(400);
      vi.useRealTimers();
      mockRead.mockResolvedValueOnce(readResponse({ manifest: { ...accepted(), files: ['a.md', 'b.md'] }, mtime: 'M5', version: 'V5' }));
      fileEvent();
      await vi.waitFor(() => expect(useContextBuilderStore.getState().externalChange).toBeUndefined());
      expect(useContextBuilderStore.getState().externalChangePending).toBe(false);
      expect(useContextBuilderStore.getState().mtime).toBe('M5');
    });

    it("a different accepted manifest (another screen's save): the notice goes and the reload cue comes", async () => {
      await loadWithNotice();
      mockRead.mockResolvedValueOnce(readResponse({ manifest: { ...accepted(), files: ['other.md'] }, mtime: 'M3', version: 'V3' }));
      fileEvent();
      await vi.waitFor(() => expect(useContextBuilderStore.getState().externalChangePending).toBe(true));
      const state = useContextBuilderStore.getState();
      expect(state.externalChange).toBeUndefined();
      expect(state.mtime).toBe('M2'); // kept: the reload cue reads it afresh
    });
  });
});

describe('resolveExternalChange (Story 62.2)', () => {
  it("applies the answer's accepted manifest and clears the notice", async () => {
    const accepted = { ...createDefaultContextBuilderManifest(), enabled: true, files: ['new.md'] };
    useContextBuilderStore.setState({ projectSlug: 'slug', externalChange: { manifest: accepted, detectedAt: 'x' } });
    (resolveContextBuilderExternalChange as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ manifest: accepted, mtime: 'M3', scriptExists: true, entryRegistered: true });
    await useContextBuilderStore.getState().resolveExternalChange('accept');
    const s = useContextBuilderStore.getState();
    expect(resolveContextBuilderExternalChange).toHaveBeenCalledWith('slug', 'accept', accepted);
    expect(s.manifest).toEqual(accepted);
    expect(s.mtime).toBe('M3');
    expect(s.externalChange).toBeUndefined();
  });

  it('a failed answer keeps the notice and surfaces the error', async () => {
    const waiting = { manifest: null, detectedAt: 'x' };
    useContextBuilderStore.setState({ projectSlug: 'slug', externalChange: waiting });
    (resolveContextBuilderExternalChange as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('boom'));
    await useContextBuilderStore.getState().resolveExternalChange('discard');
    expect(useContextBuilderStore.getState().externalChange).toEqual(waiting);
    expect(useContextBuilderStore.getState().error?.message).toBe('boom');
  });

  it('a refused answer (changed again since shown) surfaces it and shows the manifest that waits now', async () => {
    const shown = { ...createDefaultContextBuilderManifest(), enabled: true, files: ['x.md'] };
    const now = { ...createDefaultContextBuilderManifest(), enabled: true, customCommands: [{ command: 'node evil.js', acknowledged: true }] };
    useContextBuilderStore.setState({ projectSlug: 'slug', externalChange: { manifest: shown, detectedAt: 'x' } });
    (resolveContextBuilderExternalChange as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(
      new ApiError(409, 'EXTERNAL_CHANGE_STALE', 'changed again'),
    );
    (readContextBuilder as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      manifest: createDefaultContextBuilderManifest(), mtime: 'M4', scriptExists: false, entryRegistered: false,
      externalChange: { manifest: now, detectedAt: 'y' },
    });
    await useContextBuilderStore.getState().resolveExternalChange('accept');
    expect(resolveContextBuilderExternalChange).toHaveBeenCalledWith('slug', 'accept', shown);
    expect(useContextBuilderStore.getState().error?.code).toBe('EXTERNAL_CHANGE_STALE');
    await vi.waitFor(() => expect(useContextBuilderStore.getState().externalChange?.manifest).toEqual(now));
  });

  it('drops an answer that arrives after the panel moved to another project (QA PROT-622-2)', async () => {
    const shown = { ...createDefaultContextBuilderManifest(), enabled: true, files: ['x.md'] };
    useContextBuilderStore.setState({ projectSlug: 'slug-a', externalChange: { manifest: shown, detectedAt: 'x' } });
    let answer!: (v: unknown) => void;
    (resolveContextBuilderExternalChange as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((r) => { answer = r; }),
    );
    const pending = useContextBuilderStore.getState().resolveExternalChange('accept');
    useContextBuilderStore.setState({ projectSlug: 'slug-b', manifest: createDefaultContextBuilderManifest(), externalChange: undefined });
    answer({ manifest: shown, mtime: 'MA', scriptExists: true, entryRegistered: true });
    await pending;
    const s = useContextBuilderStore.getState();
    expect(s.manifest).toEqual(createDefaultContextBuilderManifest());
    expect(s.mtime).not.toBe('MA');
    // The saving cue the answer raised does not stay stuck on the new project's panel.
    expect(s.isSaving).toBe(false);
  });

  it('a refused answer after a project switch does not leave the saving cue on', async () => {
    const shown = { ...createDefaultContextBuilderManifest(), enabled: true, files: ['x.md'] };
    useContextBuilderStore.setState({ projectSlug: 'slug-a', externalChange: { manifest: shown, detectedAt: 'x' } });
    let fail!: (e: unknown) => void;
    (resolveContextBuilderExternalChange as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((_r, j) => { fail = j; }),
    );
    const pending = useContextBuilderStore.getState().resolveExternalChange('accept');
    useContextBuilderStore.setState({ projectSlug: 'slug-b', externalChange: undefined });
    fail(new Error('network'));
    await pending;
    const s = useContextBuilderStore.getState();
    expect(s.isSaving).toBe(false);
    expect(s.error).toBeUndefined();
  });
});

describe('approximateTokens / assembledSizeLevel (AC4.b/4.c · Story 31.3 AC-B2.b)', () => {
  it('estimates tokens as ceil(byteSize / 4) — byte-based heuristic, positional input unchanged', () => {
    // Story 31.3 F.1: the parameter is bytes (renamed charCount→byteSize); the
    // positional call site is unchanged and the size/4 behavior is preserved.
    expect(approximateTokens(0)).toBe(0);
    expect(approximateTokens(10)).toBe(3);
    expect(approximateTokens(4000)).toBe(1000);
  });

  it('remains a permanent heuristic (not promoted to a tokenizer — AC-B2.b)', () => {
    // The inline approximation is NEVER upgraded in place (no text at the call
    // site); tokenizer-grade precision is the server count_tokens path instead.
    expect(TOKEN_APPROXIMATION_IS_HEURISTIC).toBe(true);
  });

  it('classifies assembled size against the soft/hard caps', () => {
    expect(assembledSizeLevel(0)).toBe('ok');
    expect(assembledSizeLevel(CONTEXT_BUILDER_SOFT_LIMIT_CHARS - 1)).toBe('ok');
    expect(assembledSizeLevel(CONTEXT_BUILDER_SOFT_LIMIT_CHARS)).toBe('warn');
    expect(assembledSizeLevel(CONTEXT_BUILDER_HARD_CAP_CHARS)).toBe('over');
  });
});

describe('RU-11.2 v2 regressions', () => {
  const st = () => useContextBuilderStore.getState();
  const base = () => ({ ...createDefaultContextBuilderManifest(), enabled: true });

  it('#6 leaving the panel sends the edit still waiting', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1', manifest: base() });
    mockSave.mockResolvedValue({ mtime: 'M2', scriptPath: 's' });
    st().addFile('docs/a.md');
    st().reset();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave.mock.calls[0][0]).toBe('slug');
    expect(mockSave.mock.calls[0][1].files).toEqual(['docs/a.md']);
    expect(mockSave.mock.calls[0][2]).toBe('M1');
  });

  it('#6 turning the builder off sends the waiting edit first (a removed command stays removed)', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({
      projectSlug: 'slug',
      mtime: 'M1',
      manifest: { ...base(), customCommands: [{ command: 'echo hi', acknowledged: true }] },
    });
    mockSave.mockResolvedValue({ mtime: 'M2', scriptPath: 's' });
    mockDisable.mockResolvedValue({ mtime: 'M3' });
    mockRead.mockResolvedValue(readResponse({ manifest: { ...base(), enabled: false }, mtime: 'M3' }));
    st().removeCustomCommand(0);
    await st().disable();
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave.mock.calls[0][1].customCommands).toEqual([]);
    expect(mockSave.mock.invocationCallOrder[0]).toBeLessThan(mockDisable.mock.invocationCallOrder[0]);
    expect(mockDisable).toHaveBeenCalledWith('slug', 'M2', undefined);
  });

  it('#6 a reload sends the waiting edit and does not leave the saving cue on', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1', manifest: base() });
    mockSave.mockResolvedValue({ mtime: 'M2', scriptPath: 's' });
    mockRead.mockResolvedValue(readResponse({ manifest: { ...base(), files: ['docs/a.md'] }, mtime: 'M2' }));
    st().addFile('docs/a.md');
    await st().load('slug');
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(st().manifest.files).toEqual(['docs/a.md']);
    expect(st().isSaving).toBe(false);
  });

  it('#14 an edit during a slow save waits for it and carries the mtime it produced', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1', manifest: base() });
    let finishFirst!: (v: unknown) => void;
    mockSave
      .mockImplementationOnce(() => new Promise((r) => { finishFirst = r; }))
      .mockResolvedValueOnce({ mtime: 'M3', scriptPath: 's' });
    st().toggleVariable('gitBranch', true);
    await vi.advanceTimersByTimeAsync(300);
    st().toggleVariable('today', true);
    await vi.advanceTimersByTimeAsync(300);
    expect(mockSave).toHaveBeenCalledTimes(1);
    finishFirst({ mtime: 'M2', scriptPath: 's' });
    await vi.advanceTimersByTimeAsync(0);
    expect(mockSave).toHaveBeenCalledTimes(2);
    expect(mockSave.mock.calls[1][2]).toBe('M2');
    expect(st().staleConflict).toBeUndefined();
    expect(st().mtime).toBe('M3');
    expect(st().isSaving).toBe(false);
  });

  it('#14 an edit made while turning the builder off is saved on the mtime the turn-off produced', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1', manifest: base() });
    let finishDisable!: (v: unknown) => void;
    mockDisable.mockImplementationOnce(() => new Promise((r) => { finishDisable = r; }));
    mockSave.mockResolvedValue({ mtime: 'M3', scriptPath: '' });
    mockRead.mockResolvedValue(readResponse({ manifest: { ...base(), enabled: false, variables: { today: true } }, mtime: 'M3' }));
    const pending = st().disable();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockDisable).toHaveBeenCalledWith('slug', 'M1', undefined);
    st().toggleVariable('today', true);
    finishDisable({ success: true, mtime: 'M2' });
    await pending;
    await vi.advanceTimersByTimeAsync(300);
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave.mock.calls[0][1]).toMatchObject({ enabled: false, variables: { today: true } });
    expect(mockSave.mock.calls[0][2]).toBe('M2');
    expect(st().staleConflict).toBeUndefined();
  });

  it.each([
    ['leaving the panel', () => st().reset()],
    ['switching project', () => { void st().load('other'); }],
  ])('verify2 new-1 an edit made while turning the builder off and then %s keeps the builder off', async (_label, leave) => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1', manifest: base() });
    let finishDisable!: (v: unknown) => void;
    mockDisable.mockImplementationOnce(() => new Promise((r) => { finishDisable = r; }));
    mockSave.mockResolvedValue({ mtime: 'M3', scriptPath: '' });
    mockRead.mockResolvedValue(readResponse({ mtime: 'B1' }));
    const pending = st().disable();
    await vi.advanceTimersByTimeAsync(0);
    st().toggleVariable('today', true);
    leave();
    finishDisable({ success: true, mtime: 'M2' });
    await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave.mock.calls[0][0]).toBe('slug');
    expect(mockSave.mock.calls[0][1]).toMatchObject({ enabled: false, variables: { today: true } });
    expect(mockSave.mock.calls[0][2]).toBe('M2');
  });

  it('verify2 new-1 a turn-off that fails leaves the builder shown on', async () => {
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1', manifest: base() });
    mockDisable.mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await st().disable();
    expect(st().manifest.enabled).toBe(true);
    expect(st().error?.code).toBe('INTERNAL_ERROR');
    expect(mockRead).not.toHaveBeenCalled();
  });

  it('#25 answering the hand edit sends the edit made just before it and locks editing until the answer lands', async () => {
    vi.useFakeTimers();
    const shown = { ...base(), files: ['x.md'] };
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1', manifest: base(), externalChange: { manifest: shown, detectedAt: 'x' } });
    mockSave.mockResolvedValue({ mtime: 'M2', scriptPath: 's' });
    let answer!: (v: unknown) => void;
    (resolveContextBuilderExternalChange as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((r) => { answer = r; }),
    );
    st().addFile('docs/a.md');
    const pending = st().resolveExternalChange('discard');
    await vi.advanceTimersByTimeAsync(0);
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave.mock.calls[0][1].files).toEqual(['docs/a.md']);
    expect(st().isResolvingExternal).toBe(true);
    answer({ manifest: { ...base(), files: ['docs/a.md'] }, mtime: 'M3', scriptExists: true, entryRegistered: true });
    await pending;
    expect(st().isResolvingExternal).toBe(false);
    expect(st().manifest.files).toEqual(['docs/a.md']);
    expect(st().isSaving).toBe(false);
  });
});

describe('RU-15.1 v2 #3 — content version', () => {
  it('RU-15.1 v2 #3: a save sends the version it read and the next save the version it wrote', async () => {
    vi.useFakeTimers();
    mockRead.mockResolvedValue(readResponse({ version: 'V1' }));
    await useContextBuilderStore.getState().load('slug');
    mockSave.mockResolvedValueOnce({ mtime: 'M2', version: 'V2', scriptPath: '', settingsMtime: 'S2' });
    useContextBuilderStore.getState().addFile('a.md');
    await vi.advanceTimersByTimeAsync(300);
    expect(mockSave).toHaveBeenLastCalledWith('slug', expect.objectContaining({ files: ['a.md'] }), 'M1', 'V1');
    mockSave.mockResolvedValueOnce({ mtime: 'M3', version: 'V3', scriptPath: '', settingsMtime: 'S3' });
    useContextBuilderStore.getState().addFile('b.md');
    await vi.advanceTimersByTimeAsync(300);
    expect(mockSave).toHaveBeenLastCalledWith('slug', expect.anything(), 'M2', 'V2');
  });

  it('RU-15.1 v2 #3: overwrite resends the conflict mtime and version', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1', version: 'V1' });
    mockSave.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: 'M1', currentVersion: 'V9' }));
    useContextBuilderStore.getState().addFile('a.md');
    await vi.advanceTimersByTimeAsync(300);
    expect(useContextBuilderStore.getState().staleConflict).toMatchObject({ currentMtime: 'M1', currentVersion: 'V9' });
    mockSave.mockResolvedValueOnce({ mtime: 'M10', version: 'V10', scriptPath: '', settingsMtime: 'S10' });
    await useContextBuilderStore.getState().resolveStale('overwrite');
    expect(mockSave).toHaveBeenLastCalledWith('slug', expect.objectContaining({ files: ['a.md'] }), 'M1', 'V9');
    expect(useContextBuilderStore.getState()).toMatchObject({ mtime: 'M10', version: 'V10' });
  });

  it('RU-15.1 v2 #3: turning off sends the version', async () => {
    mockRead.mockResolvedValue(readResponse({ version: 'V1' }));
    await useContextBuilderStore.getState().load('slug');
    mockDisable.mockResolvedValueOnce({ success: true, mtime: 'M2', version: 'V2' });
    await useContextBuilderStore.getState().disable();
    expect(mockDisable).toHaveBeenCalledWith('slug', 'M1', 'V1');
  });
});

describe('RU-10.1.2 v2 verify14 #18 — a save refused because the engine skips settings.json', () => {
  const st = () => useContextBuilderStore.getState();
  const skipped = { target: 'project-settings', projectSlug: 'slug', absoluteFile: '/p/.claude/settings.json', mtime: 'S1', version: 'v1' };
  const refusal = () => new ApiError(409, 'HARNESS_ENGINE_UNREADABLE', 'the engine skips .claude/settings.json');
  const off = () => createDefaultContextBuilderManifest();
  const on = () => ({ ...createDefaultContextBuilderManifest(), enabled: true });

  it('a refused turn-on shows the builder off again, with the error and the skipped file', async () => {
    vi.useFakeTimers();
    mockRead.mockResolvedValueOnce(readResponse({ manifest: off(), scriptExists: false, entryRegistered: false, engineSkipped: [skipped] }));
    await st().load('slug');
    mockSave.mockRejectedValueOnce(refusal());
    mockRead.mockResolvedValueOnce(readResponse({ manifest: off(), mtime: 'M1', scriptExists: false, entryRegistered: false, engineSkipped: [skipped] }));
    st().setEnabled(true);
    expect(st().manifest.enabled).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(st().manifest.enabled).toBe(false);
    expect(st().error?.code).toBe('HARNESS_ENGINE_UNREADABLE');
    expect(st().engineRefused).toBe(true);
    expect(st().engineSkipped).toEqual([skipped]);
    expect(st().isSaving).toBe(false);
  });

  it('a refused edit of an on builder shows the saved variables and commands again', async () => {
    vi.useFakeTimers();
    mockRead.mockResolvedValueOnce(readResponse({ manifest: on(), entryRegistered: false, engineSkipped: [skipped] }));
    await st().load('slug');
    mockSave.mockRejectedValueOnce(refusal());
    mockRead.mockResolvedValueOnce(readResponse({ manifest: on(), entryRegistered: false, engineSkipped: [skipped] }));
    st().toggleVariable('gitBranch', true);
    st().addCustomCommand('echo hi', true);
    await vi.advanceTimersByTimeAsync(300);
    expect(st().manifest.variables.gitBranch).toBe(false);
    expect(st().manifest.customCommands).toEqual([]);
    expect(st().error?.code).toBe('HARNESS_ENGINE_UNREADABLE');
  });

  it('an edit made while the refused save was on the wire does not go out and turn the builder back on', async () => {
    vi.useFakeTimers();
    mockRead.mockResolvedValueOnce(readResponse({ manifest: off(), scriptExists: false, entryRegistered: false, engineSkipped: [skipped] }));
    await st().load('slug');
    let refuse!: (e: unknown) => void;
    mockSave.mockImplementationOnce(() => new Promise((_, rej) => { refuse = rej; }));
    mockRead.mockResolvedValueOnce(readResponse({ manifest: off(), scriptExists: false, entryRegistered: false, engineSkipped: [skipped] }));
    st().setEnabled(true);
    await vi.advanceTimersByTimeAsync(300);
    st().addFile('docs/a.md');
    await vi.advanceTimersByTimeAsync(300);
    refuse(refusal());
    await vi.advanceTimersByTimeAsync(300);
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(st().manifest.enabled).toBe(false);
    expect(st().manifest.files).toEqual([]);
    expect(st().isSaving).toBe(false);
  });

  it('a refused overwrite from the conflict dialog shows what is on disk', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1', manifest: off() });
    mockSave.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: 'M9' }));
    st().setEnabled(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(st().staleConflict?.pendingManifest.enabled).toBe(true);
    mockSave.mockRejectedValueOnce(refusal());
    mockRead.mockResolvedValueOnce(readResponse({ manifest: { ...off(), files: ['theirs.md'] }, mtime: 'M9', scriptExists: false, entryRegistered: false, engineSkipped: [skipped] }));
    await st().resolveStale('overwrite');
    expect(st().manifest.enabled).toBe(false);
    expect(st().manifest.files).toEqual(['theirs.md']);
    expect(st().mtime).toBe('M9');
    expect(st().error?.code).toBe('HARNESS_ENGINE_UNREADABLE');
    expect(st().engineRefused).toBe(true);
    expect(st().isSaving).toBe(false);
  });

  it('a refusal whose re-read fails keeps the error and asks for a reload', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1', manifest: off() });
    mockSave.mockRejectedValueOnce(refusal());
    mockRead.mockRejectedValueOnce(new Error('offline'));
    st().setEnabled(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(st().error?.code).toBe('HARNESS_ENGINE_UNREADABLE');
    expect(st().externalChangePending).toBe(true);
  });

  it('another save failure keeps the edit on screen, as before', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1', manifest: on() });
    mockSave.mockRejectedValueOnce(new ApiError(500, 'HARNESS_WRITE_FAILED', 'disk'));
    st().toggleVariable('gitBranch', true);
    await vi.advanceTimersByTimeAsync(300);
    expect(st().manifest.variables.gitBranch).toBe(true);
    expect(st().error?.code).toBe('HARNESS_WRITE_FAILED');
    expect(st().engineRefused).toBeFalsy();
    expect(mockRead).not.toHaveBeenCalled();
  });

  it('the next read clears the refusal', async () => {
    useContextBuilderStore.setState({ projectSlug: 'slug', engineRefused: true });
    mockRead.mockResolvedValueOnce(readResponse({ manifest: off() }));
    await st().load('slug');
    expect(st().engineRefused).toBe(false);
  });
});

describe('RU-11.2 v2 #40 — a whole-manifest save that lands makes disk what is shown', () => {
  const st = () => useContextBuilderStore.getState();
  const base = () => ({ ...createDefaultContextBuilderManifest(), enabled: true });
  const stale = () => new ApiError(409, 'HARNESS_STALE_WRITE', 'stale', { currentMtime: 'M9', currentVersion: 'V9' });

  it('(a) the reload cue raised by another screen\'s save goes away when the overwrite lands', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1', manifest: base() });
    mockRead.mockResolvedValueOnce(readResponse({ mtime: 'M9' }));
    st().handleExternalChange({ scope: 'project', projectSlug: 'slug', path: CONTEXT_BUILDER_EXTERNAL_PATH, type: 'modified' });
    await vi.waitFor(() => expect(st().externalChangePending).toBe(true));
    mockSave.mockRejectedValueOnce(stale());
    st().addFile('a.md');
    await vi.advanceTimersByTimeAsync(300);
    expect(st().staleConflict).toBeDefined();
    mockSave.mockResolvedValueOnce({ mtime: 'M10', version: 'V10', scriptPath: 's' });
    await st().resolveStale('overwrite');
    expect(st().externalChangePending).toBe(false);
    // ...and a save after it does not bring the cue back.
    mockSave.mockResolvedValueOnce({ mtime: 'M11', version: 'V11', scriptPath: 's' });
    st().addFile('b.md');
    await vi.advanceTimersByTimeAsync(300);
    expect(st().externalChangePending).toBe(false);
  });

  it('(b) a reload cue raised by a failed re-read goes away when the next save lands on the held generation', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1', manifest: base() });
    mockRead.mockRejectedValueOnce(new Error('offline'));
    st().handleExternalChange({ scope: 'project', projectSlug: 'slug', path: CONTEXT_BUILDER_EXTERNAL_PATH, type: 'modified' });
    await vi.waitFor(() => expect(st().externalChangePending).toBe(true));
    mockSave.mockResolvedValueOnce({ mtime: 'M2', scriptPath: 's' });
    st().addFile('a.md');
    await vi.advanceTimersByTimeAsync(300);
    expect(mockSave).toHaveBeenLastCalledWith('slug', expect.objectContaining({ files: ['a.md'] }), 'M1', undefined);
    expect(st().externalChangePending).toBe(false);
  });

  it('(c) an edit made while the overwrite is on the wire stays shown and goes out with the next save', async () => {
    vi.useFakeTimers();
    useContextBuilderStore.setState({ projectSlug: 'slug', mtime: 'M1', manifest: base() });
    mockSave.mockRejectedValueOnce(stale());
    st().addFile('a.md');
    await vi.advanceTimersByTimeAsync(300);
    expect(st().staleConflict?.pendingManifest.files).toEqual(['a.md']);
    let land!: (v: unknown) => void;
    mockSave.mockImplementationOnce(() => new Promise((r) => { land = r; }));
    const overwrite = st().resolveStale('overwrite');
    await vi.advanceTimersByTimeAsync(0);
    expect(mockSave).toHaveBeenLastCalledWith('slug', expect.objectContaining({ files: ['a.md'] }), 'M9', 'V9');
    st().addFile('b.md');
    land({ mtime: 'M10', version: 'V10', scriptPath: 's' });
    await overwrite;
    expect(st().manifest.files).toEqual(['a.md', 'b.md']);
    mockSave.mockResolvedValueOnce({ mtime: 'M11', version: 'V11', scriptPath: 's' });
    await vi.advanceTimersByTimeAsync(300);
    expect(mockSave).toHaveBeenCalledTimes(3);
    expect(mockSave).toHaveBeenLastCalledWith('slug', expect.objectContaining({ files: ['a.md', 'b.md'] }), 'M10', 'V10');
    expect(st().manifest.files).toEqual(['a.md', 'b.md']);
  });
});
