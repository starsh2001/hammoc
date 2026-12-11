/**
 * /api/debug runtime gate under HAMMOC_DEBUG (Story BS-6, RU-13.1 v2 #43).
 *
 * The stored debugTestEndpoints preference wins; ENABLE_TEST_ENDPOINTS is only the default
 * when it is unset — so an explicit OFF closes routes the env var opened (it used to be
 * `pref || env`, which no OFF could close).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.mock('../../handlers/websocket.js', () => ({
  getIO: vi.fn(() => ({ emit: vi.fn() })),
  setChainDrainFailureInjection: vi.fn(),
}));

const readPreferences = vi.fn();
vi.mock('../../services/preferencesService.js', () => ({
  preferencesService: { readPreferences: () => readPreferences() },
}));

import debugRoutes, { debugEndpointsGuard } from '../debug.js';

describe('debugEndpointsGuard — preference first, env default (RU-13.1 v2 #43)', () => {
  const ORIG = process.env.ENABLE_TEST_ENDPOINTS;
  let app: express.Application;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/debug', debugEndpointsGuard, debugRoutes);
  });

  afterEach(() => {
    if (ORIG === undefined) delete process.env.ENABLE_TEST_ENDPOINTS;
    else process.env.ENABLE_TEST_ENDPOINTS = ORIG;
    readPreferences.mockReset();
  });

  async function status(pref: boolean | undefined, env: string | undefined): Promise<number> {
    if (env === undefined) delete process.env.ENABLE_TEST_ENDPOINTS;
    else process.env.ENABLE_TEST_ENDPOINTS = env;
    readPreferences.mockResolvedValue(pref === undefined ? {} : { debugTestEndpoints: pref });
    const res = await request(app).get('/api/debug/no-such-route');
    if (res.status === 403) expect(res.body.error.code).toBe('DEBUG_ENDPOINTS_DISABLED');
    return res.status;
  }

  it('unset preference + ENABLE_TEST_ENDPOINTS=true → passes through to the routes', async () => {
    expect(await status(undefined, 'true')).toBe(404);
  });

  it('stored OFF closes the routes even with ENABLE_TEST_ENDPOINTS=true', async () => {
    expect(await status(false, 'true')).toBe(403);
  });

  it('stored ON opens the routes without the env var', async () => {
    expect(await status(true, undefined)).toBe(404);
  });

  it('neither set → closed', async () => {
    expect(await status(undefined, undefined)).toBe(403);
  });
});
