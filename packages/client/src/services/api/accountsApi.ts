/**
 * Accounts API (Story BS-8) — multi-account credential store REST client.
 *
 * Distinct from `account.ts` (singular), which serves the active-account info + usage.
 * All payloads here are token-free (the server never sends `accessToken`/`refreshToken`).
 */

import { api } from './client';
import type {
  AccountListResponse,
  AccountSwitchResponse,
} from '@hammoc/shared';

export const accountsApi = {
  /** List stored accounts (token-free) + active marker. */
  list: () => api.get<AccountListResponse>('/accounts'),

  /**
   * Switch the active account by store key (email or `account:<hash>` fallback).
   *
   * Without `confirmEngineTeardown` the server refuses with `409 ACCOUNT_ENGINES_ALIVE` (and no
   * side effects) whenever sessions are still resident on the current account; the caller shows
   * the counts from `error.details` and re-sends the same call with the flag set.
   */
  switch: (key: string, confirmEngineTeardown?: boolean) =>
    api.post<AccountSwitchResponse>('/accounts/switch', {
      key,
      ...(confirmEngineTeardown ? { confirmEngineTeardown: true } : {}),
    }),

  /**
   * Re-run the ledger integrity check and persist its conclusion — the drift banner's repair.
   * Answers with the same shape as {@link list}, so one absorb rule covers both.
   */
  reconcile: () => api.post<AccountListResponse>('/accounts/reconcile', {}),

  /** Remove a stored account. The key is URL-encoded (the fallback key contains a colon). */
  remove: (key: string) =>
    api.delete<{ success: boolean }>(`/accounts/${encodeURIComponent(key)}`),
};
