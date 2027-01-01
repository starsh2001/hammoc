/**
 * Story 66.4 (AC 4): every copy the service worker stores of an API answer carries the time it
 * was stored, so a page that is handed a copy can tell it is one and how old it is. The cache is
 * renamed so unstamped copies from before cannot read as fresh answers; the old cache is dropped
 * on activate. The worker module runs against a stubbed worker scope with Workbox's
 * registration captured (as in sw.logoutCache.test.ts).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  API_CACHE_MAX_AGE_SECONDS,
  API_CACHE_NAME,
  CACHED_AT_HEADER,
  LEGACY_API_CACHE_NAMES,
  cachedAtOf,
  stampCachedCopy,
} from '../utils/swApiCacheRule';

type Route = { match: (ctx: { url: URL; request: Request }) => boolean; handler: unknown; method?: string };
const routes: Route[] = [];

vi.mock('workbox-precaching', () => ({ precacheAndRoute: vi.fn() }));
vi.mock('workbox-routing', () => ({
  registerRoute: (match: Route['match'], handler: unknown, method?: string) => routes.push({ match, handler, method }),
}));
vi.mock('workbox-strategies', () => ({
  CacheFirst: class {
    constructor(readonly options: unknown) {}
  },
  NetworkFirst: class {
    constructor(readonly options: unknown) {}
  },
  NetworkOnly: class {},
}));
vi.mock('workbox-expiration', () => ({
  ExpirationPlugin: class {
    constructor(readonly config: unknown) {}
  },
}));

type CachePlugin = { cacheWillUpdate?: (p: { response: Response }) => Promise<Response | null> };
type StrategyOptions = { cacheName: string; networkTimeoutSeconds?: number; plugins: Array<CachePlugin & { config?: unknown }> };

describe('stampCachedCopy — the API cache route\'s cacheWillUpdate plugin', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('adds the stored time and keeps every original header, Date included', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T09:30:00Z'));
    const original = new Response('{"projects":[]}', {
      status: 200,
      statusText: 'OK',
      headers: { 'Content-Type': 'application/json', Date: 'Thu, 31 Dec 2026 09:29:58 GMT', ETag: 'W/"abc"' },
    });
    const stored = await stampCachedCopy({ response: original });
    expect(stored).not.toBeNull();
    expect(stored!.status).toBe(200);
    expect(stored!.statusText).toBe('OK');
    expect(stored!.headers.get(CACHED_AT_HEADER)).toBe(String(Date.parse('2026-12-31T09:30:00Z')));
    // The expiration plugin judges a copy's freshness by its Date header.
    expect(stored!.headers.get('Date')).toBe('Thu, 31 Dec 2026 09:29:58 GMT');
    expect(stored!.headers.get('Content-Type')).toBe('application/json');
    expect(stored!.headers.get('ETag')).toBe('W/"abc"');
    expect(await stored!.json()).toEqual({ projects: [] });
    expect(cachedAtOf(stored!)).toBe(Date.parse('2026-12-31T09:30:00Z'));
  });

  it.each([500, 503, 404, 401, 204, 0])('stores nothing for a %i answer', async (status) => {
    // Response cannot be built with status 0 — an opaque answer is what has it.
    const response = status === 0
      ? ({ status: 0, headers: new Headers() } as unknown as Response)
      : new Response(status === 204 ? null : 'x', { status });
    expect(await stampCachedCopy({ response })).toBeNull();
  });

  it('a server answer carries no stored time', () => {
    expect(cachedAtOf(new Response('{}', { status: 200 }))).toBeNull();
  });
});

describe('service worker — the API cache stamps its copies and drops the unstamped cache', () => {
  const cachesDelete = vi.fn(async () => true);
  const claim = vi.fn(async () => undefined);

  beforeEach(async () => {
    routes.length = 0;
    vi.resetModules();
    Object.assign(self, { skipWaiting: vi.fn(), clients: { claim }, __WB_MANIFEST: [] });
    vi.stubGlobal('caches', { delete: cachesDelete });
    await import('../sw');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cachesDelete.mockClear();
    claim.mockClear();
  });

  function apiCacheRoute(): StrategyOptions {
    const url = new URL('http://localhost/api/projects');
    const route = routes.find((r) => r.method === undefined && r.match({ url, request: new Request(url) }));
    expect(route).toBeDefined();
    return (route!.handler as { options: StrategyOptions }).options;
  }

  it('API reads go through the renamed cache with the stamp plugin and the unchanged expiration', async () => {
    const options = apiCacheRoute();
    expect(options.cacheName).toBe(API_CACHE_NAME);
    expect(API_CACHE_NAME).not.toBe('api-cache');
    // No network timeout — a slow server must not turn every API read into a stale copy.
    expect(options.networkTimeoutSeconds).toBeUndefined();
    // Only the stamp decides what is stored — so it is the plugin that refuses non-200 answers.
    const deciders = options.plugins.filter((p) => typeof p.cacheWillUpdate === 'function');
    expect(deciders).toHaveLength(1);
    // (The worker was imported afresh, so its plugin is checked by what it does.)
    const stored = await deciders[0].cacheWillUpdate!({ response: new Response('{}', { status: 200 }) });
    expect(cachedAtOf(stored!)).toEqual(expect.any(Number));
    expect(await deciders[0].cacheWillUpdate!({ response: new Response('x', { status: 500 }) })).toBeNull();
    expect(options.plugins[1].config).toEqual({ maxEntries: 50, maxAgeSeconds: API_CACHE_MAX_AGE_SECONDS });
    expect(API_CACHE_MAX_AGE_SECONDS).toBe(300);
  });

  it('activate deletes the earlier, unstamped API cache and still claims the open pages', async () => {
    const waited: Promise<unknown>[] = [];
    const event = Object.assign(new Event('activate'), { waitUntil: (p: Promise<unknown>) => { waited.push(p); } });
    self.dispatchEvent(event);
    await Promise.all(waited);
    expect(LEGACY_API_CACHE_NAMES).toContain('api-cache');
    for (const name of LEGACY_API_CACHE_NAMES) expect(cachesDelete).toHaveBeenCalledWith(name);
    expect(cachesDelete).not.toHaveBeenCalledWith(API_CACHE_NAME);
    expect(claim).toHaveBeenCalled();
  });
});
