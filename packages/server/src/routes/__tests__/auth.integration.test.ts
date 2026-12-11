/**
 * Auth Integration Tests
 * [Source: Story 2.5 - Task 7]
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Express } from 'express';

// Secret version as the server sees it — bumping it simulates a password change.
const versionState = vi.hoisted(() => ({ current: 1 }));

// Mock AuthConfigService before importing app
vi.mock('../../services/authConfigService.js', () => ({
  getCurrentSecretVersion: () => versionState.current,
  AuthConfigService: vi.fn().mockImplementation(() => ({
    getSessionSecret: vi.fn().mockResolvedValue('test-secret-key-for-integration-tests'),
    verifyPassword: vi.fn().mockResolvedValue(true),
    isPasswordConfigured: vi.fn().mockReturnValue(true),
  })),
}));

// Mock rateLimiter
vi.mock('../../services/rateLimiter.js', () => ({
  rateLimiter: {
    canAttempt: vi.fn().mockReturnValue({ allowed: true }),
    recordAttempt: vi.fn(),
    recordFailure: vi.fn(),
    reset: vi.fn(),
  },
}));

import { createApp } from '../../app.js';
import { config } from '../../config/index.js';

describe('Auth Integration Tests', () => {
  let app: Express;

  beforeAll(async () => {
    app = await createApp();
  });

  afterAll(() => {
    vi.clearAllMocks();
  });

  describe('Public Routes (AC4)', () => {
    it('[HIGH] GET /api/auth/status - accessible without auth, returns authenticated: false', async () => {
      const response = await request(app)
        .get('/api/auth/status')
        .expect(200);

      expect(response.body).toEqual({ authenticated: false, passwordConfigured: true });
    });

    it('[HIGH] GET /api/health - accessible without auth', async () => {
      const response = await request(app)
        .get('/api/health')
        .expect(200);

      expect(response.body.status).toBe('healthy');
      // The version tells a scanner which known flaws to try — signed-in only.
      expect(response.body.version).toBeUndefined();
    });

    // RU-06.1 v2 verify13 신규-A: signing out of a session that is already over
    // (no cookie, or one a password change invalidated) must succeed — the
    // result is the same signed-out state, and the client fires it right after
    // its own password change.
    it('[HIGH] POST /api/auth/logout - succeeds without a session', async () => {
      const response = await request(app).post('/api/auth/logout').expect(200);
      expect(response.body.success).toBe(true);
    });

    it('[HIGH] POST /api/auth/logout - with a session a password change ended, succeeds and clears the cookie', async () => {
      const agent = request.agent(app);
      await agent.post('/api/auth/login').send({ password: 'test-password' }).expect(200);

      versionState.current = 2;
      try {
        const response = await agent.post('/api/auth/logout').expect(200);
        expect(response.body.success).toBe(true);
        const setCookie = ([] as string[]).concat(response.headers['set-cookie'] ?? []);
        expect(setCookie.some((c) => /expires=Thu, 01 Jan 1970/i.test(c))).toBe(true);
      } finally {
        versionState.current = 1;
      }
    });

    it('[HIGH] POST /api/auth/logout - a cross-origin request is still refused by the origin guard', async () => {
      const previous = config.cors.origin;
      // Tests run outside production, where CORS reflects every origin.
      (config.cors as { origin: unknown }).origin = false;
      try {
        const response = await request(app)
          .post('/api/auth/logout')
          .set('Origin', 'http://localhost:59999')
          .expect(403);
        expect(response.body.error.code).toBe('ORIGIN_NOT_ALLOWED');
      } finally {
        (config.cors as { origin: unknown }).origin = previous;
      }
    });

    it('[MEDIUM] POST /api/auth/login - accessible without auth', async () => {
      const response = await request(app)
        .post('/api/auth/login')
        .send({ password: 'test-password' })
        .expect(200);

      expect(response.body.success).toBe(true);
    });
  });

  describe('Protected Routes (AC1)', () => {
    it('[HIGH] GET /api/cli-status - returns 401 without auth', async () => {
      const response = await request(app)
        .get('/api/cli-status')
        .expect(401);

      expect(response.body.error.code).toBe('UNAUTHORIZED');
      expect(response.body.error.message).toBe('Authentication required');
    });
  });

  describe('CORS Preflight (OPTIONS)', () => {
    it('[MEDIUM] OPTIONS /api/cli-status - passes without auth', async () => {
      const response = await request(app)
        .options('/api/cli-status')
        .set('Origin', 'http://localhost:5173')
        .set('Access-Control-Request-Method', 'GET');

      // RU-13 fix: production default no longer reflects arbitrary origins
      // with credentials (any same-site page on another port could call the
      // authenticated API). The auth property under test is unchanged: the
      // preflight must never be BLOCKED by auth.
      expect([200, 204]).toContain(response.status);
      expect(response.status).not.toBe(401);
      // No reflected ACAO without an explicit CORS_ORIGIN in production mode.
      if (process.env.NODE_ENV === 'production' && !process.env.CORS_ORIGIN) {
        expect(response.headers['access-control-allow-origin']).toBeUndefined();
      } else {
        expect(response.headers['access-control-allow-origin']).toBeDefined();
      }
    });
  });

  describe('Authenticated Access', () => {
    it('[HIGH] GET /api/auth/status after login - returns authenticated: true', async () => {
      const agent = request.agent(app);

      // Login first
      await agent
        .post('/api/auth/login')
        .send({ password: 'test-password' })
        .expect(200);

      // Check status with session cookie
      const response = await agent
        .get('/api/auth/status')
        .expect(200);

      expect(response.body).toEqual({ authenticated: true, passwordConfigured: true });
    });

    it('[HIGH] a password change ends sessions issued before it', async () => {
      const agent = request.agent(app);
      await agent.post('/api/auth/login').send({ password: 'test-password' }).expect(200);
      await agent.get('/api/cli-status').expect(200);

      versionState.current = 2; // the password was changed elsewhere
      try {
        await agent.get('/api/cli-status').expect(401);
      } finally {
        versionState.current = 1;
      }
    });

    it('[HIGH] signing in again while still carrying the stale cookie starts a working session', async () => {
      const agent = request.agent(app);
      await agent.post('/api/auth/login').send({ password: 'test-password' }).expect(200);

      versionState.current = 2;
      try {
        // The first request after the change is the sign-in itself — the stale
        // cookie rides along and the session middleware has already dropped it.
        await agent.post('/api/auth/login').send({ password: 'test-password' }).expect(200);
        const status = await agent.get('/api/auth/status').expect(200);
        expect(status.body.authenticated).toBe(true);
        await agent.get('/api/cli-status').expect(200);
      } finally {
        versionState.current = 1;
      }
    });

    it('[MEDIUM] GET /api/health after login - includes the package metadata', async () => {
      const agent = request.agent(app);
      await agent.post('/api/auth/login').send({ password: 'test-password' }).expect(200);

      const response = await agent.get('/api/health').expect(200);

      expect(response.body.status).toBe('healthy');
      expect(typeof response.body.version).toBe('string');
    });

    it('[HIGH] GET /api/cli-status after login - returns 200', async () => {
      const agent = request.agent(app);

      // Login first
      await agent
        .post('/api/auth/login')
        .send({ password: 'test-password' })
        .expect(200);

      // Access protected route with session cookie
      const response = await agent
        .get('/api/cli-status')
        .expect(200);

      expect(response.body).toBeDefined();
    });
  });

  describe('Response Compression (ISSUE-139)', () => {
    // `compression` marks every response it handles with `Vary: Accept-Encoding`,
    // including ones below its size threshold. That makes the header a reliable
    // witness for "did the compressor see this response" without needing a payload
    // big enough to actually compress.
    it('[HIGH] API responses pass through the compressor', async () => {
      const response = await request(app)
        .get('/api/health')
        .set('Accept-Encoding', 'gzip')
        .expect(200);

      expect(response.headers['vary']).toContain('Accept-Encoding');
    });

    it('[HIGH] the MCP endpoint stays OUT of the compressor (its responses are SSE)', async () => {
      // A compressor in front of an event stream buffers it into silence, so the
      // middleware is deliberately registered AFTER the MCP mount. Reordering the
      // two would leave the engine's MCP channel hanging with no error to explain
      // it — this pins the order. The route answers 401 without the loopback token,
      // which is enough: the response still came from the MCP handler, below which
      // the compressor is never reached.
      const response = await request(app)
        .post('/mcp')
        .set('Accept-Encoding', 'gzip');

      expect(response.headers['vary'] ?? '').not.toContain('Accept-Encoding');
    });
  });

  // RU-06.1 v2 verify19 신규-A: a Hammoc tab opened under 1.9.0 keeps that server's
  // `no-referrer` policy until reloaded, so its HTML-preview form POST arrives as
  // `Origin: null`. The browser's Fetch Metadata tells it apart from a masked page
  // on another port of the same site, which must stay refused.
  describe('Hidden-origin form POSTs (Origin: null)', () => {
    const previewPath = '/api/projects/demo/fs/html-preview';

    it('[HIGH] serves the preview when the browser says the POST started on this origin', async () => {
      const agent = request.agent(app);
      await agent.post('/api/auth/login').send({ password: 'test-password' }).expect(200);
      const response = await agent
        .post(previewPath)
        .set('Origin', 'null')
        .set('Sec-Fetch-Site', 'same-origin')
        .type('form')
        .send({ content: '<html><head></head><body>hi</body></html>' });
      expect(response.status).toBe(200);
      expect(response.text).toContain('hi');
    });

    it('[HIGH] refuses the same POST from another page of the same site', async () => {
      const agent = request.agent(app);
      await agent.post('/api/auth/login').send({ password: 'test-password' }).expect(200);
      for (const site of ['same-site', 'cross-site']) {
        const response = await agent
          .post(previewPath)
          .set('Origin', 'null')
          .set('Sec-Fetch-Site', site)
          .type('form')
          .send({ content: '<html></html>' });
        expect(response.status, site).toBe(403);
        expect(response.body.error.code, site).toBe('ORIGIN_NOT_ALLOWED');
      }
      const bare = await agent.post(previewPath).set('Origin', 'null').type('form').send({ content: '<html></html>' });
      expect(bare.status).toBe(403);
    });
  });

  describe('Static Files (AC5)', () => {
    it('[HIGH] non-API paths skip authentication', async () => {
      // Static file paths that don't start with /api/ should not return 401
      // Note: actual static files may not exist in test environment
      // We're testing that the middleware doesn't block, not that files are served
      const response = await request(app)
        .get('/some-static-path.js');

      // Should not be 401 (may be 404 if file doesn't exist, which is fine)
      expect(response.status).not.toBe(401);
    });
  });
});
