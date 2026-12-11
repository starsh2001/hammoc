/**
 * Account Controller (Story BS-8)
 *
 * REST handlers for the multi-account credential store. Responses carry only token-free
 * {@link AccountSummary} data — `accessToken`/`refreshToken` never leave the server (AC14).
 *
 * Switch orchestration (Task 4): write the credential (service) → refresh accountInfoService
 * (reads the now-active credential) → back-fill a missing email (AC1a) → invalidate the
 * rate-limit probe's token cache so usage probing re-reads the new credential → fire pending
 * limit auto-resume reservations (they were waiting out the previous account's limit) →
 * broadcast `account:switched` to all tabs (email + tier only, AC15).
 */

import { Request, Response } from 'express';
import type {
  AccountListResponse,
  AccountSwitchResponse,
  AccountRemovedEvent,
} from '@hammoc/shared';
import {
  accountStorageService,
  type AccountSwitchRefusalReason,
} from '../services/accountStorageService.js';
import { storedAccountPlan } from '../services/accountPlan.js';
import { accountInfoService } from '../services/accountInfoService.js';
import { rateLimitProbeService } from '../services/rateLimitProbeService.js';
import { limitAutoResumeService } from '../services/limitAutoResumeService.js';
import {
  getIO,
  recycleResidentEnginesForCredentialChange,
  countResidentEnginesForCredentialChange,
} from '../handlers/websocket.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('accountController');

/**
 * Every reason a switch can be refused, mapped to its response.
 *
 * Keyed by the union type on purpose: adding a reason without a response here becomes a BUILD
 * error. The previous shape — one `if` for re-login plus a catch-all 404 — turned a missing
 * branch into a silent "account not found", which the client can only show as a generic
 * failure, taking the user further from the actual fix.
 */
const SWITCH_REFUSALS: Record<
  AccountSwitchRefusalReason,
  { status: number; code: string; message: string }
> = {
  'not-found': {
    status: 404,
    code: 'ACCOUNT_NOT_FOUND',
    message: 'Account not found',
  },
  // The stored credential's refresh chain is gone, so activating it would put a token on disk
  // that no engine can renew — every live session would then die at its next renewal with an
  // authentication error. Refuse instead and point the user at a re-login for THIS account.
  'reauth-required': {
    status: 409,
    code: 'ACCOUNT_REAUTH_REQUIRED',
    message: 'This account\'s session has expired. Log in again to activate it.',
  },
  // The integrity check concluded this slot holds a credential belonging to another account
  // (Story BS-17). Activating it would authenticate as the wrong account; the entry is kept,
  // not deleted, so a re-login can repair it.
  'credential-suspect': {
    status: 409,
    code: 'ACCOUNT_CREDENTIAL_SUSPECT',
    message: 'This account\'s stored credential could not be verified as its own. Log in again to repair it.',
  },
};

/**
 * Run an account handler, answering 500 when it throws. The routes register these handlers
 * bare, and Express 4 does not forward an async handler's rejection to the error middleware — a
 * switch refused by the engine-lock budget, a ledger write hitting ENOSPC, an unreadable ledger
 * left the request with NO response at all, hanging until the client gave up.
 */
async function answerFailure(res: Response, code: string, message: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    log.warn(`${code}: ${err instanceof Error ? err.message : String(err)}`);
    if (!res.headersSent) res.status(500).json({ error: { code, message } });
  }
}

/**
 * Ordinal of the storage-level switches, in the order they took effect. The ledger serializes
 * the switches themselves, but each controller call then awaits the engine recycle before it
 * publishes its result: when two switches overlapped (B, then C), C could publish first and B
 * resume afterwards — leaving the identity cache and every tab on B while disk and ledger were
 * on C. A call publishes only while it is still the latest switch.
 */
let switchOrdinal = 0;

/**
 * The account list shape, built AFTER the integrity check has run inside `listAccounts` — so
 * the drift field carries this very request's conclusion rather than a leftover.
 *
 * `drift` is omitted when there is none. It is optional on the wire but authoritative in
 * meaning: clients treat every list read as the current answer, so an omission clears a shown
 * banner. Shared with the repair endpoint on purpose — one response shape means one client-side
 * rule for absorbing it (BS-18 AC5).
 */
