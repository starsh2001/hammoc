/**
 * Account Routes
 * Claude Code account info (subscription type, API provider, email).
 */

import { Router, Request, Response } from 'express';
import { accountInfoService } from '../services/accountInfoService.js';
import { rateLimitProbeService } from '../services/rateLimitProbeService.js';
import type { AccountInfoResponse, SubscriptionRateLimit } from '@hammoc/shared';

const router = Router();

// GET /api/account — return the in-memory account info (populated at startup)
router.get('/', (_req: Request, res: Response) => {
  const { account, fetchedAt } = accountInfoService.getCached();
  res.json({ account, fetchedAt } satisfies AccountInfoResponse);
});

// POST /api/account/refresh — force-fetch via a bootstrap query
router.post('/refresh', async (_req: Request, res: Response) => {
  const account = await accountInfoService.refresh();
  const { fetchedAt } = accountInfoService.getCached();
  res.json({ account, fetchedAt } satisfies AccountInfoResponse);
});

/**
 * Answer of both usage reads. `throttledUntil` (epoch ms | null) reports an active stand-down
 * (Retry-After window or 429 backoff) so the client can say "temporarily rate-limited" honestly
 * instead of an indefinite "checking…". `probeFailed` marks an answer whose probe could not read
 * the usage API (throttled, an HTTP error, the network) — `rateLimit` is then the same
 * freshness-bounded last value the cache serves everyone else (null when there is none), NOT a
 * "no usage" verdict: a client must not clear what it shows on it (RU-06.2 verify11 new-A).
 */
interface UsageAnswer {
  rateLimit: SubscriptionRateLimit | null;
  throttledUntil: number | null;
  probeFailed?: true;
}

async function probeUsage(): Promise<UsageAnswer> {
  const { result, failed } = await rateLimitProbeService.probeWithOutcome();
  const throttledUntil = rateLimitProbeService.getThrottledUntil();
  if (!failed) return { rateLimit: result, throttledUntil };
  return { rateLimit: rateLimitProbeService.getCachedResult(), throttledUntil, probeFailed: true };
}

// GET /api/account/usage — return subscription rate limit (5h/7d).
// Falls back to a fresh probe if cache is empty (e.g., WebSocket never connected).
router.get('/usage', async (_req: Request, res: Response) => {
  const rateLimit = rateLimitProbeService.getCachedResult();
  if (rateLimit) {
    res.json({ rateLimit, throttledUntil: rateLimitProbeService.getThrottledUntil() } satisfies UsageAnswer);
    return;
  }
  res.json(await probeUsage());
});

// POST /api/account/usage/refresh — force a fresh probe regardless of cache.
router.post('/usage/refresh', async (_req: Request, res: Response) => {
  res.json(await probeUsage());
});

export default router;
