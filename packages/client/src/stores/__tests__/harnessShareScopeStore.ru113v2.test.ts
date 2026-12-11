/**
 * RU-11.3 v2 #13 · #14 — the share-scope store.
 *
 *   #13 an answer for a project left behind (full read, extra paths, the
 *       `.gitignore` reload or a single path) does not set the current project's
 *       Mode and badges.
 *   #14 appending the `*.local.*` pattern from the workbench re-reads every
 *       verdict — the server notes that write as its own, so no event comes.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HarnessShareScopeResponse } from '@hammoc/shared';

vi.mock('../../services/api/harnessShareScopeApi', () => ({ fetchShareScope: vi.fn() }));
vi.mock('../../services/api/client', async () => {
  const actual = await vi.importActual<typeof import('../../services/api/client')>('../../services/api/client');
  return { ...actual, api: { get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn(), patch: vi.fn() } };
});

import { fetchShareScope } from '../../services/api/harnessShareScopeApi';
import { api } from '../../services/api/client';
import { useHarnessShareScopeStore } from '../harnessShareScopeStore';
import { appendGitignorePattern } from '../../services/secretOnSharedRouter';

const mockedFetch = vi.mocked(fetchShareScope);

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const A: HarnessShareScopeResponse = { mode: 'B', cards: { '.claude/settings.local.json': 'shared' } };
const B: HarnessShareScopeResponse = { mode: 'A', cards: { '.claude/settings.local.json': 'local' } };

beforeEach(() => {
  useHarnessShareScopeStore.getState().reset();
  mockedFetch.mockReset();
  vi.mocked(api.post).mockReset();
});

describe('#13 — a project left behind', () => {
  it("drops the slower full read of the project left behind", async () => {
    const a = deferred<HarnessShareScopeResponse>();
    mockedFetch.mockImplementationOnce(() => a.promise).mockResolvedValueOnce(B);
    const loadA = useHarnessShareScopeStore.getState().load('a');
    await useHarnessShareScopeStore.getState().load('b');
    a.resolve(A);
    await loadA;
    expect(useHarnessShareScopeStore.getState().mode).toBe('A');
    expect(useHarnessShareScopeStore.getState().cards['.claude/settings.local.json']).toBe('local');
  });

  it("drops the extra-path answer of the project left behind", async () => {
    mockedFetch.mockResolvedValueOnce(A);
    await useHarnessShareScopeStore.getState().load('a');
    const extra = deferred<HarnessShareScopeResponse>();
    mockedFetch.mockImplementationOnce(() => extra.promise).mockResolvedValueOnce(B);
    const more = useHarnessShareScopeStore.getState().evaluateMore('a', ['.claude/agents/x.md']);
    await useHarnessShareScopeStore.getState().load('b');
    extra.resolve({ mode: 'B', cards: { '.claude/agents/x.md': 'shared' } });
    await more;
    const s = useHarnessShareScopeStore.getState();
    expect(s.mode).toBe('A');
    expect(s.cards['.claude/agents/x.md']).toBeUndefined();
  });

  it("drops the .gitignore reload of the project left behind", async () => {
    mockedFetch.mockResolvedValueOnce(A);
    await useHarnessShareScopeStore.getState().load('a');
    const reload = deferred<HarnessShareScopeResponse>();
    mockedFetch.mockImplementationOnce(() => reload.promise).mockResolvedValueOnce(B);
    useHarnessShareScopeStore.getState().handleExternalChange({ scope: 'project', projectSlug: 'a', path: '../.gitignore', type: 'modified' }, 'a');
    await useHarnessShareScopeStore.getState().load('b');
    reload.resolve(A);
    await vi.waitFor(() => expect(mockedFetch).toHaveBeenCalledTimes(3));
    await Promise.resolve();
    expect(useHarnessShareScopeStore.getState().mode).toBe('A');
  });

  it("clears the other project's verdicts as soon as the project changes", async () => {
    mockedFetch.mockResolvedValueOnce(A);
    await useHarnessShareScopeStore.getState().load('a');
    mockedFetch.mockImplementationOnce(() => new Promise(() => {}));
    void useHarnessShareScopeStore.getState().load('b');
    const s = useHarnessShareScopeStore.getState();
    expect(s.mode).toBe('unknown');
    expect(s.cards).toEqual({});
  });
});

describe('#14 — appending the local pattern from the workbench', () => {
  it('re-reads every verdict and the Mode', async () => {
    mockedFetch.mockResolvedValueOnce(A);
    await useHarnessShareScopeStore.getState().load('slug');
    vi.mocked(api.post).mockResolvedValue({ success: true, appended: true });
    mockedFetch.mockResolvedValueOnce(B);
    await appendGitignorePattern('slug', '**/.claude/**/*.local.*');
    await vi.waitFor(() => expect(useHarnessShareScopeStore.getState().cards['.claude/settings.local.json']).toBe('local'));
    expect(useHarnessShareScopeStore.getState().mode).toBe('A');
  });

  it('reads nothing when the pattern was already there', async () => {
    mockedFetch.mockResolvedValueOnce(A);
    await useHarnessShareScopeStore.getState().load('slug');
    mockedFetch.mockClear();
    vi.mocked(api.post).mockResolvedValue({ success: true, appended: false });
    await appendGitignorePattern('slug', '**/.claude/**/*.local.*');
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});
