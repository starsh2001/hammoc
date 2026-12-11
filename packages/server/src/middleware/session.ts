/**
 * Session Middleware
 * cookie-session configuration for authentication
 * [Source: Story 2.2 - Task 4, Story 2.3 - Task 2, Story 2.4 - Task 2]
 */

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
