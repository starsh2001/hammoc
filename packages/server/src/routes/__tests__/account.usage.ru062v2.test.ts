/**
 * RU-06.2 v2 verify11 new-A — the usage reads must tell "the probe could not read the API right
 * now" apart from "there is no usage to show".
 *
 * Both used to answer a bare `rateLimit: null`: a refresh that hit a Retry-After-less 429 told
 * the settings page "no value", so it cleared bars the server still held a fresh value for, and
 * said "checking… shortly" for the 4–30 min the backoff lasted. And the backoff bound only the
 * poller — every REST read (screen open, reconnect catch-up, refresh, hammoc_usage_status) went
 * through it, drew another 429, and pushed the backoff further out.
 *
 * Route and the real probe service together; only the credential read and the network are stubbed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.mock('../../services/accountInfoService.js', () => ({
  accountInfoService: { getCached: vi.fn(() => ({ account: null, fetchedAt: 0 })), refresh: vi.fn() },
}));

import accountRoutes from '../account.js';
import { rateLimitProbeService } from '../../services/rateLimitProbeService.js';
import { accountStorageService } from '../../services/accountStorageService.js';

const POLL_MS = 120_000;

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
  throttleBroadcastFn: ((until: number) => void) | null;
};
const svc = rateLimitProbeService as unknown as Internals;

describe('usage reads — transient failure vs no value (RU-06.2 verify11 new-A)', () => {
  let t = 10_000_000;
  let token: string | null = 'tok';
  const app = express();
  app.use('/api/account', accountRoutes);

  beforeEach(() => {
    t = 10_000_000;
    token = 'tok';
    vi.spyOn(Date, 'now').mockImplementation(() => t);
    vi.spyOn(svc, 'readAccessToken').mockImplementation(() => token);
    vi.spyOn(accountStorageService, 'readCliIdentity').mockResolvedValue(null);
    svc.throttledUntil = 0;
    svc.consecutiveThrottles = 0;
    svc.inflightProbe = null;
    svc.lastProbeResult = null;
    svc.lastProbeAt = 0;
    svc.healthLastCheckedAt = 0;
    svc.throttleBroadcastFn = null;
  });

  afterEach(() => {
    rateLimitProbeService.stopPolling();
    svc.consecutiveThrottles = 0;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function primeWithSuccess(): Promise<void> {
    vi.stubGlobal('fetch', vi.fn(async () => ok({ five_hour: { utilization: 40, resets_at: 'r' } })));
    await rateLimitProbeService.probe();
    expect(rateLimitProbeService.getCachedResult()?.fiveHour?.utilization).toBeCloseTo(0.4);
  }

  it('a refresh throttled without Retry-After answers the fresh last value, flagged, with the backoff end', async () => {
    await primeWithSuccess();
    t += 60_000; // still inside the cache's freshness bound
    const fetchMock = vi.fn(async () => throttled());
    vi.stubGlobal('fetch', fetchMock);

    const res = await request(app).post('/api/account/usage/refresh');

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(res.body.probeFailed).toBe(true);
    // The same value GET /usage (and F5) serves — not a "no usage" verdict.
    expect(res.body.rateLimit?.fiveHour?.utilization).toBeCloseTo(0.4);
    // One header-less 429 → 4-min backoff, counted from this answer.
    expect(res.body.throttledUntil).toBe(t + 2 * POLL_MS);
  });

  it('inside the backoff a REST read does not call the usage API and does not grow the backoff', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => throttled()));
    await rateLimitProbeService.probe(); // header-less 429 → backoff
    expect(svc.consecutiveThrottles).toBe(1);
    const backoffEnd = t + 2 * POLL_MS;

    t += 60_000;
    const fetchMock = vi.fn(async () => throttled());
    vi.stubGlobal('fetch', fetchMock);
    const get = await request(app).get('/api/account/usage'); // cache empty → would probe
    const refresh = await request(app).post('/api/account/usage/refresh');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(svc.consecutiveThrottles).toBe(1);
    for (const res of [get, refresh]) {
      expect(res.body).toEqual({ rateLimit: null, throttledUntil: backoffEnd, probeFailed: true });
    }
    // The poller and the probes share one calculation: past the end, probing resumes.
    t = backoffEnd + 1;
    vi.stubGlobal('fetch', vi.fn(async () => ok({ five_hour: { utilization: 5, resets_at: 'r' } })));
    const after = await request(app).post('/api/account/usage/refresh');
    expect(after.body.probeFailed).toBeUndefined();
    expect(after.body.rateLimit?.fiveHour?.utilization).toBeCloseTo(0.05);
    expect(after.body.throttledUntil).toBeNull();
  });

  it('a header-less 429 announces the backoff end on the throttle broadcast', async () => {
    const throttleBroadcast = vi.fn();
    svc.throttleBroadcastFn = throttleBroadcast;
    vi.stubGlobal('fetch', vi.fn(async () => throttled()));

    await rateLimitProbeService.probe();

    expect(throttleBroadcast).toHaveBeenCalledWith(t + 2 * POLL_MS);
  });

  it('no credential is "no value", not a failure — the client clears on it', async () => {
    token = null;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await request(app).post('/api/account/usage/refresh');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.body).toEqual({ rateLimit: null, throttledUntil: null });
  });

  it('a successful refresh carries no failure flag', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok({ five_hour: { utilization: 12, resets_at: 'r' } })));

    const res = await request(app).post('/api/account/usage/refresh');

    expect(res.body.probeFailed).toBeUndefined();
    expect(res.body.rateLimit?.fiveHour?.utilization).toBeCloseTo(0.12);
  });

  it('a failure whose last value is past the freshness bound answers no value — the bound is not widened', async () => {
    await primeWithSuccess();
    t += 2 * POLL_MS + 1; // past the cache bound GET /usage applies
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, headers: new Headers(), json: async () => ({}) })));

    const res = await request(app).post('/api/account/usage/refresh');

    expect(res.body).toEqual({ rateLimit: null, throttledUntil: null, probeFailed: true });
  });
});
