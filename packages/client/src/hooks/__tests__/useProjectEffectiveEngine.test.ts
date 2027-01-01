/**
 * Story BS-38 — the dashboard loop's engine: the selector's available pick,
 * else the project's effective default engine as the SERVER computes it
 * (settings API `effectiveProvider`), kept current through the
 * `project:settings-changed` feed and the global default engine.
 */
import { renderHook, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { MethodologyEngineState } from '../../components/overview/MethodologyEngineSelect';

const handlers = new Map<string, (data: unknown) => void>();
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (event: string, fn: (data: unknown) => void) => handlers.set(event, fn),
    off: (event: string) => handlers.delete(event),
    emit: vi.fn(),
  }),
}));

const mockGetSettings = vi.fn();
vi.mock('../../services/api/projects', () => ({
  projectsApi: { getSettings: (...args: unknown[]) => mockGetSettings(...args) },
}));

// The status probes are not under test — loopEngineFor reads availability off the passed state.
vi.mock('../useCliStatus', () => ({ useCliStatus: () => ({ isAvailable: true, isLoading: false }) }));
vi.mock('../useCodexStatus', () => ({ useCodexStatus: () => ({ codexStatus: { cliInstalled: true, authenticated: true }, isLoading: false }) }));

import { useProjectEffectiveEngine, effectiveEngineOf } from '../useProjectEffectiveEngine';
import { useProjectSettingsRead } from '../useProjectSettingsRead';
import { methodologyLoopMaxOf } from '../useMethodologyLoopMax';
import { loopEngineFor } from '../../components/overview/MethodologyEngineSelect';
import { usePreferencesStore } from '../../stores/preferencesStore';

function state(overrides: Partial<MethodologyEngineState> = {}): MethodologyEngineState {
  return {
    choice: 'default',
    setChoice: vi.fn(),
    engine: undefined,
    degraded: false,
    claudeAvailable: true,
    codexAvailable: true,
    ...overrides,
  };
}

