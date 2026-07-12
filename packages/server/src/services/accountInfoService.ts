/**
 * Account Info Service
 *
 * Fetches Claude Code account information (subscription type, API provider,
 * email) via the SDK control-initialize response.
 *
 * A lightweight bootstrap query (AsyncIterable prompt that never yields) is
 * used to access the control interface without sending a real prompt; the
 * query is aborted as soon as initializationResult returns.
 *
 * Kept in memory only — refreshed on server startup and on explicit user
 * action. No disk persistence: a restart is cheaper than stale cache bugs.
 */

import os from 'node:os';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AccountInfo } from '@hammoc/shared';
import { accountStorageService } from './accountStorageService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('accountInfoService');

const FETCH_TIMEOUT_MS = 15 * 1000;

class AccountInfoService {
  private memory: { account: AccountInfo | null; fetchedAt: number } | null = null;
  private inflight: Promise<AccountInfo | null> | null = null;
  // Bumped by clear(); an in-flight bootstrap captures the value at start and only writes its
  // result back if the generation still matches — so a logout during a fetch can't be clobbered.
  private generation = 0;

  getCached(): { account: AccountInfo | null; fetchedAt: number | null } {
    return {
      account: this.memory?.account ?? null,
      fetchedAt: this.memory?.fetchedAt ?? null,
    };
  }

  /**
   * Clear the cached account to a definitive logged-out state. Used on logout: the credentials
   * file was just deleted, so we must NOT re-run a bootstrap query (the SDK returns a non-null
   * `{ tokenSource: 'none' }` stub for a logged-out user, which would re-cache a phantom account
   * and make the UI show an empty card instead of the login flow).
   */
  clear(): void {
    this.generation++; // invalidate any in-flight bootstrap so its late .then can't re-cache
    this.memory = { account: null, fetchedAt: Date.now() };
    this.inflight = null;
  }

  /**
   * Directly set the cached account from known data, bypassing the SDK bootstrap. The CLI
   * reports the logged-in identity from its on-disk cache (`oauthAccount` in `~/.claude.json`),
   * which accountStorageService swaps together with the credential on a switch — but the CLI
   * may need one launch to regenerate it when no captured identity existed. Setting the cache
   * from the stored account's email/tier makes the display correct immediately, without
   * waiting for any bootstrap.
   */
  setActiveAccount(account: AccountInfo): void {
    this.generation++;
    this.memory = { account, fetchedAt: Date.now() };
    this.inflight = null;
  }

