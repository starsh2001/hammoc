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
 * One more trigger while the cache holds no account: the engine writing its
 * identity later (see {@link AccountInfoService.syncIdentityWatch}).
 */

import os from 'node:os';
import path from 'node:path';
import { stat } from 'node:fs/promises';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AccountInfo } from '@hammoc/shared';
import { accountStorageService } from './accountStorageService.js';
import { createLogger } from '../utils/logger.js';
import { resolveBundledBinaryPath } from '../utils/bundledBinaryModelSupport.js';
import { liveClaudeCredentialStamp } from '../utils/claudeCredentialStore.js';
import { claudeGlobalConfigPath } from '../utils/claudeConfigDir.js';

const log = createLogger('accountInfoService');

const FETCH_TIMEOUT_MS = 15 * 1000;

/** How often the no-account cache looks for an identity the engine wrote meanwhile (file stats only). */
export const IDENTITY_WATCH_INTERVAL_MS = 5 * 1000;

/** `~/.claude.json` — where the engine keeps the logged-in identity (`oauthAccount`). */
function engineConfigPath(): string {
  // Inside CLAUDE_CONFIG_DIR when that is set (RU-09.1.2 v2 #55).
  return claudeGlobalConfigPath();
}

async function fileStamp(file: string): Promise<string> {
  try {
    const st = await stat(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

/**
 * Stamp of the live credential ('missing' when absent) — the file's size + mtime, or a content
 * hash of a macOS keychain credential (RU-06.1 v2 #5). See {@link AccountInfoService.refresh}.
 */
function credentialStamp(): string {
  return liveClaudeCredentialStamp();
}

class AccountInfoService {
  private memory: { account: AccountInfo | null; fetchedAt: number } | null = null;
  /** The bootstrap in flight, with the credential file's stamp at the moment it started. */
  private inflight: { stamp: string; promise: Promise<AccountInfo | null> } | null = null;
  // Bumped by clear(); an in-flight bootstrap captures the value at start and only writes its
  // result back if the generation still matches — so a logout during a fetch can't be clobbered.
  private generation = 0;
  /** Set by {@link initOnStartup}: the identity watch belongs to the running server. */
  private identityWatchEnabled = false;
  /**
   * The running identity watch: the last credential+config stamps it saw, and the identity /
   * credential pairs it already refreshed for (each tried once — a refresh can rewrite the
   * identity itself, and a refresh that still finds no account must not repeat on every tick).
   */
  private identityWatch: { timer: ReturnType<typeof setInterval>; lastSeen: string | null; tried: Set<string>; busy: boolean } | null = null;
  private readonly infoUpdatedListeners = new Set<() => void>();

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
    this.syncIdentityWatch();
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
    this.syncIdentityWatch();
  }

  /**
   * Hear when the identity watch filled a cache that held no account — the account info changed
   * without any switch, login or user refresh, so open screens must re-read it. Returns the
   * unsubscribe function.
   */
  onInfoUpdated(listener: () => void): () => void {
    this.infoUpdatedListeners.add(listener);
    return () => this.infoUpdatedListeners.delete(listener);
  }

  /**
   * Run a bootstrap query on server startup (fire-and-forget, never throws).
   */
  async initOnStartup(): Promise<void> {
    this.identityWatchEnabled = true;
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
   * Dedupes concurrent callers — but only callers asking about the SAME credential: a refresh
   * joins the fetch in flight only while the credential file is unchanged since that fetch began.
   * A login completing during a startup or card-refresh fetch otherwise got that fetch's answer,
   * taken from the PREVIOUS login, back as "the new account": the card stayed on the old identity
   * and the capture was handed the old email.
   */
  async refresh(): Promise<AccountInfo | null> {
    const stamp = credentialStamp();
    if (this.inflight?.stamp === stamp) return this.inflight.promise;
    // A fetch begun before the credential changed describes the previous login: retire it, so
    // its late result cannot overwrite the one started here.
    if (this.inflight) this.generation++;
    const gen = this.generation;
    const promise: Promise<AccountInfo | null> = this.bootstrapFetch()
      .then((account) => this.reconcileWithStore(account))
      .then((account) => this.withCredentialTier(account))
      .then((account) => {
        // A clear() (e.g. logout) during the fetch bumps the generation — don't overwrite the
        // now-authoritative logged-out state with this stale result.
        if (gen === this.generation) {
          this.memory = { account, fetchedAt: Date.now() };
          this.syncIdentityWatch();
        }
        return account;
      })
      .finally(() => {
        if (this.inflight?.promise === promise) this.inflight = null;
      });
    this.inflight = { stamp, promise };
    return promise;
  }

  /**
   * Keep the identity watch running exactly while the cache holds no account (RU-06.1 v2
   * verify17 new-B). The engine answers "who is logged in" from `oauthAccount` in
   * `~/.claude.json`, written at login time — a home whose credential arrived without it (only the
   * credential file copied in, a login in a terminal while the server runs) gets an email-less
   * answer, cached as no account, and the engine fills the field in on its first real turn. Nothing
   * re-read the cache then: the app-wide plan stayed unknown (Fable hidden from a Max account) and
   * the account card offered "Claude login" until a restart or a manual refresh. The harness file
   * watcher is no trigger for this — it only runs while a user-scope harness screen is open.
   */
  private syncIdentityWatch(): void {
    const want = this.identityWatchEnabled && this.memory !== null && this.memory.account === null;
    if (want && !this.identityWatch) {
      const timer = setInterval(() => void this.checkIdentityAppeared(), IDENTITY_WATCH_INTERVAL_MS);
      timer.unref?.();
      this.identityWatch = { timer, lastSeen: null, tried: new Set(), busy: false };
    } else if (!want && this.identityWatch) {
      clearInterval(this.identityWatch.timer);
      this.identityWatch = null;
    }
  }

  /**
   * One watch tick. File stats only until something moved; then a LOCAL read of the engine's
   * identity field (no network — see {@link reconcileWithStore}). A refresh runs only when a
   * credential is present, the field now carries an email, and that email + credential pair was
   * not tried yet; the refresh keeps its own dedupe and generation guards. After a logout
   * ({@link clear}) there is no credential, so nothing is asked until a login appears from outside.
   */
  private async checkIdentityAppeared(): Promise<void> {
    const watch = this.identityWatch;
    if (!watch || watch.busy) return;
    watch.busy = true;
    try {
      const credential = credentialStamp();
      if (credential === 'missing') return;
      const seen = `${credential}|${await fileStamp(engineConfigPath())}`;
      if (seen === watch.lastSeen) return;
      watch.lastSeen = seen;
      const identity = await accountStorageService.readCliIdentity();
      const email = typeof identity?.emailAddress === 'string' && identity.emailAddress ? identity.emailAddress : null;
      if (!email) return;
      const pair = `${email.toLowerCase()}|${credential}`;
      if (watch.tried.has(pair)) return;
      watch.tried.add(pair);
      log.info('account info: the engine wrote a login identity while none was cached — refreshing');
      const account = await this.refresh();
      if (account && this.memory?.account) {
        for (const listener of this.infoUpdatedListeners) {
          try {
            listener();
          } catch {
            /* a listener's failure is its own */
          }
        }
      }
    } catch (err) {
      log.warn(`account info identity watch failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      watch.busy = false;
    }
  }

  /**
   * Decide which identity the UI shows for the credential currently on disk.
   *
   * ## Reality first, bookkeeping second (Story BS-18 AC1)
   *
   * The question this answers is "whose quota is being spent right now", so the answer comes
   * from whoever OWNS the live credential — established from local evidence only. The ledger's
   * active marker and the CLI's identity cache are both bookkeeping, and both can be wrong: an
   * engine that outlived a switch can rewrite the shared credential file at any time. Only when
   * ownership yields no EMAIL do the older cache guards below decide.
   *
   * "Ownership was established" and "an email was obtained" are NOT the same thing: a slot
   * created before any email resolved is keyed `account:<hash>` and genuinely has none, and that
   * slot is precisely the one the fingerprint verdict exists for. Letting a verdict without an
   * email win would blank the account card in the very case the verdict succeeds — and the store
   * key must not be substituted for it either: this value is not merely displayed, it is the
   * input to the ledger's email back-fill, which would then stamp `account:<hash>` into the
   * store as an email.
   *
   * ## The fallback (AC4) — still needed, unchanged
   *
   * The CLI answers "who is logged in" from `oauthAccount` in `~/.claude.json`, written at login
   * time — a config flush from a CLI child that outlived an account switch can resurrect the
   * pre-switch identity over the one accountStorageService wrote. Two verified stale signatures
   * are overridden with the active store account's identity (and the on-disk cache is
   * re-asserted, self-healing):
   *
   *  (a) the bootstrap email belongs to a DIFFERENT stored account than the active one — the
   *      classic post-switch staleness;
   *  (b) the bootstrap carries NO email while an active credential exists on disk — the cache
   *      was dropped (switch fallback) and the CLI hasn't finished regenerating it, or the
   *      stored token is expired (still a known, switchable account — not a logged-out state).
   *
   * A bootstrap email that is NOT in the store means an external `claude /login` happened
   * outside Hammoc — the bootstrap is then authoritative and must NOT be overridden.
   *
   * NO NETWORK on this path (AC2). It sits behind a user-triggered refresh endpoint, and the
   * OAuth surface answers a small burst with a 429 plus a 300s stand-down — a lookup here would
   * make ownership permanently unresolvable. Enforced by which entry point is called, not by
   * discipline: `getLiveCredentialOwnerSlot` is local-only by construction.
   */
  private async reconcileWithStore(account: AccountInfo | null): Promise<AccountInfo | null> {
    try {
      const summaries = await accountStorageService.listAccounts();

      // Asked AFTER listAccounts, so the integrity check inside it has already had its chance
      // to repair the ledger — this then reads the repaired state rather than racing it.
      const ownerSlot = await accountStorageService.getLiveCredentialOwnerSlot();
      if (ownerSlot?.email) {
        if (account?.email === ownerSlot.email) return account;
        const owner = summaries.find((a) => a.key === ownerSlot.key);
        log.warn(
          `bootstrap identity '${account?.email ?? '(none)'}' does not own the live credential — using owner '${ownerSlot.email}' (slot=${ownerSlot.key}, source=${ownerSlot.source})`,
        );
        void accountStorageService.reassertActiveCliIdentity().catch(() => { /* best-effort */ });
        return {
          email: ownerSlot.email,
          // Credential-derived and therefore already the live account's; the stored tier only
          // fills in when the bootstrap had none.
          subscriptionType: account?.subscriptionType ?? owner?.tier ?? undefined,
          apiProvider: account?.apiProvider ?? 'firstParty',
        };
      }

      // ── No owner email (unknown owner, or an owner verdict that carries none) → AC4 ──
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
   * The plan as the live credential records it (with the seat of a team / enterprise account),
   * in place of the engine's display name for it. Whether Fable bills to the plan is read off
   * this value, and the engine renamed the Max plan it reports (`max` credential → "Claude
   * Ultra", 2026-10-31), so the name hid Fable from Max. A switch already sets the same value
   * from the stored account ({@link setActiveAccount}); this makes a refresh say the same. No
   * credential plan (none on disk, an API key) keeps the engine's value.
   */
  private async withCredentialTier(account: AccountInfo | null): Promise<AccountInfo | null> {
    if (!account) return account;
    try {
      const tier = await accountStorageService.getLiveCredentialPlan(account.email ?? null);
      return tier ? { ...account, subscriptionType: tier } : account;
    } catch {
      return account;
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
        pathToClaudeCodeExecutable: resolveBundledBinaryPath() ?? undefined,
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