describe('useProjectEffectiveEngine', () => {
  beforeEach(() => {
    handlers.clear();
    mockGetSettings.mockReset();
  });

  it('reads the server-computed effectiveProvider and follows project:settings-changed for this project only', async () => {
    mockGetSettings.mockResolvedValue({ effectiveProvider: 'claude' });
    const { result } = renderHook(() => useProjectEffectiveEngine('p1'));
    expect(result.current.engine).toBeUndefined();
    await waitFor(() => expect(result.current.engine).toBe('claude'));

    act(() => handlers.get('project:settings-changed')?.({ projectSlug: 'other', settings: { effectiveProvider: 'codex' } }));
    expect(result.current.engine).toBe('claude');
    act(() => handlers.get('project:settings-changed')?.({ projectSlug: 'p1', settings: { effectiveProvider: 'codex' } }));
    expect(result.current.engine).toBe('codex');
  });

  it('refetches when the global default engine changes', async () => {
    mockGetSettings.mockResolvedValueOnce({ effectiveProvider: 'claude' }).mockResolvedValueOnce({ effectiveProvider: 'codex' });
    const { result } = renderHook(() => useProjectEffectiveEngine('p1'));
    await waitFor(() => expect(result.current.engine).toBe('claude'));

    act(() => {
      const prefs = usePreferencesStore.getState().preferences;
      usePreferencesStore.setState({ preferences: { ...prefs, defaultProvider: prefs.defaultProvider === 'codex' ? 'claude' : 'codex' } });
    });
    await waitFor(() => expect(result.current.engine).toBe('codex'));
    expect(mockGetSettings).toHaveBeenCalledTimes(2);
  });

  it('after a global default change the engine known before stands while it reads — a failed read leaves none (Story 66.1 keeps the rule)', async () => {
    mockGetSettings.mockResolvedValueOnce({ effectiveProvider: 'claude' });
    const { result } = renderHook(() => useProjectEffectiveEngine('p1'));
    await waitFor(() => expect(result.current.engine).toBe('claude'));

    let reject!: (e: Error) => void;
    mockGetSettings.mockReturnValueOnce(new Promise((_r, rj) => { reject = rj; }));
    act(() => {
      const prefs = usePreferencesStore.getState().preferences;
      usePreferencesStore.setState({ preferences: { ...prefs, defaultProvider: prefs.defaultProvider === 'codex' ? 'claude' : 'codex' } });
    });
    expect(result.current).toMatchObject({ engine: 'claude', failed: false });
    await act(async () => reject(new Error('down')));
    expect(result.current).toMatchObject({ engine: undefined, failed: true });

    // The retry reads again: "checking" while it is out, then the new default.
    let answer!: (v: unknown) => void;
    mockGetSettings.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    act(() => result.current.reload());
    expect(result.current).toMatchObject({ engine: undefined, failed: false });
    await act(async () => answer({ effectiveProvider: 'codex' }));
    expect(result.current).toMatchObject({ engine: 'codex', failed: false });
  });

  it('a read still out when the global default changes is dropped — its engine was the old default', async () => {
    let first!: (v: unknown) => void;
    mockGetSettings.mockReturnValueOnce(new Promise((r) => { first = r; }));
    const { result } = renderHook(() => useProjectEffectiveEngine('p1'));
    let second!: (v: unknown) => void;
    mockGetSettings.mockReturnValueOnce(new Promise((r) => { second = r; }));
    act(() => {
      const prefs = usePreferencesStore.getState().preferences;
      usePreferencesStore.setState({ preferences: { ...prefs, defaultProvider: prefs.defaultProvider === 'codex' ? 'claude' : 'codex' } });
    });
    // The old read answers first: dropped, so the new default's read still lands.
    await act(async () => first({ effectiveProvider: 'claude' }));
    expect(result.current.engine).toBeUndefined();
    await act(async () => second({ effectiveProvider: 'codex' }));
    expect(result.current.engine).toBe('codex');
  });

  it('a settings push during the initial GET wins over the late GET answer (RU-08 v2 #15)', async () => {
    let answerGet!: (v: unknown) => void;
    mockGetSettings.mockReturnValue(new Promise((resolve) => { answerGet = resolve; }));
    const { result } = renderHook(() => useProjectEffectiveEngine('p1'));

    act(() => handlers.get('project:settings-changed')?.({ projectSlug: 'p1', settings: { effectiveProvider: 'codex' } }));
    expect(result.current.engine).toBe('codex');
    await act(async () => { answerGet({ effectiveProvider: 'claude' }); }); // read before the change
    expect(result.current.engine).toBe('codex');
  });

  it('reports a failed fetch instead of guessing an engine', async () => {
    mockGetSettings.mockRejectedValue(new Error('500'));
    const { result } = renderHook(() => useProjectEffectiveEngine('p1'));
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.engine).toBeUndefined();
  });

  it('a failed first read recovers on reconnect (RU-08 v2 #22)', async () => {
    mockGetSettings.mockRejectedValueOnce(new Error('500')).mockResolvedValueOnce({ effectiveProvider: 'codex' });
    const { result } = renderHook(() => useProjectEffectiveEngine('p1'));
    await waitFor(() => expect(result.current.failed).toBe(true));

    await act(async () => { handlers.get('connect')?.(undefined); });
    await waitFor(() => expect(result.current).toMatchObject({ engine: 'codex', failed: false }));
  });

  it('a change made while disconnected is picked up by the reconnect read (RU-08 v2 #22)', async () => {
    mockGetSettings.mockResolvedValueOnce({ effectiveProvider: 'claude' }).mockResolvedValueOnce({ effectiveProvider: 'codex' });
    const { result } = renderHook(() => useProjectEffectiveEngine('p1'));
    await waitFor(() => expect(result.current.engine).toBe('claude'));

    await act(async () => { handlers.get('connect')?.(undefined); });
    await waitFor(() => expect(result.current.engine).toBe('codex'));
  });

  it('a failed reconnect read keeps the value already known (RU-08 v2 #22)', async () => {
    mockGetSettings.mockResolvedValueOnce({ effectiveProvider: 'codex' }).mockRejectedValueOnce(new Error('500'));
    const { result } = renderHook(() => useProjectEffectiveEngine('p1'));
    await waitFor(() => expect(result.current.engine).toBe('codex'));

    await act(async () => { handlers.get('connect')?.(undefined); });
    expect(mockGetSettings).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ engine: 'codex', failed: false });
  });

  it('a push during the reconnect read wins over its late answer (RU-08 v2 #22 · #15)', async () => {
    let answerGet!: (v: unknown) => void;
    mockGetSettings
      .mockResolvedValueOnce({ effectiveProvider: 'claude' })
      .mockReturnValueOnce(new Promise((resolve) => { answerGet = resolve; }));
    const { result } = renderHook(() => useProjectEffectiveEngine('p1'));
    await waitFor(() => expect(result.current.engine).toBe('claude'));

    act(() => handlers.get('connect')?.(undefined));
    act(() => handlers.get('project:settings-changed')?.({ projectSlug: 'p1', settings: { effectiveProvider: 'codex' } }));
    await act(async () => { answerGet({ effectiveProvider: 'claude' }); });
    expect(result.current.engine).toBe('codex');
  });
});

