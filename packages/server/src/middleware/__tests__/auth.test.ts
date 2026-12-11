/**
 * Authentication Middleware Tests
 * [Source: Story 2.5 - Task 6]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Request, Response, NextFunction } from 'express';
import { authMiddleware, authMiddlewareWithExclusions } from '../auth.js';
import { AUTH_ERROR_CODES, AUTH_ERROR_MESSAGES } from '@hammoc/shared';

// Sessions stamped with a stale secret version never reach this middleware —
// the session middleware drops them (see session.test.ts).

// Mock request factory
function mockReq(
  session: { authenticated?: boolean; secretVersion?: number } | null | undefined,
  path: string,
  method: string = 'GET'
): Request {
  return {
    session,
    path,
    method,
  } as unknown as Request;
}

// Mock response factory
function mockRes(): Response {
  const res: Partial<Response> = {};
  res.status = vi.fn().mockReturnThis();
  res.json = vi.fn().mockReturnThis();
  return res as Response;
}

describe('authMiddleware', () => {
  let next: NextFunction;

  beforeEach(() => {
    next = vi.fn();
  });

  it('calls next() for authenticated session', () => {
    const req = mockReq({ authenticated: true, secretVersion: 1 }, '/api/projects');
    const res = mockRes();

    authMiddleware(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('returns 401 for unauthenticated session (null)', () => {
    const req = mockReq(null, '/api/projects');
    const res = mockRes();

    authMiddleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: {
        code: AUTH_ERROR_CODES.UNAUTHORIZED,
        message: AUTH_ERROR_MESSAGES.UNAUTHORIZED,
      },
    });
  });

  it('returns 401 for unauthenticated session (authenticated: false)', () => {
    const req = mockReq({ authenticated: false }, '/api/projects');
    const res = mockRes();

    authMiddleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('returns 401 for undefined session', () => {
    const req = mockReq(undefined, '/api/projects');
    const res = mockRes();

    authMiddleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });
});

describe('authMiddlewareWithExclusions', () => {
  let next: NextFunction;

  beforeEach(() => {
    next = vi.fn();
  });

  describe('public routes (AC4)', () => {
    it('skips authentication for /api/auth/login', () => {
      const req = mockReq(null, '/api/auth/login');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('skips authentication for /api/auth/status', () => {
      const req = mockReq(null, '/api/auth/status');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    // RU-06.1 v2 verify13 신규-A: logout only clears the session, so it must
    // answer a session that is already gone instead of 401.
    it('skips authentication for /api/auth/logout', () => {
      const req = mockReq(null, '/api/auth/logout');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('skips authentication for /api/health', () => {
      const req = mockReq(null, '/api/health');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });
  });

  describe('static files (AC5)', () => {
    it('skips authentication for static file paths', () => {
      const req = mockReq(null, '/index.html');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('skips authentication for root path', () => {
      const req = mockReq(null, '/');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('skips authentication for assets path', () => {
      const req = mockReq(null, '/assets/main.js');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });
  });

  describe('protected routes (AC1)', () => {
    it('requires authentication for /api/projects', () => {
      const req = mockReq(null, '/api/projects');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });

    it('allows authenticated access to /api/projects', () => {
      const req = mockReq({ authenticated: true, secretVersion: 1 }, '/api/projects');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('requires authentication for /api/sessions', () => {
      const req = mockReq(null, '/api/sessions');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
    });
  });

  // RU-13 fix: Express routes match case-insensitively, so the API/static
  // split must too — `/API/...` used to walk straight past auth as a "static
  // file" and reach every mounted router.
  describe('case-insensitive path judgment', () => {
    it.each(['/API/projects/x/fs/read', '/Api/projects', '/aPi/config/api-key'])(
      'requires authentication for %s',
      (path) => {
        const req = mockReq(null, path);
        const res = mockRes();

        authMiddlewareWithExclusions(req, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(401);
      },
    );

    it('still treats uppercase public routes as public', () => {
      const req = mockReq(null, '/API/auth/login');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });
  });

  describe('launcher token bypass (loopback + /api/server only)', () => {
    const ORIG_TOKEN = process.env.HAMMOC_LAUNCHER_TOKEN;

    afterEach(() => {
      if (ORIG_TOKEN === undefined) delete process.env.HAMMOC_LAUNCHER_TOKEN;
      else process.env.HAMMOC_LAUNCHER_TOKEN = ORIG_TOKEN;
    });

    function launcherReq(
      path: string,
      token: string | undefined,
      remoteAddress: string,
      extraHeaders: Record<string, string> = {}
    ): Request {
      return {
        session: null,
        path,
        method: 'POST',
        headers: { ...(token ? { 'x-hammoc-launcher-token': token } : {}), ...extraHeaders },
        socket: { remoteAddress },
      } as unknown as Request;
    }

    it('rejects a loopback call relayed by a proxy or tunnel on this machine', () => {
      process.env.HAMMOC_LAUNCHER_TOKEN = 'secret-token';
      const req = launcherReq('/api/server/update', 'secret-token', '127.0.0.1', {
        'x-forwarded-for': '203.0.113.5',
      });
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
    });

    it('allows a loopback /api/server call with the matching token', () => {
      process.env.HAMMOC_LAUNCHER_TOKEN = 'secret-token';
      const req = launcherReq('/api/server/update', 'secret-token', '127.0.0.1');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('rejects a wrong token', () => {
      process.env.HAMMOC_LAUNCHER_TOKEN = 'secret-token';
      const req = launcherReq('/api/server/update', 'wrong-token', '127.0.0.1');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
    });

    it('rejects the token outside /api/server paths', () => {
      process.env.HAMMOC_LAUNCHER_TOKEN = 'secret-token';
      const req = launcherReq('/api/projects', 'secret-token', '127.0.0.1');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
    });

    it('rejects the token from a LAN (non-loopback) address', () => {
      process.env.HAMMOC_LAUNCHER_TOKEN = 'secret-token';
      const req = launcherReq('/api/server/update', 'secret-token', '192.168.0.10');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
    });

    it('rejects any token header when the server is not launcher-managed', () => {
      delete process.env.HAMMOC_LAUNCHER_TOKEN;
      const req = launcherReq('/api/server/update', 'secret-token', '127.0.0.1');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
    });
  });

  describe('CORS preflight (OPTIONS)', () => {
    it('skips authentication for OPTIONS requests', () => {
      const req = mockReq(null, '/api/projects', 'OPTIONS');
      const res = mockRes();

      authMiddlewareWithExclusions(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });
  });
});
