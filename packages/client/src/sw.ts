/// <reference lib="webworker" />
declare const self: ServiceWorkerGlobalScope;

import { precacheAndRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { NetworkFirst, NetworkOnly } from 'workbox-strategies';
import { ExpirationPlugin } from 'workbox-expiration';

// `registerType: 'autoUpdate'` with the injectManifest strategy does NOT auto-inject these — a
// custom SW must claim them itself. Without it a freshly built SW sits in 'waiting' behind the old
// one, which keeps serving the previous bundle, so a rebuild never reaches the user on refresh.
// skipWaiting() activates the new SW immediately; clients.claim() makes it control open pages at once.
self.skipWaiting();
self.addEventListener('activate', () => self.clients.claim());

// Precache static assets (injected by vite-plugin-pwa)
precacheAndRoute(self.__WB_MANIFEST);

// Account / auth endpoints carry live, per-credential, sensitive data — a cached response could
// outlive a logout or mask an account switch (e.g. a stale account card surviving logout). Never
// cache them. Registered BEFORE the generic /api/ rule since Workbox matches routes in order.
registerRoute(
  ({ url }) => url.pathname.startsWith('/api/account') || url.pathname.startsWith('/api/auth'),
  new NetworkOnly(),
);

// Runtime caching: other API requests use NetworkFirst (network when online, cache as offline fallback).
registerRoute(
  ({ url }) => url.pathname.startsWith('/api/'),
  new NetworkFirst({
    cacheName: 'api-cache',
    plugins: [
      new ExpirationPlugin({
        maxEntries: 50,
        maxAgeSeconds: 60 * 5, // 5 minutes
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
