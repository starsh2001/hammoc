/**
 * RU-13.3 v2 #20: a logout purges the service worker's cache of authenticated API answers.
 * The worker module runs against a stubbed worker scope with Workbox's registration captured.
 * Story 66.4: the cache was renamed (api-cache → api-cache-v2) — a logout purges both names.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type Route = { match: (ctx: { url: URL }) => boolean; handler: unknown; method?: string };
const routes: Route[] = [];

vi.mock('workbox-precaching', () => ({ precacheAndRoute: vi.fn() }));
vi.mock('workbox-routing', () => ({
  registerRoute: (match: Route['match'], handler: unknown, method?: string) => routes.push({ match, handler, method }),
}));
vi.mock('workbox-strategies', () => ({
  CacheFirst: class {},
  NetworkFirst: class {},
  NetworkOnly: class {},
}));
vi.mock('workbox-expiration', () => ({ ExpirationPlugin: class {} }));

describe('service worker — logout purges the API cache (RU-13.3 v2 #20)', () => {
  const cachesDelete = vi.fn(async () => true);
  const fetchMock = vi.fn(async () => new Response('{"success":true}', { status: 200 }));

  beforeEach(async () => {
    routes.length = 0;
    vi.resetModules();
    Object.assign(self, { skipWaiting: vi.fn(), clients: { claim: vi.fn() }, __WB_MANIFEST: [] });
    vi.stubGlobal('caches', { delete: cachesDelete });
    vi.stubGlobal('fetch', fetchMock);
    await import('../sw');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cachesDelete.mockClear();
    fetchMock.mockClear();
  });

  it('a POST to the logout route deletes the api cache (current and earlier name) and still reaches the server', async () => {
    const url = new URL('http://localhost/api/auth/logout');
    const route = routes.find((r) => r.method === 'POST' && r.match({ url }));
    expect(route).toBeDefined();
    const request = new Request(url, { method: 'POST' });
    const response = await (route!.handler as (ctx: { request: Request }) => Promise<Response>)({ request });
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(request);
    expect(cachesDelete).toHaveBeenCalledWith('api-cache-v2');
    expect(cachesDelete).toHaveBeenCalledWith('api-cache');
  });

  it('the purge happens even when the logout request fails', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const url = new URL('http://localhost/api/auth/logout');
    const route = routes.find((r) => r.method === 'POST' && r.match({ url }))!;
    await expect(
      (route.handler as (ctx: { request: Request }) => Promise<Response>)({ request: new Request(url, { method: 'POST' }) }),
    ).rejects.toThrow('Failed to fetch');
    expect(cachesDelete).toHaveBeenCalledWith('api-cache-v2');
    expect(cachesDelete).toHaveBeenCalledWith('api-cache');
  });
});