describe('loopEngineFor', () => {
  beforeEach(() => {
    handlers.clear();
    mockGetSettings.mockReset();
  });

  it.each([
    ['Default + project effective Codex → codex', state(), 'codex', 'codex'],
    ['Default + project effective Claude → claude', state(), 'claude', 'claude'],
    ['explicit Claude beats an effective Codex', state({ choice: 'claude', engine: 'claude' }), 'codex', 'claude'],
    ['explicit Codex beats an effective Claude', state({ choice: 'codex', engine: 'codex' }), 'claude', 'codex'],
    ['a degraded pick follows the project default like Default', state({ choice: 'codex', engine: undefined, degraded: true, codexAvailable: false }), 'claude', 'claude'],
  ] as const)('%s', async (_label, engineState, effective, expected) => {
    mockGetSettings.mockResolvedValue({ effectiveProvider: effective });
    const { result } = renderHook(() => loopEngineFor(engineState, useProjectEffectiveEngine('p1')));
    await waitFor(() => expect(result.current).toEqual({ engine: expected, blocked: null }));
  });

  it('is blocked (resolving → failed) until the project default is known — never a silent Claude', async () => {
    let reject!: (e: Error) => void;
    mockGetSettings.mockReturnValue(new Promise((_r, rj) => { reject = rj; }));
    const { result } = renderHook(() => loopEngineFor(state(), useProjectEffectiveEngine('p1')));
    expect(result.current).toEqual({ engine: undefined, blocked: 'resolving' });
    await act(async () => reject(new Error('down')));
    await waitFor(() => expect(result.current).toEqual({ engine: undefined, blocked: 'failed', reload: expect.any(Function) }));
  });

  it('RU-04.2.1 v2 #25 — reload after a failure: resolving while it reads, then the engine', async () => {
    mockGetSettings.mockRejectedValueOnce(new Error('down'));
    const { result } = renderHook(() => loopEngineFor(state(), useProjectEffectiveEngine('p1')));
    await waitFor(() => expect(result.current.blocked).toBe('failed'));

    let answer!: (v: unknown) => void;
    mockGetSettings.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    act(() => { if (result.current.blocked === 'failed') result.current.reload(); });
    expect(result.current).toEqual({ engine: undefined, blocked: 'resolving' });

    await act(async () => answer({ effectiveProvider: 'codex' }));
    expect(result.current).toEqual({ engine: 'codex', blocked: null });
  });

  it('RU-04.2.1 v2 #25 — a reload answer older than a pushed change is dropped', async () => {
    mockGetSettings.mockRejectedValueOnce(new Error('down'));
    const { result } = renderHook(() => useProjectEffectiveEngine('p1'));
    await waitFor(() => expect(result.current.failed).toBe(true));

    let answer!: (v: unknown) => void;
    mockGetSettings.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    act(() => result.current.reload());
    act(() => handlers.get('project:settings-changed')?.({ projectSlug: 'p1', settings: { effectiveProvider: 'codex' } }));
    await act(async () => answer({ effectiveProvider: 'claude' }));
    expect(result.current.engine).toBe('codex');
  });

  it('an effective engine that is unavailable blocks with "unavailable"', async () => {
    mockGetSettings.mockResolvedValue({ effectiveProvider: 'codex' });
    const { result } = renderHook(() => loopEngineFor(state({ codexAvailable: false }), useProjectEffectiveEngine('p1')));
    await waitFor(() => expect(result.current).toEqual({ engine: 'codex', blocked: 'unavailable' }));
  });
});

