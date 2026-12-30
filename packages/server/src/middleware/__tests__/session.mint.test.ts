/**
 * ISSUE-193: the in-process session cookie (the G2 module's loopback client) passes the same
 * session gate as a login, and stops passing after a password change bumps the secret version.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../services/authConfigService.js', () => {
  let version = 1;
  return {
    AuthConfigService: class {
      async getSessionSecret() {
        return 'test-session-secret';
      }
    },
    getCurrentSecretVersion: () => version,
    __bump: () => {
      version += 1;
    },
  };
});

import { createSessionMiddleware, mintAuthenticatedSessionCookie } from '../session.js';
import * as authConfig from '../../services/authConfigService.js';

async function sessionOf(cookie: string) {
  const mw = await createSessionMiddleware();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const req: any = { headers: { cookie }, connection: {}, socket: {} };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res: any = { getHeader() {}, setHeader() {}, writeHead() {} };
  await new Promise<void>((resolve) => mw(req, res, () => resolve()));
  return req.session;
}

describe('mintAuthenticatedSessionCookie', () => {
  it('issues a signed cookie that the session gate reads as authenticated', async () => {
    const cookie = await mintAuthenticatedSessionCookie();
    expect(cookie).toMatch(/=.+; .+\.sig=/);
    expect((await sessionOf(cookie))?.authenticated).toBe(true);
  });

  it('a tampered cookie is not authenticated', async () => {
    const cookie = await mintAuthenticatedSessionCookie();
    const tampered = cookie.replace(/=([^;]+);/, (_m, v: string) => `=${v.slice(0, -2)}AA;`);
    expect((await sessionOf(tampered))?.authenticated).not.toBe(true);
  });

  it('a password change (secret version bump) invalidates it, like a browser session', async () => {
    const cookie = await mintAuthenticatedSessionCookie();
    (authConfig as unknown as { __bump: () => void }).__bump();
    expect((await sessionOf(cookie))?.authenticated).not.toBe(true);
    expect((await sessionOf(await mintAuthenticatedSessionCookie()))?.authenticated).toBe(true);
  });
});
