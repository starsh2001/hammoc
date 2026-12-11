/**
 * RU-06.2 v2 #26 (verify15 new-A) — every usage value that leaves the server says how long ago
 * it was read from the usage API (`checkedAgoMs`).
 *
 * The server knew when it last read usage (and stopped serving its cache as current past the
 * freshness bound), but sent bare numbers: a screen could neither show when a value was checked
 * nor tell numbers held over a throttle or an outage from current ones — and the client took any
 * arriving value as proof that probing worked again.
 *
 * Route and the real probe service together; only the credential read and the network are stubbed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { USAGE_FRESHNESS_MS } from '@hammoc/shared';
import type { SubscriptionRateLimit } from '@hammoc/shared';

vi.mock('../../services/accountInfoService.js', () => ({
  accountInfoService: { getCached: vi.fn(() => ({ account: null, fetchedAt: 0 })), refresh: vi.fn() },
}));

import accountRoutes from '../account.js';
import { rateLimitProbeService } from '../../services/rateLimitProbeService.js';
import { accountStorageService } from '../../services/accountStorageService.js';

const ok = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body });
const throttled = () => ({ ok: false, status: 429, headers: new Headers(), json: async () => ({}) });

type Internals = {
  readAccessToken: () => string | null;
  throttledUntil: number;
  consecutiveThrottles: number;
  inflightProbe: unknown;
  lastProbeResult: unknown;
  lastProbeAt: number;
  healthLastCheckedAt: number;
  broadcastFn: ((data: SubscriptionRateLimit) => void) | null;
  throttleBroadcastFn: ((until: number) => void) | null;
};
const svc = rateLimitProbeService as unknown as Internals;

describe('usage values carry their read age (RU-06.2 v2 #26)', () => {
  let t = 10_000_000;
  const app = express();
  app.use('/api/account', accountRoutes);

  beforeEach(() => {
    t = 10_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => t);
    vi.spyOn(svc, 'readAccessToken').mockImplementation(() => 'tok');
    vi.spyOn(accountStorageService, 'readCliIdentity').mockResolvedValue(null);
    svc.throttledUntil = 0;
    svc.consecutiveThrottles = 0;
    svc.inflightProbe = null;
    svc.lastProbeResult = null;
    svc.lastProbeAt = 0;
    svc.healthLastCheckedAt = 0;
    svc.broadcastFn = null;
    svc.throttleBroadcastFn = null;
  });

  afterEach(() => {
    rateLimitProbeService.stopPolling();
    svc.consecutiveThrottles = 0;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const usageBody = { five_hour: { utilization: 40, resets_at: 'r' } };

  it('a broadcast of a fresh read says it was read just now', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(usageBody)));
    const broadcast = vi.fn();
    svc.broadcastFn = broadcast;
    await rateLimitProbeService.probeAndBroadcast();
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast.mock.calls[0][0].checkedAgoMs).toBe(0);
  });

  it('the cached value says how old it is, and the cache itself is never stamped', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(usageBody)));
    await rateLimitProbeService.probe();
    t += 90_000;
    expect(rateLimitProbeService.getCachedResult()?.checkedAgoMs).toBe(90_000);
    t += 30_000;
    expect(rateLimitProbeService.getCachedResult()?.checkedAgoMs).toBe(120_000);
  });

  it('GET /usage answers the cached value with its age', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(usageBody)));
    await rateLimitProbeService.probe();
    t += 100_000;
    const res = await request(app).get('/api/account/usage');
    expect(res.body.rateLimit.fiveHour.utilization).toBeCloseTo(0.4);
    expect(res.body.rateLimit.checkedAgoMs).toBe(100_000);
  });

  it('a refresh that hit a 429 answers the held-over value with its age, not as a fresh read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(usageBody)));
    await rateLimitProbeService.probe();
    t += 60_000;
    vi.stubGlobal('fetch', vi.fn(async () => throttled()));
    const res = await request(app).post('/api/account/usage/refresh');
    expect(res.body.probeFailed).toBe(true);
    expect(res.body.throttledUntil).toBeGreaterThan(t);
    expect(res.body.rateLimit.checkedAgoMs).toBe(60_000);
  });

  it('a refresh that read the API answers age 0', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(usageBody)));
    const res = await request(app).post('/api/account/usage/refresh');
    expect(res.body.probeFailed).toBeUndefined();
    expect(res.body.rateLimit.checkedAgoMs).toBe(0);
  });

  it('the cache stops at the shared freshness bound the screens use', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(usageBody)));
    await rateLimitProbeService.probe();
    t += USAGE_FRESHNESS_MS;
    expect(rateLimitProbeService.getCachedResult()?.checkedAgoMs).toBe(USAGE_FRESHNESS_MS);
    t += 1;
    expect(rateLimitProbeService.getCachedResult()).toBeNull();
  });
});
