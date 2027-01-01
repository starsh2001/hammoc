/**
 * Story 66.4 (AC 1, 4, 5): a list read says where its answer came from — the server, as of the
 * moment it arrived, or the service worker's stored copy, as of the moment it was stored — and a
 * screen with nothing to show draws the stored copy after 4 seconds while the same request goes
 * on to bring the real answer.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { api, ApiError, LIST_COPY_FALLBACK_MS, type ReadSource } from '../client';
import { projectsApi } from '../projects';
import { API_CACHE_NAME, CACHED_AT_HEADER } from '../../../utils/swApiCacheRule';

vi.mock('../../socket', () => ({ getSocket: () => ({ id: 'socket-pc' }) }));

const NOW = Date.parse('2026-12-31T09:00:00Z');

function answer(body: unknown, storedAt?: number): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...(storedAt === undefined ? {} : { [CACHED_AT_HEADER]: String(storedAt) }) },
  });
}

/** A fetch that answers only when told to. */
function heldFetch() {
  let respond: (r: Response) => void = () => {};
  let fail: (e: Error) => void = () => {};
  const fetchMock = vi.fn(() => new Promise<Response>((resolve, reject) => { respond = resolve; fail = reject; }));
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, respond: (r: Response) => respond(r), fail: (e: Error) => fail(e) };
}

function stubCaches(stored: Response | undefined) {
  const match = vi.fn(async () => stored?.clone());
  vi.stubGlobal('caches', { match });
  return match;
}

