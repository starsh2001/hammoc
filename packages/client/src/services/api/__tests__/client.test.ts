/**
 * ApiClient error paths (RU-13.6 v2 #1, #15, #17): which 401s mean "session lost", and the
 * message for an error response that carries no JSON body.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import i18n from '../../../i18n';
import { api, ApiError, setUnauthorizedHandler } from '../client';

vi.mock('../../socket', () => ({ getSocket: () => ({ id: 'socket-pc' }) }));

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('ApiClient', () => {
  const onUnauthorized = vi.fn();

  beforeEach(() => {
    setUnauthorizedHandler(onUnauthorized);
  });

  afterEach(() => {
    setUnauthorizedHandler(null);
    vi.unstubAllGlobals();
    onUnauthorized.mockReset();
  });

  // #1: a mistyped current password answers 401 INVALID_PASSWORD on a live session.
  it('does not treat a rejected current password as a lost session', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonResponse(401, { error: { code: 'INVALID_PASSWORD', message: 'Wrong password' } }),
    ));

    await expect(api.post('/auth/change-password', { currentPassword: 'x', newPassword: 'y' }))
      .rejects.toMatchObject({ status: 401, code: 'INVALID_PASSWORD', message: 'Wrong password' });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('still treats a 401 from the auth middleware as a lost session', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonResponse(401, { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } }),
    ));

    await expect(api.post('/auth/change-password', {})).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  // #17: upload() threw on 401 without the global handler, so the user was never sent to login.
  it('treats a 401 on upload as a lost session', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonResponse(401, { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } }),
    ));

    await expect(api.upload('/projects/p/fs/upload', new FormData())).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  // SR-C v2 #3: the server spares only the saving screen the file watcher's echo of a write.
  it('names the screen on every change, not on reads', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(200, {})));
    vi.stubGlobal('fetch', fetchMock);

    await api.get('/projects');
    await api.post('/harness/commands', { a: 1 });
    await api.put('/harness/file', { a: 1 });
    await api.delete('/harness/commands/x');

    const headersOf = (i: number) => fetchMock.mock.calls[i][1].headers as Record<string, string>;
    expect(headersOf(0)['X-Hammoc-Socket-Id']).toBeUndefined();
    expect([1, 2, 3].map((i) => headersOf(i)['X-Hammoc-Socket-Id'])).toEqual(['socket-pc', 'socket-pc', 'socket-pc']);
  });

  // RU-03.3 v2 #34: the page-hide draft save is a PUT that must outlive the page.
  it('passes keepalive through on PUT only when asked', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(200, {})));
    vi.stubGlobal('fetch', fetchMock);

    await api.put('/projects/p/sessions/s/prompt-history', { a: 1 }, { keepalive: true });
    await api.put('/projects/p/sessions/s/prompt-history', { a: 1 });

    expect(fetchMock.mock.calls[0][1].keepalive).toBe(true);
    expect(fetchMock.mock.calls[1][1]).not.toHaveProperty('keepalive');
  });

  // #15: the non-JSON fallback message was hardcoded Korean for every language.
  it('words the non-JSON error message in the active language', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() =>
      Promise.resolve(new Response('<html>Bad Gateway</html>', { status: 502, statusText: 'Bad Gateway' })),
    ));
    const previous = i18n.language;
    try {
      await i18n.changeLanguage('en');
      await expect(api.get('/projects')).rejects.toMatchObject({
        status: 502,
        message: 'Request failed (502 Bad Gateway) - /api/projects',
      });
      await expect(api.upload('/u', new FormData())).rejects.toMatchObject({
        message: 'Request failed (502 Bad Gateway) - /api/u',
      });
      await expect(api.download('/d')).rejects.toMatchObject({ message: 'Request failed (502 Bad Gateway)' });
    } finally {
      await i18n.changeLanguage(previous);
    }
  });
});
