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
