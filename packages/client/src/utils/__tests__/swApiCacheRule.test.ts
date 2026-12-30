/**
 * Story BS-48 AC 11: which API requests the service worker caches — media, byte ranges and
 * downloads are left to the browser.
 */
import { describe, it, expect } from 'vitest';
import { isCachedApiRequest } from '../swApiCacheRule';

function req(url: string, init: { destination?: RequestDestination; range?: boolean } = {}) {
  const request = new Request(url, init.range ? { headers: { Range: 'bytes=0-' } } : undefined);
  if (init.destination) Object.defineProperty(request, 'destination', { value: init.destination });
  return { url: new URL(url), request };
}

describe('isCachedApiRequest', () => {
  it('caches an ordinary API read', () => {
    const { url, request } = req('http://h/api/projects/p/sessions');
    expect(isCachedApiRequest(url, request)).toBe(true);
  });

  it.each([
    ['a video element', req('http://h/api/projects/p/fs/raw?path=a.mp4', { destination: 'video' })],
    ['an audio element', req('http://h/api/projects/p/fs/raw?path=a.mp3', { destination: 'audio' })],
    ['a byte-range read', req('http://h/api/projects/p/fs/raw?path=a.bin', { range: true })],
    ['a download', req('http://h/api/projects/p/fs/raw?path=big.mp4&download=true')],
    ['a non-API address', req('http://h/assets/x.js')],
  ])('leaves %s to the browser', (_name, { url, request }) => {
    expect(isCachedApiRequest(url, request)).toBe(false);
  });
});
