/**
 * Authentication Middleware
 * Validates session authentication for protected routes
 * [Source: Story 2.5 - Task 1, 2]
 */

import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { AUTH_ERROR_CODES, AUTH_ERROR_MESSAGES } from '@hammoc/shared';
import { extractRequestIP, hasForwardingHeaders, isLoopbackIP } from '../utils/networkUtils.js';

/**
 * Public routes that don't require authentication (AC4) — the ones a client
 * must be able to call when it has no valid session. Logout belongs here: it
 * only clears the session, and signing out of a session that already ended
 * (a password change here or on another device) has the same result, so it
 * answers success instead of 401. The origin guard still runs after this gate
 * and refuses a cross-origin logout.
 */
const PUBLIC_ROUTES = [
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/status',
  '/api/auth/setup',
  '/api/health',
];

/**
 * Launcher control-channel header. A desktop launcher that spawns this server
 * passes a random token via the HAMMOC_LAUNCHER_TOKEN env var and echoes it
 * back in this header to call /api/server/* without a web login session.
 */
const LAUNCHER_TOKEN_HEADER = 'x-hammoc-launcher-token';

/**
 * Check whether a request is an authorized launcher control call.
 * Requires all of: HAMMOC_LAUNCHER_TOKEN set (server is launcher-managed),
 * path scoped to /api/server, matching token header (constant-time compare),
 * and a strict loopback peer — LAN IPs are NOT trusted for this bypass. A
 * request carrying proxy forwarding headers came through a reverse proxy or
 * tunnel on this machine on behalf of someone else, so it is not the launcher.
 */
function isLauncherRequest(req: Request): boolean {
  const expected = process.env.HAMMOC_LAUNCHER_TOKEN;
  if (!expected) return false;
  if (!req.path.toLowerCase().startsWith('/api/server')) return false;
  const provided = req.headers?.[LAUNCHER_TOKEN_HEADER];
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  if (!crypto.timingSafeEqual(a, b)) return false;
  if (hasForwardingHeaders(req.headers)) return false;
  return isLoopbackIP(extractRequestIP(req));
}

/**
 * API request authentication middleware
 * Checks session cookie authenticated state
 */
export function authMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  // The session middleware has already dropped sessions issued before the
  // latest password change (stale secret version), so `authenticated` here
  // means a session that is valid right now.
  if (req.session?.authenticated) {
    return next();
  }

  res.status(401).json({
    error: {
      code: AUTH_ERROR_CODES.UNAUTHORIZED,
      message: AUTH_ERROR_MESSAGES.UNAUTHORIZED,
    },
  });
}

/**
 * Authentication middleware with route exclusions
 * Skips authentication for public routes and static files
 * [Source: Story 2.5 - Task 2]
 */
export function authMiddlewareWithExclusions(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  // CORS preflight (OPTIONS) requests are handled by cors middleware before auth
  // Note: cors middleware is applied before auth middleware in the middleware chain
  if (req.method === 'OPTIONS') {
    return next();
  }

  // Express mounts routes case-insensitively by default, so the API/static
  // split below must be judged on a case-normalized path — a literal
  // `startsWith('/api/')` let `/API/...` pass as a "static file" straight
  // into every mounted router with no auth at all.
  const normalizedPath = req.path.toLowerCase();

  // Public routes skip authentication
  if (PUBLIC_ROUTES.some((route) => normalizedPath === route)) {
    return next();
  }

  // Static files skip authentication (non-api paths) (AC5)
  if (!normalizedPath.startsWith('/api/')) {
    return next();
  }

  // Launcher control calls (loopback + token) skip cookie auth for /api/server/*
  if (isLauncherRequest(req)) {
    return next();
  }

  return authMiddleware(req, res, next);
}
