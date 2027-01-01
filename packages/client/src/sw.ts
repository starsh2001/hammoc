/// <reference lib="webworker" />
declare const self: ServiceWorkerGlobalScope;

import { precacheAndRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { CacheFirst, NetworkFirst, NetworkOnly } from 'workbox-strategies';
import { ExpirationPlugin } from 'workbox-expiration';
import {
  API_CACHE_MAX_AGE_SECONDS,
  API_CACHE_NAME,
  LEGACY_API_CACHE_NAMES,
  isCachedApiRequest,
  stampCachedCopy,
} from './utils/swApiCacheRule';

// The injectManifest strategy does NOT auto-inject these — a custom SW must claim them itself. Without it a freshly built SW sits in 'waiting' behind the old
// one, which keeps serving the previous bundle, so a rebuild never reaches the user on refresh.
// skipWaiting() activates the new SW immediately; clients.claim() makes it control open pages at once.
self.skipWaiting();
self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      // Story 66.4: copies stored before they carried their stored time would read as fresh
      // server answers — the renamed cache starts empty instead.
      ...LEGACY_API_CACHE_NAMES.map((name) => caches.delete(name)),
    ]),
  );
});

// API writes go straight to the network, never through this worker (RU-13.3 v2 #39). Once a
// route is registered Workbox listens to every fetch, so a page's last save — the draft and
// settings saves a leaving page sends with `keepalive` — was handed to this worker first, and
// that hand-off died with the leaving page: the save never reached the server. Static routing
// (Chromium 123+) takes such requests out of the worker's path; elsewhere it is skipped and
// those saves also go out on `beforeunload`, while the page is still alive. Only PUT and PATCH:
// the logout POST must still pass through here to purge the API cache (#20).
type StaticRouterRule = { condition: { urlPattern: unknown; requestMethod: string }; source: 'network' };
self.addEventListener('install', (event) => {
  const addRoutes = (event as ExtendableEvent & { addRoutes?: (rules: StaticRouterRule[]) => Promise<void> }).addRoutes;
  const Pattern = (globalThis as { URLPattern?: new (init: { pathname: string }) => unknown }).URLPattern;
  if (typeof addRoutes !== 'function' || typeof Pattern !== 'function') return;
  const urlPattern = new Pattern({ pathname: '/api/*' });
  const rules = ['PUT', 'PATCH'].map((requestMethod): StaticRouterRule => ({ condition: { urlPattern, requestMethod }, source: 'network' }));
  // A browser refusing the rules must not fail the install — the writes then take the
  // `beforeunload` save instead.
  event.waitUntil(addRoutes.call(event, rules).catch(() => undefined));
});

// Precache static assets (injected by vite-plugin-pwa)
precacheAndRoute(self.__WB_MANIFEST);

// Account / auth endpoints carry live, per-credential, sensitive data — a cached response could
// outlive a logout or mask an account switch (e.g. a stale account card surviving logout). Never
// cache them. Registered BEFORE the generic /api/ rule since Workbox matches routes in order.
registerRoute(
  ({ url }) => url.pathname.startsWith('/api/account') || url.pathname.startsWith('/api/auth'),
  new NetworkOnly(),
);

// The cached API answers below are the logged-in session's data (conversations, schedules,
// settings). A logout ends their lifetime: without this purge they stayed answerable from the
// cache — to whoever opened the app next while the server was unreachable — until they
// expired (RU-13.3 v2 #20). Purged whatever the logout request's own outcome: the person is
// leaving either way. Workbox routes GET by default, hence the explicit method.
registerRoute(
  ({ url }) => url.pathname === '/api/auth/logout',
  async ({ request }) => {
    const purge = Promise.all([API_CACHE_NAME, ...LEGACY_API_CACHE_NAMES].map((name) => caches.delete(name)));
    try {
      return await fetch(request);
    } finally {
      await purge;
    }
  },
  'POST',
);

// Runtime caching: other API requests use NetworkFirst (network when online, cache as offline fallback).
// Each stored copy carries the time it was stored (Story 66.4), so a page that gets a copy back
// can tell it is one and how old it is. No network timeout: a slow server must not turn every
// API read into a stale copy — the list screens wait for their copy on the page side instead.
// Media and byte-range reads are left to the browser (Story BS-48): a whole video must not land in
// this cache, and a player's range requests replayed through a worker break playback in Safari.
registerRoute(
  ({ url, request }) =>
    isCachedApiRequest(url, request),
  new NetworkFirst({
    cacheName: API_CACHE_NAME,
    plugins: [
      { cacheWillUpdate: stampCachedCopy },
      new ExpirationPlugin({
        maxEntries: 50,
        maxAgeSeconds: API_CACHE_MAX_AGE_SECONDS, // 5 minutes
      }),
    ],
  }),
);

// Hashed build assets outside the precached app shell (pages, overlays, grammars, diagram/PDF
// engines, non-English locales — Story BS-28) are cached the first time they are used. A hashed
// URL's bytes never change, so cache-first is safe; the expiration bounds the cache as deploys
// pile up old hashes, and a quota error purges it instead of failing the fetch. Registered after
// the API rules to keep their order (the paths do not overlap).
registerRoute(
  ({ url }) => url.origin === self.location.origin && url.pathname.startsWith('/assets/'),
  new CacheFirst({
    cacheName: 'asset-cache',
    plugins: [
      {
        // A deleted chunk is answered by the server's SPA fallback (index.html, 200). Never
        // store that under a script URL — it would keep failing after the recovery reload.
        cacheWillUpdate: async ({ response }) =>
          response.ok && !response.headers.get('content-type')?.includes('text/html') ? response : null,
      },
      new ExpirationPlugin({
        maxEntries: 300,
        maxAgeSeconds: 60 * 60 * 24 * 30, // 30 days
        purgeOnQuotaError: true,
      }),
    ],
  }),
);

// ── Push Notification Handlers ───────────────────────────────────────

self.addEventListener('push', (event) => {
  let data: Record<string, string> = {};
  try {
    data = event.data?.json() ?? {};
  } catch {
    // Non-JSON payload — use text as body
    data = { title: 'Hammoc', body: event.data?.text() || '' };
  }
  const { title, body, icon, badge, tag, url } = data;

  event.waitUntil(
    self.registration.showNotification(title || 'Hammoc', {
      body: body || '',
      icon: icon || '/favicon-192.png',
      badge: badge || '/favicon-192.png',
      tag: tag || 'hammoc-notification',
      data: { url },
    } as NotificationOptions & { vibrate?: number[] }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      // Focus existing tab if available
      for (const client of windowClients) {
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          client.focus();
          if (url !== '/') client.navigate(url);
          return;
        }
      }
      // Otherwise open new window
      return self.clients.openWindow(url);
    }),
  );
});
