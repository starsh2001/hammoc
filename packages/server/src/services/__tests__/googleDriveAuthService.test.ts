/**
 * Story BS-50: Google sign-in (device flow), token refresh and the Drive calls — against a
 * scripted fetch, so every Google answer shape is exercised with no network.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GdriveAuthError, GoogleDriveAuthService, googleOAuthClient } from '../googleDriveAuthService.js';

vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ error: () => {}, warn: () => {}, info: () => {}, debug: () => {}, verbose: () => {} }),
}));

type Route = (url: string, init: RequestInit) => { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>;

function scripted(routes: Route[]) {
  const calls: Array<{ url: string; body?: string; auth?: string }> = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ url, ...(typeof init.body === 'string' ? { body: init.body } : {}), ...(headers.authorization ? { auth: headers.authorization } : {}) });
    const route = routes.shift();
    if (!route) throw new Error(`unexpected request ${url}`);
    const { status = 200, body } = await route(url, init);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  });
  return { fetchFn, calls };
}

const CLIENT = { clientId: 'cid', clientSecret: 'csecret' };

describe('googleOAuthClient', () => {
  it('prefers the env pair and needs both halves', () => {
    expect(googleOAuthClient({ HAMMOC_GOOGLE_CLIENT_ID: 'a', HAMMOC_GOOGLE_CLIENT_SECRET: 'b' })).toEqual({ clientId: 'a', clientSecret: 'b' });
    expect(googleOAuthClient({ HAMMOC_GOOGLE_CLIENT_ID: 'a' })).toBeNull();
    expect(googleOAuthClient({ HAMMOC_GOOGLE_CLIENT_SECRET: 'b' })).toBeNull();
  });

  it('falls back to the shipped Hammoc client without an env pair', () => {
    const shipped = googleOAuthClient({});
    expect(shipped?.clientId).toMatch(/\.apps\.googleusercontent\.com$/);
    expect(shipped?.clientSecret).toBeTruthy();
  });
});

describe('GoogleDriveAuthService', () => {
  let now: number;
  beforeEach(() => {
    now = 1_000_000;
  });

  const make = (routes: Route[], client: typeof CLIENT | null = CLIENT) => {
    const { fetchFn, calls } = scripted(routes);
    const service = new GoogleDriveAuthService({ fetch: fetchFn as never, now: () => now, client: () => client });
    return { service, calls, fetchFn };
  };

  const deviceCode: Route = () => ({
    body: { device_code: 'DEV-CODE', user_code: 'ABCD-EFGH', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 5 },
  });

  it('refuses to start without a client', async () => {
    const { service, fetchFn } = make([], null);
    expect(await service.startLogin()).toEqual({ ok: false, reason: 'not-configured' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('starts a device-flow sign-in asking for drive.file only, and keeps the device code to itself', async () => {
    const { service, calls } = make([deviceCode]);
    const started = await service.startLogin();
    expect(started).toMatchObject({ ok: true, userCode: 'ABCD-EFGH', verificationUrl: 'https://www.google.com/device', intervalMs: 5000 });
    expect(JSON.stringify(started)).not.toContain('DEV-CODE');
    expect(new URLSearchParams(calls[0].body).get('scope')).toBe('https://www.googleapis.com/auth/drive.file');
  });

  it('does not ask Google before the interval, follows slow_down, and finishes with account and top-level folders', async () => {
    const { service, calls } = make([
      deviceCode,
      () => ({ status: 428, body: { error: 'authorization_pending' } }),
      () => ({ status: 403, body: { error: 'slow_down' } }),
      () => ({ body: { access_token: 'AT', refresh_token: 'RT', expires_in: 3599, token_type: 'Bearer' } }),
      // about + files run in parallel; the router serves them in call order.
      (url) =>
        url.includes('/about')
          ? { body: { user: { emailAddress: 'me@example.com' } } }
          : { body: { files: [] } },
      (url) =>
        url.includes('/about')
          ? { body: { user: { emailAddress: 'me@example.com' } } }
          : {
              body: {
                files: [
                  { id: 'root1', name: 'Hammoc Backup', parents: ['myDrive'] },
                  { id: 'h1', name: 'hammoc', parents: ['root1'] },
                  { id: 'm1', name: 'machine', parents: ['h1'] },
                  { id: 'root2', name: 'Archive', parents: ['someUserFolder'] },
                ],
              },
            },
    ]);
    const started = await service.startLogin();
    if (!started.ok) throw new Error('start failed');
    const id = started.loginId;

    expect(await service.pollLogin(id)).toEqual({ state: 'pending' }); // too early — no request
    expect(calls).toHaveLength(1);

    now += 5000;
    expect(await service.pollLogin(id)).toEqual({ state: 'pending' }); // authorization_pending
    now += 5000;
    expect(await service.pollLogin(id)).toEqual({ state: 'pending' }); // slow_down → interval 10s
    now += 5000;
    expect(await service.pollLogin(id)).toEqual({ state: 'pending' }); // still inside the longer interval
    expect(calls).toHaveLength(3);
    now += 5000;
    const done = await service.pollLogin(id);
    expect(done.state).toBe('done');
    if (done.state !== 'done') return;
    expect(done.account).toBe('me@example.com');
    expect(done.folders).toEqual([
      { id: 'root2', name: 'Archive' },
      { id: 'root1', name: 'Hammoc Backup' },
    ]);
    expect(JSON.stringify(done)).not.toMatch(/"AT"|"RT"/);
    expect(service.finishedLogin(id)).toEqual({ refreshToken: 'RT', account: 'me@example.com' });
    // The access token from the sign-in is reused — no refresh request.
    expect((await service.accessToken('RT')).accessToken).toBe('AT');
  });

  it('a declined or expired sign-in ends and is forgotten', async () => {
    const { service } = make([deviceCode, () => ({ status: 403, body: { error: 'access_denied' } })]);
    const started = await service.startLogin();
    if (!started.ok) throw new Error('start failed');
    now += 5000;
    expect(await service.pollLogin(started.loginId)).toEqual({ state: 'denied' });
    expect(await service.pollLogin(started.loginId)).toEqual({ state: 'unknown-login' });

    const second = make([deviceCode, () => ({ status: 400, body: { error: 'expired_token' } })]);
    const again = await second.service.startLogin();
    if (!again.ok) throw new Error('start failed');
    now += 5000;
    expect(await second.service.pollLogin(again.loginId)).toEqual({ state: 'expired' });
  });

  it('refreshes near expiry, caches, and reads a refused refresh token as signed-out', async () => {
    const { service, calls } = make([
      () => ({ body: { access_token: 'AT1', expires_in: 3600 } }),
      () => ({ body: { access_token: 'AT2', expires_in: 3600 } }),
      () => ({ status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } }),
    ]);
    expect((await service.accessToken('RT')).accessToken).toBe('AT1');
    expect((await service.accessToken('RT')).accessToken).toBe('AT1'); // cached
    expect(calls).toHaveLength(1);
    expect(new URLSearchParams(calls[0].body).get('grant_type')).toBe('refresh_token');
    now += 56 * 60_000; // inside the 5-minute margin
    expect((await service.accessToken('RT')).accessToken).toBe('AT2');
    now += 56 * 60_000;
    await expect(service.accessToken('RT')).rejects.toMatchObject({ reason: 'signed-out' });
    await expect(service.accessToken(undefined)).rejects.toBeInstanceOf(GdriveAuthError);
  });

  it('a restic round asks Google again once the token was confirmed over a minute ago — a revoked sign-in is caught before restic runs', async () => {
    const { service, calls } = make([
      () => ({ body: { access_token: 'AT1', expires_in: 3600 } }),
      () => ({ status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } }),
    ]);
    expect((await service.rcloneToken('RT')).accessToken).toBe('AT1');
    now += 30_000;
    expect((await service.rcloneToken('RT')).accessToken).toBe('AT1'); // confirmed 30 s ago
    expect(calls).toHaveLength(1);
    now += 31_000; // the cached token still has ~59 minutes, but its confirmation is stale
    await expect(service.rcloneToken('RT')).rejects.toMatchObject({ reason: 'signed-out' });
    expect(calls).toHaveLength(2);
  });

  it('concurrent refreshes of one sign-in share a single request', async () => {
    const { service, calls } = make([() => ({ body: { access_token: 'AT', expires_in: 3600 } })]);
    const [a, b] = await Promise.all([service.rcloneToken('RT'), service.rcloneToken('RT')]);
    expect(a.accessToken).toBe('AT');
    expect(b.accessToken).toBe('AT');
    expect(calls).toHaveLength(1);
  });

  it('a sign-in cancelled while Google is answering stays cancelled', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { service } = make([
      deviceCode,
      async () => {
        await gate;
        return { body: { access_token: 'AT', refresh_token: 'RT', expires_in: 3599 } };
      },
    ]);
    const started = await service.startLogin();
    if (!started.ok) throw new Error('start failed');
    now += 5000;
    const poll = service.pollLogin(started.loginId);
    service.cancelLogin(started.loginId);
    release();
    expect(await poll).toEqual({ state: 'unknown-login' });
    expect(service.finishedLogin(started.loginId)).toBeNull();
    service.resetForTests();
  });

  it('an unreachable token endpoint is a network failure', async () => {
    const { service } = make([
      () => {
        throw new TypeError('fetch failed');
      },
    ]);
    await expect(service.accessToken('RT')).rejects.toMatchObject({ reason: 'network' });
  });

  it('creates a folder at the top of My Drive with a bearer token', async () => {
    const { service, calls } = make([
      () => ({ body: { access_token: 'AT', expires_in: 3600 } }),
      () => ({ body: { id: 'newFolder', name: 'Hammoc Backup' } }),
    ]);
    expect(await service.createFolder('RT', 'Hammoc Backup')).toEqual({ id: 'newFolder', name: 'Hammoc Backup' });
    expect(calls[1].auth).toBe('Bearer AT');
    expect(JSON.parse(calls[1].body!)).toEqual({ name: 'Hammoc Backup', mimeType: 'application/vnd.google-apps.folder' });
  });
});