describe('api.getWithSource — where a list answer came from (Story 66.4)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a network answer is the server\'s, as of the moment it arrived', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer({ projects: [] })));
    const sources: ReadSource[] = [];
    const data = await api.getWithSource('/projects', { onSource: (s) => sources.push(s) });
    expect(data).toEqual({ projects: [] });
    expect(sources).toEqual([{ origin: 'server', asOf: NOW }]);
  });

  it('an answer carrying the stored-time header is the worker\'s copy, as of when it was stored', async () => {
    const storedAt = NOW - 90_000;
    vi.stubGlobal('fetch', vi.fn(async () => answer({ projects: [{ projectSlug: 'a' }] }, storedAt)));
    const sources: ReadSource[] = [];
    const data = await api.getWithSource('/projects', { onSource: (s) => sources.push(s) });
    expect(data).toEqual({ projects: [{ projectSlug: 'a' }] });
    expect(sources).toEqual([{ origin: 'copy', asOf: storedAt }]);
  });

  it('nothing to show: after 4 seconds the stored copy first, then the same request\'s real answer', async () => {
    const held = heldFetch();
    const storedAt = NOW - 60_000;
    const match = stubCaches(answer({ projects: [{ projectSlug: 'old' }] }, storedAt));
    const copies: Array<{ copy: unknown; source: ReadSource }> = [];
    const sources: ReadSource[] = [];
    const reading = api.getWithSource('/projects', {
      onSource: (s) => sources.push(s),
      onCopy: (copy, source) => copies.push({ copy, source }),
    });

    await vi.advanceTimersByTimeAsync(LIST_COPY_FALLBACK_MS - 1);
    expect(match).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(match).toHaveBeenCalledWith('/api/projects', { cacheName: API_CACHE_NAME, ignoreVary: true });
    expect(copies).toEqual([{ copy: { projects: [{ projectSlug: 'old' }] }, source: { origin: 'copy', asOf: storedAt } }]);
    expect(sources).toEqual([]);

    vi.setSystemTime(NOW + 6000);
    held.respond(answer({ projects: [{ projectSlug: 'fresh' }] }));
    await expect(reading).resolves.toEqual({ projects: [{ projectSlug: 'fresh' }] });
    expect(sources).toEqual([{ origin: 'server', asOf: NOW + 6000 }]);
    expect(held.fetchMock).toHaveBeenCalledTimes(1); // one request either way
  });

  it('an answer within 4 seconds: no copy at all', async () => {
    const held = heldFetch();
    const match = stubCaches(answer({ projects: [] }, NOW - 1000));
    const onCopy = vi.fn();
    const reading = api.getWithSource('/projects', { onCopy });
    await vi.advanceTimersByTimeAsync(1000);
    held.respond(answer({ projects: [] }));
    await reading;
    await vi.advanceTimersByTimeAsync(LIST_COPY_FALLBACK_MS * 2);
    expect(match).not.toHaveBeenCalled();
    expect(onCopy).not.toHaveBeenCalled();
  });

  it('a screen with data asks for no copy: nothing is read from the cache', async () => {
    const held = heldFetch();
    const match = stubCaches(answer({ projects: [] }, NOW - 1000));
    const reading = api.getWithSource('/projects', { onSource: vi.fn() });
    await vi.advanceTimersByTimeAsync(LIST_COPY_FALLBACK_MS * 2);
    expect(match).not.toHaveBeenCalled();
    held.respond(answer({ projects: [] }));
    await reading;
  });

  it('a copy stored more than 5 minutes ago is not drawn', async () => {
    const held = heldFetch();
    stubCaches(answer({ projects: [{ projectSlug: 'stale' }] }, NOW - 5 * 60_000 - 1));
    const onCopy = vi.fn();
    const reading = api.getWithSource('/projects', { onCopy });
    await vi.advanceTimersByTimeAsync(LIST_COPY_FALLBACK_MS);
    expect(onCopy).not.toHaveBeenCalled();
    held.respond(answer({ projects: [] }));
    await reading;
  });

  it('a stored answer without the stored-time header (from before it) is not drawn', async () => {
    const held = heldFetch();
    stubCaches(answer({ projects: [{ projectSlug: 'unstamped' }] }));
    const onCopy = vi.fn();
    const reading = api.getWithSource('/projects', { onCopy });
    await vi.advanceTimersByTimeAsync(LIST_COPY_FALLBACK_MS);
    expect(onCopy).not.toHaveBeenCalled();
    held.respond(answer({ projects: [] }));
    await reading;
  });

  it('no Cache Storage (no worker, not a secure context): no copy, no error — the read still answers', async () => {
    const held = heldFetch();
    vi.stubGlobal('caches', undefined);
    const onCopy = vi.fn();
    const reading = api.getWithSource('/projects', { onCopy });
    await vi.advanceTimersByTimeAsync(LIST_COPY_FALLBACK_MS);
    expect(onCopy).not.toHaveBeenCalled();
    held.respond(answer({ projects: [] }));
    await expect(reading).resolves.toEqual({ projects: [] });
  });

  it('a copy still being read when the answer arrives is dropped', async () => {
    const held = heldFetch();
    let giveCopy: (r: Response) => void = () => {};
    vi.stubGlobal('caches', { match: vi.fn(() => new Promise<Response>((r) => { giveCopy = r; })) });
    const onCopy = vi.fn();
    const reading = api.getWithSource('/projects', { onCopy });
    await vi.advanceTimersByTimeAsync(LIST_COPY_FALLBACK_MS);
    held.respond(answer({ projects: [] }));
    await reading;
    giveCopy(answer({ projects: [{ projectSlug: 'late' }] }, NOW));
    await vi.advanceTimersByTimeAsync(0);
    expect(onCopy).not.toHaveBeenCalled();
  });

  it('errors as get: an error answer rejects with ApiError and names no source', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'X', message: 'boom' } }), { status: 500 })));
    const onSource = vi.fn();
    await expect(api.getWithSource('/projects', { onSource })).rejects.toBeInstanceOf(ApiError);
    expect(onSource).not.toHaveBeenCalled();
  });

  it('projectsApi.list keeps one item per project in the copy too', async () => {
    const held = heldFetch();
    const project = { originalPath: '/p', projectSlug: '-p', sessionCount: 0, lastModified: '2026-12-01T00:00:00Z', isBmadProject: false };
    stubCaches(answer({ projects: [{ ...project, legacySlugs: ['p'] }, { ...project, projectSlug: 'p', hidden: true }] }, NOW - 1000));
    const onCopy = vi.fn();
    const reading = projectsApi.list({ onCopy });
    await vi.advanceTimersByTimeAsync(LIST_COPY_FALLBACK_MS);
    expect(onCopy.mock.calls[0][0].projects.map((p: { projectSlug: string }) => p.projectSlug)).toEqual(['-p']);
    held.respond(answer({ projects: [] }));
    await reading;
  });
});