// Story 66.1 (⑷): the BMad / GroveSpec overview takes its loop engine and its loop cap from
// one project settings read — one request per mount, reconnect, retry or default change.
describe('Story 66.1 — the overview engine and loop cap share one settings read', () => {
  beforeEach(() => {
    handlers.clear();
    mockGetSettings.mockReset();
  });

  function useOverviewSettings() {
    const read = useProjectSettingsRead('p1', { followGlobalDefault: true });
    return { engine: effectiveEngineOf(read), cap: methodologyLoopMaxOf(read, 'bmadLoopMax') };
  }

  it('one read on mount and one per reconnect answer both', async () => {
    mockGetSettings.mockResolvedValue({ effectiveProvider: 'codex', bmadLoopMax: 7 });
    const { result } = renderHook(() => useOverviewSettings());
    await waitFor(() => expect(result.current.engine.engine).toBe('codex'));
    expect(result.current.cap.loopMax).toBe(7);
    expect(mockGetSettings).toHaveBeenCalledTimes(1);

    mockGetSettings.mockResolvedValue({ effectiveProvider: 'claude', bmadLoopMax: 3 });
    await act(async () => { handlers.get('connect')?.(undefined); });

    expect(mockGetSettings).toHaveBeenCalledTimes(2);
    expect(result.current.engine.engine).toBe('claude');
    expect(result.current.cap.loopMax).toBe(3);
  });

  it('one retry reads for both, and a change on the feed lands for both without a read', async () => {
    mockGetSettings.mockRejectedValueOnce(new Error('down'));
    const { result } = renderHook(() => useOverviewSettings());
    await waitFor(() => expect(result.current.cap.unread).toBe(true));
    expect(result.current.engine.failed).toBe(true);
    expect(result.current.cap.reload).toBe(result.current.engine.reload);

    mockGetSettings.mockResolvedValueOnce({ effectiveProvider: 'claude', bmadLoopMax: 5 });
    await act(async () => { result.current.engine.reload(); });
    expect(mockGetSettings).toHaveBeenCalledTimes(2);
    expect(result.current.engine).toMatchObject({ engine: 'claude', failed: false });
    expect(result.current.cap).toMatchObject({ loopMax: 5, unread: false });

    act(() => handlers.get('project:settings-changed')?.({ projectSlug: 'p1', settings: { effectiveProvider: 'codex', bmadLoopMax: 9 } }));
    expect(mockGetSettings).toHaveBeenCalledTimes(2);
    expect(result.current.engine.engine).toBe('codex');
    expect(result.current.cap.loopMax).toBe(9);
  });

  it('a global default change reads once for both', async () => {
    mockGetSettings.mockResolvedValue({ effectiveProvider: 'claude', bmadLoopMax: 4 });
    const { result } = renderHook(() => useOverviewSettings());
    await waitFor(() => expect(result.current.engine.engine).toBe('claude'));

    mockGetSettings.mockResolvedValue({ effectiveProvider: 'codex', bmadLoopMax: 4 });
    await act(async () => {
      const prefs = usePreferencesStore.getState().preferences;
      usePreferencesStore.setState({ preferences: { ...prefs, defaultProvider: prefs.defaultProvider === 'codex' ? 'claude' : 'codex' } });
    });

    expect(mockGetSettings).toHaveBeenCalledTimes(2);
    expect(result.current.engine.engine).toBe('codex');
    expect(result.current.cap.loopMax).toBe(4);
  });
});
