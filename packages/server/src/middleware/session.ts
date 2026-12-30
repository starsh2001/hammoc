/**
 * Session Middleware
 * cookie-session configuration for authentication
 * [Source: Story 2.2 - Task 4, Story 2.3 - Task 2, Story 2.4 - Task 2]
 */

import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import cookieSession from 'cookie-session';
import { RequestHandler } from 'express';
import { AuthConfigService, getCurrentSecretVersion } from '../services/authConfigService.js';

export const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Create session middleware with persisted secret
 * [Source: Story 2.4 - Task 2]
 *
 * @note cookie-session maxAge behavior:
 * - maxAge: number → expires after that many milliseconds
 * - maxAge: undefined → session cookie (expires on browser close)
 * - maxAge: 0 → immediate expiration (deletes cookie) - DO NOT USE!
 */
export async function createSessionMiddleware(): Promise<RequestHandler> {
  const parseSession = await createCookieSession();

  // One gate for every consumer of the session — REST routes, /api/auth/status
  // and the WebSocket handshake all read `session.authenticated` after this
  // runs. A session stamped with an older secret version was issued before the
  // latest password change: drop it here, so no consumer can forget the check.
  return (req, res, next) => {
    parseSession(req, res, (err?: unknown) => {
      if (err) {
        next(err);
        return;
      }
      const session = req.session;
      if (session?.authenticated && session.secretVersion !== getCurrentSecretVersion()) {
        req.session = null;
      }
      next();
    });
  };
}

/**
 * ISSUE-193: a signed, authenticated session cookie (`name=value; name.sig=…` Cookie header
 * form) for an in-process client of this server — the G2 accessory module, which talks to
 * Hammoc's REST and socket API over loopback exactly like the web screen does.
 *
 * Issued by the same cookie library and options a password login uses, so it passes the same
 * gate and adds no second way in: it is never sent anywhere but this process's own loopback
 * requests. Stamped with the current secret version, so a password change invalidates it like
 * every browser session — the holder mints a fresh one on its next 401.
 */
export async function mintAuthenticatedSessionCookie(): Promise<string> {
  const parseSession = await createCookieSession();
  const req = new IncomingMessage(new Socket());
  req.headers = {};
  const res = new ServerResponse(req);
  await new Promise<void>((resolve, reject) => {
    parseSession(req as never, res as never, (err?: unknown) => (err ? reject(err) : resolve()));
  });
  (req as unknown as { session: Record<string, unknown> }).session = {
    authenticated: true,
    secretVersion: getCurrentSecretVersion(),
  };
  // The library writes Set-Cookie when the headers go out; nothing is sent (no socket).
  res.writeHead(200);
  const setCookie = res.getHeader('set-cookie');
  const pairs = (Array.isArray(setCookie) ? setCookie : setCookie ? [String(setCookie)] : [])
    .map((c) => c.split(';')[0])
    .filter((c) => c.includes('='));
  if (pairs.length === 0) throw new Error('session cookie was not issued');
  return pairs.join('; ');
}

/** The cookie-session handler every session consumer shares (name, key, lifetime). */
async function createCookieSession(): Promise<RequestHandler> {
  const authConfig = new AuthConfigService();
  const secret = await authConfig.getSessionSecret();

  // Cookie name. SESSION_COOKIE_NAME lets a secondary instance on the same
  // hostname (e.g. a Docker test container alongside a host install) use a
  // distinct cookie so the two sessions don't overwrite each other.
  const cookieName = process.env.SESSION_COOKIE_NAME
    ?? (process.env.NODE_ENV === 'production'
      ? 'bmad-session'
      : `bmad-session-${process.env.PORT || '3000'}`);

  const parseSession = cookieSession({
    name: cookieName,
    keys: [secret],
    maxAge: THIRTY_DAYS_MS,
    httpOnly: true,
    sameSite: 'lax',
    // `secure` is deliberately left unset: the cookie library then marks the
    // cookie Secure exactly when the request arrived over HTTPS — Hammoc's own
    // TLS listener, or a TLS-terminating proxy whose X-Forwarded-Proto Express
    // trusts (see `trust proxy` in app.ts). Pinning it to a flag left the
    // cookie sendable over plain HTTP whenever TLS was not a proxy's.
  }) as unknown as RequestHandler;
  return parseSession;
}
