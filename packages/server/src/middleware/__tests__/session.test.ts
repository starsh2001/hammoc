/**
 * Session Middleware Tests
 * [Source: Story 2.3 - Task 9, Story 2.4 - Task 2]
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { Express } from 'express';
import request from 'supertest';
import { createSessionMiddleware, THIRTY_DAYS_MS } from '../session';

const versionState = vi.hoisted(() => ({ current: 1 }));

// Mock AuthConfigService
vi.mock('../../services/authConfigService', () => ({
  AuthConfigService: vi.fn().mockImplementation(() => ({
    getSessionSecret: vi.fn().mockResolvedValue('mock-session-secret'),
  })),
  getCurrentSecretVersion: () => versionState.current,
}));

/** A tiny app around the real session middleware: sign in, then ask who we are. */
async function makeApp(): Promise<Express> {
  const app = express();
  // Same setting app.ts uses when TRUST_PROXY is off.
  app.set('trust proxy', 'loopback');
  app.use(await createSessionMiddleware());
  app.post('/login', (req, res) => {
    req.session!.authenticated = true;
    req.session!.secretVersion = versionState.current;
    res.json({ ok: true });
  });
  app.get('/whoami', (req, res) => {
    res.json({ authenticated: req.session?.authenticated === true });
  });
  return app;
}

describe('session middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    versionState.current = 1;
  });

  describe('configuration', () => {
    it('[HIGH] should have default maxAge of 30 days', () => {
      expect(THIRTY_DAYS_MS).toBe(30 * 24 * 60 * 60 * 1000);
    });

    it('[HIGH] should create async session middleware', async () => {
      const middleware = await createSessionMiddleware();
      expect(typeof middleware).toBe('function');
    });
  });

  describe('THIRTY_DAYS_MS constant', () => {
    it('should be exported and equal to 30 days in milliseconds', () => {
      const expectedMs = 30 * 24 * 60 * 60 * 1000;
      expect(THIRTY_DAYS_MS).toBe(expectedMs);
    });
  });

  // A password change bumps the secret version: cookies stamped before it —
  // other devices, stolen copies — stop working on the next request, for every
  // consumer of the session (REST, status, WebSocket handshake).
  describe('secret-version invalidation', () => {
    it('keeps a session stamped with the current version', async () => {
      const agent = request.agent(await makeApp());
      await agent.post('/login').expect(200);

      const res = await agent.get('/whoami').expect(200);
      expect(res.body.authenticated).toBe(true);
    });

    it('drops a session issued before the version moved, and clears its cookie', async () => {
      const agent = request.agent(await makeApp());
      await agent.post('/login').expect(200);

      versionState.current = 2;
      const res = await agent.get('/whoami').expect(200);
      expect(res.body.authenticated).toBe(false);
      expect(String(res.headers['set-cookie'] ?? '')).toMatch(/expires=Thu, 01 Jan 1970/i);
    });
  });

  // The Secure flag follows the transport the browser actually used.
  describe('Secure cookie flag', () => {
    it('is off for plain HTTP', async () => {
      const res = await request(await makeApp()).post('/login').expect(200);
      expect(String(res.headers['set-cookie'])).not.toMatch(/;\s*secure/i);
    });

    it('is on behind an HTTPS proxy on this machine', async () => {
      const res = await request(await makeApp())
        .post('/login')
        .set('X-Forwarded-Proto', 'https')
        .expect(200);
      expect(String(res.headers['set-cookie'])).toMatch(/;\s*secure/i);
    });
  });
});