async function buildAccountListResponse(): Promise<AccountListResponse> {
  const accounts = await accountStorageService.listAccounts();
  const activeKey = await accountStorageService.getActiveKey();
  const drift = accountStorageService.getLastDriftConclusion();
  return { accounts, activeKey, ...(drift ? { drift } : {}) };
}

/**
 * The stored-account list as the settings screen reads it (GET /api/accounts) — shared with the
 * MCP account tool (Story 61.9).
 */
export async function readAccountList(): Promise<AccountListResponse> {
  // Opportunistic email back-fill: if the active account is still stored under an `account:<hash>`
  // fallback key (the login captured it before an email resolved) but we now have a resolved email
  // cached, re-key it so the list shows a real identity instead of `account:<hash>`. backfill is a
  // no-op when the active account already has an email, so calling it on every list is safe.
  const cachedEmail = accountInfoService.getCached().account?.email;
  if (cachedEmail) {
    await accountStorageService.backfillActiveEmail(cachedEmail).catch(() => { /* best-effort */ });
  }
  return buildAccountListResponse();
}

/** The repair behind the drift banner (POST /api/accounts/reconcile — see below), then the list. */
export async function reconcileAccountList(): Promise<AccountListResponse> {
  await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });
  return buildAccountListResponse();
}

/** GET /api/accounts — list stored accounts (token-free) + active marker + drift state. */
export async function listAccounts(_req: Request, res: Response): Promise<void> {
  await answerFailure(res, 'ACCOUNT_LIST_FAILED', 'Could not read the stored accounts.', async () => {
    res.json(await readAccountList());
  });
}

/**
 * POST /api/accounts/reconcile — re-run the integrity check and persist its conclusion (AC5).
 *
 * The repair behind the drift banner, and it repairs exactly ONE thing: the ledger's active
 * pointer. It writes no credential, recycles no engine, and calls no switch — during drift the
 * live credential file already holds the owner's NEWER token, so "switching to the owner" would
 * overwrite it with that slot's older stored copy and destroy it. The disk is fine; only the
 * bookkeeping is wrong.
 *
 * Waits for the ledger instead of skipping it: the list path's non-blocking call is what leaves
 * the state unrepaired in the first place, so a button wired to it would sometimes do nothing at
 * all. A slow response while a switch holds the lock is the correct behaviour here.
 */
export async function reconcileAccounts(_req: Request, res: Response): Promise<void> {
  await answerFailure(res, 'ACCOUNT_RECONCILE_FAILED', 'Could not repair the account ledger.', async () => {
    res.json(await reconcileAccountList());
  });
}

/** POST /api/accounts/switch — make a stored account active. Body: { key }. */
export async function switchAccount(req: Request, res: Response): Promise<void> {
  await answerFailure(res, 'ACCOUNT_SWITCH_FAILED', 'The account switch failed.', () => runSwitch(req, res));
}

