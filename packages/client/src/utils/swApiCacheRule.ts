/**
 * Which API requests the service worker's NetworkFirst cache handles (sw.ts). Media and
 * byte-range reads, and file downloads, are left to the browser (Story BS-48): a whole video
 * or a large download must not land in the API cache, and a player's range requests replayed
 * through a worker break playback in Safari. Kept apart from sw.ts so it can be tested.
 */
export function isCachedApiRequest(url: URL, request: Request): boolean {
  return url.pathname.startsWith('/api/')
    && request.destination !== 'video'
    && request.destination !== 'audio'
    && !request.headers.has('range')
    && url.searchParams.get('download') !== 'true';
}

// ── Story 66.4: stored copies say they are copies ─────────────────────
// Shared by the service worker and the page (the list reads in services/api/client.ts), so
// both sides agree on where copies live and how one is recognised.

/**
 * The API cache. Renamed from `api-cache` when stored copies began to carry
 * {@link CACHED_AT_HEADER}: an entry stored before that has no stamp and would read as a
 * fresh server answer, so the old cache is dropped on activate instead of being reused.
 */
export const API_CACHE_NAME = 'api-cache-v2';

/** Earlier API cache names — deleted on activate and purged on logout with the current one. */
export const LEGACY_API_CACHE_NAMES: readonly string[] = ['api-cache'];

/**
 * Set on a stored copy only, to the client-clock time (ms) it was stored. Workbox stores a
 * clone of the network response and hands the original to the page, so a response carrying
 * this header is a cached copy the worker answered with; the server never sends it.
 */
export const CACHED_AT_HEADER = 'X-Hammoc-Cached-At';

/** How long a stored copy may still be answered with (the worker's expiration). */
export const API_CACHE_MAX_AGE_SECONDS = 60 * 5;

/**
 * The API cache route's `cacheWillUpdate` plugin: stamps the copy about to be stored with the
 * time it is stored. The original headers stay — the expiration plugin judges a copy's
 * freshness by its `Date` header. Anything but a 200 is not stored: once a route has its own
 * `cacheWillUpdate`, Workbox drops its default "200 or opaque only" rule, so without this an
 * error answer would become the offline copy.
 */
export async function stampCachedCopy({ response }: { response: Response }): Promise<Response | null> {
  if (response.status !== 200) return null;
  const headers = new Headers(response.headers);
  headers.set(CACHED_AT_HEADER, String(Date.now()));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** When the response is a stored copy, the time it was stored (ms); null for a server answer. */
export function cachedAtOf(response: Response): number | null {
  const raw = response.headers.get(CACHED_AT_HEADER);
  if (raw === null) return null;
  const at = Number(raw);
  return Number.isFinite(at) ? at : null;
}