  /**
   * Run a bootstrap query on server startup (fire-and-forget, never throws).
   */
  async initOnStartup(): Promise<void> {
    try {
      log.info('startup: fetching Claude Code account info...');
      const account = await this.refresh();
      if (account) {
        log.info(`startup: account info fetched (subscription=${account.subscriptionType ?? 'unknown'}, provider=${account.apiProvider ?? 'unknown'})`);
      } else {
        log.warn('startup: account info bootstrap returned null');
      }
    } catch (err) {
      log.warn(`startup refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Force-refresh via a short bootstrap query, reconciled against the multi-account store.
   * Dedupes concurrent callers.
   */
  async refresh(): Promise<AccountInfo | null> {
    if (this.inflight) return this.inflight;
    const gen = this.generation;
    this.inflight = this.bootstrapFetch()
      .then((account) => this.reconcileWithStore(account))
      .then((account) => {
        // A clear() (e.g. logout) during the fetch bumps the generation — don't overwrite the
        // now-authoritative logged-out state with this stale result.
        if (gen === this.generation) this.memory = { account, fetchedAt: Date.now() };
        return account;
      })
      .finally(() => {
        if (gen === this.generation) this.inflight = null;
      });
    return this.inflight;
  }

  /**
   * Guard the bootstrap result against the CLI's stale on-disk identity cache. The CLI answers
   * "who is logged in" from `oauthAccount` in `~/.claude.json`, written at login time — a config
   * flush from a CLI child that outlived an account switch can resurrect the pre-switch identity
   * over the one accountStorageService wrote. Two verified stale signatures are overridden with
   * the active store account's identity (and the on-disk cache is re-asserted, self-healing):
   *
   *  (a) the bootstrap email belongs to a DIFFERENT stored account than the active one — the
   *      classic post-switch staleness;
   *  (b) the bootstrap carries NO email while an active credential exists on disk — the cache
   *      was dropped (switch fallback) and the CLI hasn't finished regenerating it, or the
   *      stored token is expired (still a known, switchable account — not a logged-out state).
   *
   * A bootstrap email that is NOT in the store means an external `claude /login` happened
   * outside Hammoc — the bootstrap is then authoritative and must NOT be overridden.
   */
  private async reconcileWithStore(account: AccountInfo | null): Promise<AccountInfo | null> {
    try {
      const summaries = await accountStorageService.listAccounts();
      const active = summaries.find((a) => a.active);
      const activeEmail = active?.email;
      if (!activeEmail || account?.email === activeEmail) return account;

      const staleKnownAccount =
        !!account?.email && summaries.some((a) => !a.active && a.email === account.email);
      const stubWithCredential =
        !account?.email && (await accountStorageService.hasActiveCredential());
      if (!staleKnownAccount && !stubWithCredential) return account;

      log.warn(
        `bootstrap identity '${account?.email ?? '(none)'}' is stale — using active store account '${activeEmail}'`,
      );
      void accountStorageService.reassertActiveCliIdentity().catch(() => { /* best-effort */ });
      return {
        email: activeEmail,
        // The bootstrap's subscriptionType is derived from the live credential file (verified:
        // it tracks the switched token even when the identity is stale), so keep it; fall back
        // to the stored tier.
        subscriptionType: account?.subscriptionType ?? active.tier ?? undefined,
        apiProvider: account?.apiProvider ?? 'firstParty',
      };
    } catch {
      return account; // reconciliation is a guard, never a new failure mode
    }
  }

  /**
   * Start a streaming-input query with an AsyncIterable that never yields,
   * call initializationResult() to get the account, then abort.
   */
  private async bootstrapFetch(): Promise<AccountInfo | null> {
    const controller = new AbortController();
    const pendingPrompt: AsyncIterable<SDKUserMessage> = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<SDKUserMessage>> {
            return new Promise((_resolve, reject) => {
              controller.signal.addEventListener('abort', () => {
                reject(new Error('bootstrap aborted'));
              });
            });
          },
        };
      },
    };

    const q = query({
      prompt: pendingPrompt,
      options: {
        cwd: os.homedir(),
        abortController: controller,
        includePartialMessages: false,
      },
    });

    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      // initializationResult() resolves from the SDK control-init handshake and does
      // NOT require pumping the message stream. We must NOT await iter.next() first:
      // this bootstrap prompt never yields input, so the current bundled CLI emits no
      // SDKMessage to advance the iterator — iter.next() then blocks until the abort
      // timeout (verified on both host and container: iter.next() stalls the full
      // FETCH_TIMEOUT_MS, while initializationResult() alone returns the account in ~1s).
      const initResult = await q.initializationResult();
      const account = initResult?.account ?? null;
      // Only a fully authenticated account carries an email. The SDK returns non-null stubs for
      // unauthenticated states, and they differ by case (both verified against the bundled SDK with
      // isolated homes): logged-out → `{ tokenSource: 'none', apiProvider }`; EXPIRED token →
      // `{ subscriptionType, apiProvider }` (no tokenSource, no email). Keying off email presence
      // catches every "no usable identity" state, so consumers (top card, switch response, cross-tab
      // sync) show the login flow instead of a half-empty card.
      if (!account || !account.email) return null;
      return account;
    } catch (err) {
      log.warn(`bootstrap fetch failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    } finally {
      clearTimeout(timeout);
      if (!controller.signal.aborted) controller.abort();
      try {
        await q.return(undefined);
      } catch {
        // ignore
      }
    }
  }
}

export const accountInfoService = new AccountInfoService();
