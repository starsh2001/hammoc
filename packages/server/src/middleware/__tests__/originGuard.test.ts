/**
 * Origin guard tests — state-changing API requests and WebSocket handshakes
 * must come from Hammoc's own origin.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request, Response, NextFunction } from 'express';

const corsState = vi.hoisted(() => ({ origin: false as string | boolean }));

vi.mock('../../config/index.js', () => ({
  config: {
    get cors() {
      return { origin: corsState.origin, credentials: true };
    },
  },
}));

const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ error: vi.fn(), warn: warnSpy, info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }),
}));

import { isAllowedRequestOrigin, originGuard, allowSocketRequest, resetOriginWarningsForTests } from '../originGuard.js';

function mockReq(method: string, path: string, headers: Record<string, string>): Request {
  return { method, path, headers, t: (key: string) => key } as unknown as Request;
}

function mockRes(): Response {
  const res: Partial<Response> = {};
  res.status = vi.fn().mockReturnThis();
  res.json = vi.fn().mockReturnThis();
  return res as Response;
}

describe('isAllowedRequestOrigin', () => {
  beforeEach(() => {
    corsState.origin = false;
  });

  it('allows requests without an Origin (CLI tools, the launcher)', () => {
    expect(isAllowedRequestOrigin({ host: 'localhost:3000' })).toBe(true);
  });

  it('allows the same origin', () => {
    expect(isAllowedRequestOrigin({ origin: 'http://localhost:3000', host: 'localhost:3000' })).toBe(true);
    expect(isAllowedRequestOrigin({ origin: 'https://hammoc.example.com', host: 'hammoc.example.com' })).toBe(true);
    expect(isAllowedRequestOrigin({ origin: 'https://hammoc.example.com', host: 'hammoc.example.com:443' })).toBe(true);
  });

  it('blocks another port on the same host — same site, different origin', () => {
    expect(isAllowedRequestOrigin({ origin: 'http://localhost:5173', host: 'localhost:3000' })).toBe(false);
  });

  it('blocks another subdomain and other sites', () => {
    expect(isAllowedRequestOrigin({ origin: 'https://blog.example.com', host: 'hammoc.example.com' })).toBe(false);
    expect(isAllowedRequestOrigin({ origin: 'https://evil.test', host: 'hammoc.example.com' })).toBe(false);
  });

  it('blocks opaque and malformed origins', () => {
    expect(isAllowedRequestOrigin({ origin: 'null', host: 'localhost:3000' })).toBe(false);
    expect(isAllowedRequestOrigin({ origin: 'not a url', host: 'localhost:3000' })).toBe(false);
  });

  // RU-06.1 v2 verify19 신규-A: a Hammoc tab still carrying 1.9.0's `no-referrer`
  // policy sends its own HTML-preview form POST as `Origin: null`. Only the browser's
  // Fetch Metadata (which pages cannot set) can tell it apart from a masked attacker.
  it('allows a hidden origin only when the browser says the request started on this origin', () => {
    expect(isAllowedRequestOrigin({ origin: 'null', host: 'localhost:3000', 'sec-fetch-site': 'same-origin' })).toBe(true);
    // Another port on the same host, an opaque sandbox or data: document, a direct navigation.
    for (const site of ['same-site', 'cross-site', 'none']) {
      expect(isAllowedRequestOrigin({ origin: 'null', host: 'localhost:3000', 'sec-fetch-site': site }), site).toBe(false);
    }
    // No Fetch Metadata — plain-HTTP LAN address, old browser: nothing to tell them apart.
    expect(isAllowedRequestOrigin({ origin: 'null', host: '192.168.0.10:3000' })).toBe(false);
  });

  it('does not let Fetch Metadata vouch for a real origin from elsewhere', () => {
    expect(
      isAllowedRequestOrigin({ origin: 'http://localhost:5173', host: 'localhost:3000', 'sec-fetch-site': 'same-origin' }),
    ).toBe(false);
  });

  it('allows the address a Host-rewriting proxy reports in X-Forwarded-Host', () => {
    expect(
      isAllowedRequestOrigin({
        origin: 'https://hammoc.example.com',
        host: '127.0.0.1:3000',
        'x-forwarded-host': 'hammoc.example.com',
      }),
    ).toBe(true);
  });

  it('allows the configured CORS_ORIGIN', () => {
    corsState.origin = 'https://hammoc.example.com/';
    expect(isAllowedRequestOrigin({ origin: 'https://hammoc.example.com', host: '127.0.0.1:3000' })).toBe(true);
    expect(isAllowedRequestOrigin({ origin: 'https://other.example.com', host: '127.0.0.1:3000' })).toBe(false);
  });

  it('allows everything in development (origin reflection on)', () => {
    corsState.origin = true;
    expect(isAllowedRequestOrigin({ origin: 'http://localhost:5173', host: 'localhost:3000' })).toBe(true);
  });
});

describe('originGuard (REST)', () => {
  let next: NextFunction;

  beforeEach(() => {
    corsState.origin = false;
    next = vi.fn();
  });

  afterEach(() => {
    resetOriginWarningsForTests();
  });

  it('lets reads through regardless of Origin', () => {
    const res = mockRes();
    originGuard(mockReq('GET', '/api/projects', { origin: 'http://localhost:5173', host: 'localhost:3000' }), res, next);
    expect(next).toHaveBeenCalled();
  });

  it('refuses a cross-origin POST to the API', () => {
    const res = mockRes();
    originGuard(mockReq('POST', '/api/server/restart', { origin: 'http://localhost:5173', host: 'localhost:3000' }), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: { code: 'ORIGIN_NOT_ALLOWED', message: 'auth.origin.notAllowed' },
    });
  });

  it('judges the API prefix case-insensitively', () => {
    const res = mockRes();
    originGuard(mockReq('DELETE', '/API/projects/x', { origin: 'http://localhost:5173', host: 'localhost:3000' }), res, next);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('warns about a hidden origin without a proxy remedy that cannot help', () => {
    warnSpy.mockClear();
    const res = mockRes();
    originGuard(mockReq('POST', '/api/projects/demo/fs/html-preview', { origin: 'null', host: 'localhost:3000', 'sec-fetch-site': 'same-site' }), res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const message = String(warnSpy.mock.calls[0][0]);
    expect(message).toContain('hidden origin');
    expect(message).not.toContain('--cors-origin');
  });

  it('lets an old Hammoc tab\'s preview POST through with a same-origin Fetch Metadata', () => {
    const res = mockRes();
    originGuard(mockReq('POST', '/api/projects/demo/fs/html-preview', { origin: 'null', host: 'localhost:3000', 'sec-fetch-site': 'same-origin' }), res, next);
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('lets same-origin and Origin-less writes through', () => {
    originGuard(mockReq('POST', '/api/auth/login', { origin: 'http://localhost:3000', host: 'localhost:3000' }), mockRes(), next);
    originGuard(mockReq('POST', '/api/auth/login', { host: 'localhost:3000' }), mockRes(), next);
    expect(next).toHaveBeenCalledTimes(2);
  });
});

describe('allowSocketRequest (WebSocket handshake)', () => {
  beforeEach(() => {
    corsState.origin = false;
  });

  it('refuses a handshake from another origin', () => {
    const callback = vi.fn();
    allowSocketRequest({ headers: { origin: 'http://localhost:5173', host: 'localhost:3000' } } as never, callback);
    expect(callback).toHaveBeenCalledWith('Origin not allowed', false);
  });

  it('judges a hidden-origin handshake by Fetch Metadata the same way', () => {
    const refused = vi.fn();
    allowSocketRequest({ headers: { origin: 'null', host: 'localhost:3000', 'sec-fetch-site': 'same-site' } } as never, refused);
    expect(refused).toHaveBeenCalledWith('Origin not allowed', false);
    const accepted = vi.fn();
    allowSocketRequest({ headers: { origin: 'null', host: 'localhost:3000', 'sec-fetch-site': 'same-origin' } } as never, accepted);
    expect(accepted).toHaveBeenCalledWith(null, true);
  });

  it('accepts a same-origin handshake', () => {
    const callback = vi.fn();
    allowSocketRequest({ headers: { origin: 'http://localhost:3000', host: 'localhost:3000' } } as never, callback);
    expect(callback).toHaveBeenCalledWith(null, true);
  });
});
