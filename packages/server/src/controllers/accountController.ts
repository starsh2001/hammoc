/**
 * Account Controller (Story BS-8)
 *
 * REST handlers for the multi-account credential store. Responses carry only token-free
 * {@link AccountSummary} data — `accessToken`/`refreshToken` never leave the server (AC14).
 *
 * Switch orchestration (Task 4): write the credential (service) → refresh accountInfoService
 * (reads the now-active credential) → back-fill a missing email (AC1a) → invalidate the
 * rate-limit probe's token cache so usage probing re-reads the new credential → broadcast
 * `account:switched` to all tabs (email + tier only, AC15).
 */

import { Request, Response } from 'express';
import type {
  AccountListResponse,
  AccountSwitchResponse,
  AccountRemovedEvent,
} from '@hammoc/shared';
import { accountStorageService } from '../services/accountStorageService.js';
import { accountInfoService } from '../services/accountInfoService.js';
import { rateLimitProbeService } from '../services/rateLimitProbeService.js';
import { getIO } from '../handlers/websocket.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('accountController');

/** GET /api/accounts — list stored accounts (token-free) + active marker. */
export async function listAccounts(_req: Request, res: Response): Promise<void> {
  // Opportunistic email back-fill: if the active account is still stored under an `account:<hash>`
  // fallback key (the login captured it before an email resolved) but we now have a resolved email
  // cached, re-key it so the list shows a real identity instead of `account:<hash>`. backfill is a
  // no-op when the active account already has an email, so calling it on every list is safe.
  const cachedEmail = accountInfoService.getCached().account?.email;
  if (cachedEmail) {
    await accountStorageService.backfillActiveEmail(cachedEmail).catch(() => { /* best-effort */ });
  }
  const accounts = await accountStorageService.listAccounts();
  const activeKey = await accountStorageService.getActiveKey();
  res.json({ accounts, activeKey } satisfies AccountListResponse);
}

/** POST /api/accounts/switch — make a stored account active. Body: { key }. */
export async function switchAccount(req: Request, res: Response): Promise<void> {
  const key = typeof req.body?.key === 'string' ? req.body.key : '';
  if (!key) {
    res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'key is required' } });
    return;
  }

  const result = await accountStorageService.switchAccount(key);
  if (!result.switched) {
    res.status(404).json({ error: { code: 'ACCOUNT_NOT_FOUND', message: 'Account not found' } });
    return;
  }

  // The credential file AND the CLI's identity cache (`oauthAccount` in `~/.claude.json`) now
  // hold the switched account (the storage service swaps both — the CLI reports identity from
  // that cache, not the credential file). Still set the in-memory display directly from the
  // stored identity: it is correct immediately, without waiting for a bootstrap query — and for
  // accounts with no captured identity the CLI needs one launch to regenerate the cache.
  rateLimitProbeService.invalidateTokenCache();
  // Fire-and-forget: probe the NEW credential's usage and broadcast it to every tab now, so all
  // clients converge within one round trip instead of waiting for the next poll tick (≤2 min).
  // The generation stamp inside the probe guarantees a response from before this switch can no
  // longer overwrite it (last-to-finish-wins race during rapid switching).
  void rateLimitProbeService.probeAndBroadcast();
  const activeKey: string | null = key;
  const switchedEmail = result.account.email;

  if (switchedEmail) {
    accountInfoService.setActiveAccount({
      email: switchedEmail,
      subscriptionType: result.account.tier ?? undefined,
      apiProvider: 'firstParty',
    });
    log.info(`switch: set active account from store → email=${switchedEmail}`);
  } else {
    log.warn(`switch: stored account ${key} has no email; display stays stale until the CLI regenerates its identity cache`);
  }

  const accounts = await accountStorageService.listAccounts();
  const active = accounts.find((a) => a.key === activeKey) ?? null;
  const accountInfo = accountInfoService.getCached();

  // Broadcast to all tabs (token-free, AC15).
  try {
    getIO().emit('account:switched', {
      key: activeKey ?? key,
      email: active?.email ?? null,
      tier: active?.tier ?? null,
    });
  } catch {
    /* io not initialized (e.g. tests) — REST response still carries the new state */
  }

  res.json({
    success: true,
    activeKey,
    reauthRequired: result.reauthRequired,
    accounts,
    accountInfo,
  } satisfies AccountSwitchResponse);
}

/** DELETE /api/accounts/:key — remove a stored account (not the active one, AC8). */
export async function removeAccount(req: Request, res: Response): Promise<void> {
  const key = req.params.key;
  const result = await accountStorageService.removeAccount(key);
  if (!result.removed) {
    if (result.reason === 'active') {
      res.status(409).json({
        error: { code: 'ACCOUNT_ACTIVE', message: 'Cannot remove the active account' },
      });
      return;
    }
    res.status(404).json({ error: { code: 'ACCOUNT_NOT_FOUND', message: 'Account not found' } });
    return;
  }

  try {
    getIO().emit('account:removed', { key } satisfies AccountRemovedEvent);
  } catch {
    /* io not initialized — fine */
  }

  res.json({ success: true });
}
