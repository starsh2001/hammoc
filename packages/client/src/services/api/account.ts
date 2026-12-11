/**
 * Account API - Claude Code account info (subscription type, API provider)
 */

import { api } from './client';
import type { AccountInfoResponse, SubscriptionRateLimit } from '@hammoc/shared';

/**
 * Answer of both usage reads. `throttledUntil` reports an active usage-API stand-down
 * (Retry-After window or 429 backoff — epoch ms | null). `probeFailed` marks an answer whose
 * probe could not read the usage API right now: `rateLimit` is then the server's last value
 * within its freshness bound (or null when it has none) — not a "no usage" verdict.
 */
export interface UsageResponse {
  rateLimit: SubscriptionRateLimit | null;
  throttledUntil?: number | null;
  probeFailed?: boolean;
}

export const accountApi = {
  /** Get cached account info */
  get: () => api.get<AccountInfoResponse>('/account'),

  /** Force-refresh account info via a bootstrap SDK query */
  refresh: () => api.post<AccountInfoResponse>('/account/refresh'),

  /** Get subscription rate limit (5h/7d). Falls back to fresh probe if cache empty. */
  getUsage: () => api.get<UsageResponse>('/account/usage'),

  /** Force a fresh probe of subscription rate limit (bypasses cache). */
  refreshUsage: () => api.post<UsageResponse>('/account/usage/refresh'),
};