async function runSwitch(req: Request, res: Response): Promise<void> {
  const key = typeof req.body?.key === 'string' ? req.body.key : '';
  if (!key) {
    res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'key is required' } });
    return;
  }

  // Resident-engine gate (BS-18 AC9/AC10). Deliberately BEFORE the storage call — that call IS
  // the switch and cannot be undone — and deliberately outside SWITCH_REFUSALS: that table is
  // keyed by the storage layer's refusal union, and putting an engine reason in it would make
  // the credential store depend on engine residency. This is the controller's own concern.
  //
  // No preflight endpoint: a separate "how many engines?" call would be answered before the
  // switch runs, and engines come and go in between. Refusing the switch itself keeps the count
  // and the action in one round trip, and the recycle re-counts at execution time anyway.
  const confirmEngineTeardown = req.body?.confirmEngineTeardown === true;
  const { total: liveEngines, busy: busyEngines } = await countResidentEnginesForCredentialChange();
  if (!confirmEngineTeardown && liveEngines > 0) {
    // Strictly no side effects: no credential write, no recycle, no probe invalidation, no
    // broadcast. The client re-sends the same request with the confirmation flag.
    res.status(409).json({
      error: {
        code: 'ACCOUNT_ENGINES_ALIVE',
        message: 'Open sessions are still running on the current account.',
        // Two numbers, not one: the gate trips on the total, but only the BUSY ones survive the
        // recycle and can write the previous account's token back — which is where drift is born.
        details: { liveEngines, busyEngines },
      },
    });
    return;
  }

  const result = await accountStorageService.switchAccount(key);
  if (!result.switched) {
    // The fallback covers a malformed reason only; every declared one is in the table above.
    const refusal = SWITCH_REFUSALS[result.reason] ?? SWITCH_REFUSALS['not-found'];
    res.status(refusal.status).json({ error: { code: refusal.code, message: refusal.message } });
    return;
  }
  // Taken synchronously the moment the storage switch returns — i.e. in the order the switches
  // took effect on disk, which the ledger lock already serializes.
  const ordinal = ++switchOrdinal;

  // The credential on disk is now a different account's. Resident engines still hold the previous
  // account's token in memory, so recycle the idle ones here — otherwise the switch never reaches
  // an already-open session. Engines mid-turn are left running (killing a live turn to apply a
  // credential change would lose work) and the idle sweep collects them once they settle.
  //
  // The count that survives is reported back rather than only logged (AC11): those engines are
  // exactly the ones that can still write the previous account's token back over the new one.
  let unrecycledEngines = 0;
  try {
    const { recycled, skipped } = await recycleResidentEnginesForCredentialChange();
    unrecycledEngines = skipped.length;
    if (recycled.length || skipped.length) {
      log.info(`switch: recycled ${recycled.length} resident engine(s); left ${skipped.length} mid-turn`);
    }
  } catch (err) {
    log.warn(`switch: resident engine recycle failed: ${err instanceof Error ? err.message : String(err)}`);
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
  // Usage limits are per account, so limit auto-resume reservations waiting out the previous
  // account's reset fire now. After the recycle on purpose: the fired turns must start on fresh
  // engines that read the new credential. Fire-and-forget — the switch has already happened, and
  // a ledger problem must not turn it into a failed response.
  void limitAutoResumeService.onAccountSwitched().catch((err) => {
    log.warn(`switch: firing pending auto-resume reservations failed: ${err instanceof Error ? err.message : String(err)}`);
  });
  // A later switch took effect while this one was recycling engines: it owns the identity cache
  // and the broadcast. This call still answers its own request — with the state that is true now.
  const superseded = ordinal !== switchOrdinal;
  const activeKey: string | null = superseded ? await accountStorageService.getActiveKey() : key;
  const switchedEmail = result.account.email;

  if (superseded) {
    log.info(`switch: ${key} was superseded by a later switch — leaving the identity and broadcast to it`);
  } else if (switchedEmail) {
    accountInfoService.setActiveAccount({
      email: switchedEmail,
      subscriptionType: storedAccountPlan(result.account) ?? undefined,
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
    // Re-checked here: the list read above is one more await a later switch can land in.
    if (ordinal === switchOrdinal) {
      getIO().emit('account:switched', {
        key: activeKey ?? key,
        email: active?.email ?? null,
        tier: active?.tier ?? null,
      });
    }
  } catch {
    /* io not initialized (e.g. tests) — REST response still carries the new state */
  }

  // Availability refetch trigger (Story 44.4 AC4): a switch swaps the credential
  // file — usually available→available, but the emit is the gate consumers'
  // refetch signal (idempotent, cheap). Separate channel from account:switched
  // (identity) by design.
  try {
    getIO().emit('claude:status-changed');
  } catch {
    /* io not initialized (e.g. tests) — REST response still carries the new state */
  }

  res.json({
    success: true,
    activeKey,
    reauthRequired: result.reauthRequired,
    accounts,
    accountInfo,
    busyEngines: unrecycledEngines,
  } satisfies AccountSwitchResponse);
}

/** DELETE /api/accounts/:key — remove a stored account (not the active one, AC8). */
export async function removeAccount(req: Request, res: Response): Promise<void> {
  await answerFailure(res, 'ACCOUNT_REMOVE_FAILED', 'Could not remove the account.', () => runRemove(req, res));
}

async function runRemove(req: Request, res: Response): Promise<void> {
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
