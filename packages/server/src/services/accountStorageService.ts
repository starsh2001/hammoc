/**
 * Account Storage Service (Story BS-8)
 *
 * Multi-account credential store at `~/.hammoc/accounts.json`. Each Claude Code login
 * accumulates its `claudeAiOauth` credential block here keyed by account email (or an
 * `account:<hash>` fallback when the email is unavailable — AC1a). Switching writes the
 * chosen account's credential back to the single-account `~/.claude/.credentials.json`
 * the CLI binary reads (it has no `--profile` flag — see Dev Notes › CLI Credential Path),
 * AND swaps the CLI's on-disk identity cache (`oauthAccount` in `~/.claude.json`) — the CLI
 * reports the logged-in identity from that cache, not from the credential file, so a
 * credential-only swap leaves every identity readout on the previous login.
 *
 * Follows the `preferencesService` JSON-file pattern (`~/.hammoc/*.json`) and the
 * `rateLimitProbeService` credential-read path. Token material never leaves this layer:
 * the controller projects entries through {@link toSummary} before responding.
 *
 * Data safety (AC13): the store and the credentials file are both written atomically (temp file
 * in the same dir, created 0600 and hardened — `icacls /inheritance:r /grant:r` on Windows —
 * then renamed), so a reader never sees a partial file and a write that dies midway leaves the
 * previous file intact.
 *
 * Credential ownership (Story BS-17): a credential is never written into "whichever slot the
 * ledger calls active" — every write routes through credentialOwnerService first. The ledger's
 * active marker can be wrong (another engine can rewrite the shared credential file at any
 * time), and writing on that assumption is what overwrote one account's real token with
 * another's. The same module powers the integrity check that repairs a store already in that
 * state.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lock, type LockOptions } from 'proper-lockfile';
import type {
  AccountsStore,
  StoredAccount,
  AccountSummary,
  AccountDriftEvent,
  ClaudeOAuthCredential,
  VerifiedOwner,
} from '@hammoc/shared';
import {
  fingerprint,
  resolveOwner,
  resolveOwnerLocal,
  resolveOwnerByProfile,
  resolveSlotForOwner,
  type Owner,
  type OwnerSource,
} from './credentialOwnerService.js';
import { createLogger } from '../utils/logger.js';
import { storedAccountPlan, planWithSeat } from './accountPlan.js';
import { claudeCredentialsPath, readLiveClaudeCredential, writeKeychainCredential } from '../utils/claudeCredentialStore.js';
import { claudeGlobalConfigPath } from '../utils/claudeConfigDir.js';

const log = createLogger('accountStorageService');

// Claude Code OAuth constants (extracted from the bundled SDK binary).
const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const OAUTH_REFRESH_TIMEOUT_MS = 10_000;
/**
 * How close to expiry a stored access token has to be for a switch to renew it first. Wide
 * enough that the switched-to account does not run out minutes later (moving the failure into
 * the user's next turn), narrow enough that a healthy token is left alone — rotation invalidates
 * every other copy of that chain, including one on another machine.
 */
const SWITCH_RENEWAL_WINDOW_MS = 15 * 60 * 1000;
/** How many times a switch re-snapshots a live credential that keeps moving before giving up. */
const SWITCH_SNAPSHOT_ATTEMPTS = 3;
/** How many times a `~/.claude.json` patch is redone on content the CLI changed underneath it. */
const CLI_CONFIG_PATCH_ATTEMPTS = 3;

/**
 * The engine refreshes the OAuth token while holding TWO advisory locks on the Claude config
 * directory (verified in the bundled binary): a current one inside the directory and a legacy
 * sibling of it. Under that lock it re-reads the credential, rotates the refresh token, and
 * writes the new pair back. A writer that skips the locks can land between that read and that
 * write, and the engine's write then silently clobbers it — the account switch reverts, the
 * store drifts from disk, and a rotated-away token can end up being the one on disk. Same
 * library (proper-lockfile) and same timings, so both sides honor each other's locks.
 */
const OAUTH_LOCK_FILE_NAME = '.oauth_refresh.lock';

/** Lock options mirroring the engine's: explicit lockfile path, 60s stale, 5s refresh. */
function oauthLockOptions(lockfilePath: string): LockOptions {
  return {
    lockfilePath,
    realpath: false,
    stale: 60_000,
    update: 5_000,
    // Contended locks are normal (an engine refreshing right now) — wait the way the engine
    // does instead of failing on the first attempt.
    retries: { retries: 5, minTimeout: 1_000, maxTimeout: 2_000, randomize: true },
    // Runs from the lock's own refresh timer: the default handler THROWS, which would surface
    // as an unhandled exception in the server process. Degrade to a warning instead.
    onCompromised: (err) => log.warn(`oauth refresh lock compromised: ${err.message}`),
  };
}

/** Outcome of a refresh attempt — a rejected grant and a transient failure need opposite handling. */
type RefreshOutcome =
  | { ok: true; credential: ClaudeOAuthCredential }
  /** The endpoint rejected the refresh token itself: the chain is gone and only a login recovers. */
  | { ok: false; dead: true }
  /** Network / timeout / server-side error: the token may well still be good. */
  | { ok: false; dead: false };

/** Metadata supplied alongside a credential on upsert. */
export interface UpsertAccountMeta {
  /** Account email, or null when unavailable (AC1a → fallback key). */
  email: string | null;
  /** Subscription tier (from `credential.claudeAiOauth.subscriptionType`). */
  tier: string | null;
  /**
   * Ownership verdict to persist on the new entry (BS-17 AC2). Passed IN rather than stamped
   * afterwards: an upsert replaces the whole entry, so a later write would need its own
   * read-modify-write cycle here — one more window to serialize, and one a subsequent upsert
   * would silently erase.
   */
  verifiedOwner?: VerifiedOwner;
}

/**
 * When a login capture cannot learn whose credential it holds, it asks again after each of these
 * waits (RU-06.1 v2 #20). Each outlasts the ownership lookup's 60s failure memo, so every retry
 * is a real request rather than the remembered failure.
 */
const CAPTURE_RETRY_DELAYS_MS = [61_000, 61_000, 61_000];

/**
 * How a deferred login capture ended (RU-06.1 v2 #20, verify5 new-2). Every outcome is about the
 * login that capture was saving — never another stored account that has become live since:
 *
 *   - saved — it is in the ledger under its owner's key. `active` when this capture stored it and
 *     made it the active account; false when another path (a switch's re-snapshot) had already
 *     stored it after it stopped being the live login.
 *   - not saved, `unverified` — it is still the live login and its owner is still unknown: a
 *     retry may save it.
 *   - not saved, `gone` — it is no longer the live login (nothing is live, or another stored
 *     account is) and was not stored, so nothing can save it any more; logging in again will.
 */
export type DeferredCaptureOutcome =
  | { saved: true; key: string; account: StoredAccount; active: boolean }
  | { saved: false; reason: 'unverified' | 'gone' };

/** One capture attempt's result (see `captureAttemptUnlocked`). */
type CaptureAttempt =
  | { kind: 'captured'; result: { key: string; account: StoredAccount } }
  /** The owner lookup gave no verdict (or the attempt failed) — nothing was stored. */
  | { kind: 'unverified'; fingerprint: string | null }
  | { kind: 'no-credential' }
  /**
   * A retry found the login it was saving replaced — nothing live, or another stored account's
   * credential. `stored` is the slot that holds the retried credential anyway — another path
   * saved it — or null.
   */
  | { kind: 'replaced'; stored: { key: string; account: StoredAccount } | null };

/** Why a switch did not happen. Exhaustive: the controller maps every member to a response. */
export type AccountSwitchRefusalReason = 'not-found' | 'reauth-required' | 'credential-suspect';

/**
 * The ledger slot that owns a credential (Story BS-18). Token-free by construction — the
 * lookup that produces it never lets token material out.
 *
 * `email` is nullable even though the slot is known: a `fingerprint`-grade verdict about a
 * legacy `account:<hash>` slot genuinely has no email, and that slot is precisely why the
 * fingerprint step exists. "We identified the slot" and "we obtained an email" are therefore
 * different facts, and the two consumers need different ones — drift detection compares
 * SLOTS, the display needs an EMAIL.
 */
export interface OwnerSlot {
  key: string;
  email: string | null;
  /** Grade of the evidence behind the verdict — kept for diagnostics, never for a decision. */
  source: OwnerSource;
}

/**
 * What an integrity check concluded about ledger-vs-reality (Story BS-18 AC13a).
 *
 * Three values, and the line between them is "is there a conclusion?" — not "which exit did
 * the function take". Collapsing `pending` into either neighbour breaks the feature in
 * opposite ways: as `drift` every normal switch raises a banner (the check skips a contended
 * ledger), as `clean` the story's headline scenario — a surviving engine rotated the token,
 * so no local evidence names an owner — broadcasts "all clear" and ERASES a true banner.
 */
export type DriftVerdict =
  /** An owner slot was identified, it differs from the ledger, and the fix did not reach disk. */
  | { state: 'drift'; drift: AccountDriftEvent }
  /** An owner slot was identified and the ledger agrees (or now agrees). Also: no live credential. */
  | { state: 'clean' }
  /** No conclusion: ledger busy, owner slot unidentifiable, or an exception before the verdict. */
  | { state: 'pending' };

const EMPTY_STORE: AccountsStore = { activeKey: null, accounts: {} };

/**
 * Serializes the ledger's read-modify-write windows (BS-17 AC13).
 *
 * Serializing only the WRITES would not help: two paths each read their own stale copy and the
 * later write then replaces the earlier one wholesale — the integrity check's fresh suspect
 * mark disappears into the switch's write. The unit that must be exclusive is therefore
 * read → modify → write, not `writeStore`.
 *
 * `waiting` is incremented synchronously on acquire, so {@link tryAcquire} sees a contended
 * lock in the same tick rather than one microtask later.
 */
class LedgerMutex {
  private tail: Promise<void> = Promise.resolve();
  private waiting = 0;

  async acquire(): Promise<() => void> {
    this.waiting++;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const previous = this.tail;
    this.tail = previous.then(() => gate);
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.waiting--;
      open();
    };
  }

  /** Null when the lock is held or queued — the caller must then skip, not wait. */
  async tryAcquire(): Promise<(() => void) | null> {
    if (this.waiting > 0) return null;
    return this.acquire();
  }
}

class AccountStorageService {
  /**
   * Guards every ledger read-modify-write window. ONE layer only: methods that compose others
   * (a capture calls upsert + setActiveKey) take it once at the top and call the lock-free
   * `*Unlocked` internals underneath — taking it twice on a non-reentrant mutex would deadlock
   * against itself. Keep that shape when adding a path.
   */
  private readonly ledger = new LedgerMutex();

  /**
   * The last CONCLUSION the integrity check reached about ledger drift — null meaning "none"
   * (BS-18 AC13d). A `pending` check leaves it alone: "we could not tell" is not "all clear",
   * and overwriting on every contended run would erase a true finding on the next switch.
   *
   * Its role is exactly one thing: "the currently true conclusion", which the account-list
   * response carries. It is deliberately NOT also "the last thing we told the clients" — five
   * paths update this value and only one of them broadcasts, so a broadcaster comparing
   * against this value's own previous state would swallow every transition the other four
   * produce. That second value lives in the emitting layer.
   */
  private lastDriftConclusion: AccountDriftEvent | null = null;

  /**
   * A login capture still waiting to learn whose credential it holds (RU-06.1 v2 #20) — the
   * fingerprint of the credential it is saving (null: a "try again" with nothing remembered) and
   * which retry comes next. One at a time: a newer capture supersedes it.
   */
  private deferredCapture: {
    fingerprint: string | null;
    attempt: number;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;

  /**
   * The fingerprint of the credential a capture GAVE UP on while it was still the live login —
   * what "try again" retries (verify5 new-2): if another path stored it meanwhile, that is the
   * save to report. A newer login capture clears it; a restart forgets it.
   */
  private unsavedCapture: string | null = null;

  /** Told how a deferred capture ended — the emitting layer turns it into a broadcast. */
  private deferredCaptureListener: ((outcome: DeferredCaptureOutcome) => void) | null = null;

  /** Run `fn` with exclusive access to the ledger. */
  private async withLedgerLock<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.ledger.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private getDataDir(): string {
    return path.join(os.homedir(), '.hammoc');
  }

  private getStorePath(): string {
    return path.join(this.getDataDir(), 'accounts.json');
  }

  /** The engine's credential file and global config, under CLAUDE_CONFIG_DIR when set (RU-09.1.2 v2 #55). */
  private getCredentialsPath(): string {
    return claudeCredentialsPath();
  }

  private getClaudeConfigPath(): string {
    return claudeGlobalConfigPath();
  }

  /**
   * Read the store. A missing file is an empty store.
   *
   * A file that EXISTS but cannot be read or parsed is answered by purpose. A read-only caller
   * gets the empty store — the account list stays total, as BS-8 made it. A read-modify-write
   * caller (`'write'`) gets a throw instead: handing it an empty store meant its write replaced
   * the damaged file with a near-empty ledger, and every other account's refresh token — still
   * recoverable from the damaged file — was gone for good.
   */
  private async readStore(purpose: 'read' | 'write' = 'read'): Promise<AccountsStore> {
    let parsed: AccountsStore;
    try {
      parsed = JSON.parse(await fs.readFile(this.getStorePath(), 'utf-8')) as AccountsStore;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && purpose === 'write') {
        throw new Error(`accounts.json is unreadable (${code ?? (err instanceof Error ? err.message : String(err))}) — refusing to write over it`);
      }
      return { ...EMPTY_STORE, accounts: {} };
    }
    // Defensive normalization: guarantee the shape downstream code relies on.
    return {
      activeKey: typeof parsed?.activeKey === 'string' ? parsed.activeKey : null,
      accounts: parsed?.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : {},
    };
  }

  /**
   * Write the store as pretty JSON — atomically, owner-only from the first byte (AC13).
   *
   * A temp file in the same directory, created 0600 and hardened, then renamed over the ledger.
   * Rewriting the ledger in place left a truncated file behind whenever the write died midway
   * (ENOSPC, a killed process), and the next save then built on it. Creating the file with its
   * final mode (instead of chmod after writing the tokens) also closes the window in which
   * another local user could open a freshly created ledger.
   */
  private async writeStore(store: AccountsStore): Promise<void> {
    const dataDir = this.getDataDir();
    await fs.mkdir(dataDir, { recursive: true });
    const storePath = this.getStorePath();
    const tmp = `${storePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(store, null, 2), { encoding: 'utf-8', mode: 0o600 });
      await this.hardenFilePermissions(tmp);
      await fs.rename(tmp, storePath);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  /** `store.accounts[key]` as an OWN entry only — never a prototype member like `constructor`. */
  private entryOf(store: AccountsStore, key: string): StoredAccount | undefined {
    return Object.prototype.hasOwnProperty.call(store.accounts, key) ? store.accounts[key] : undefined;
  }

  /**
   * Restrict the credential file to the owning user only.
   * - Unix: `chmod 0600`.
   * - Windows: POSIX modes are a no-op, so strip inherited ACEs and grant only the current
   *   user via `icacls`. Failure is logged and non-fatal (never blocks the write).
   */
  private async hardenFilePermissions(filePath: string): Promise<void> {
    if (process.platform === 'win32') {
      await this.hardenWindowsAcl(filePath);
      return;
    }
    try {
      await fs.chmod(filePath, 0o600);
    } catch (err) {
      log.warn(`chmod 0600 failed for ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** `icacls <file> /inheritance:r /grant:r "<USER>:F"` — best-effort, non-fatal. */
  private hardenWindowsAcl(filePath: string): Promise<void> {
    return new Promise<void>((resolve) => {
      const user = process.env.USERNAME || process.env.USER;
      if (!user) {
        log.warn('icacls hardening skipped: no USERNAME/USER in environment');
        resolve();
        return;
      }
      try {
        // Use the absolute path: the server's PATH may not include System32, so a bare `icacls`
        // spawn fails with ENOENT and silently skips the hardening (observed on this host).
        const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
        const icaclsPath = path.join(systemRoot, 'System32', 'icacls.exe');
        const child = spawn(icaclsPath, [filePath, '/inheritance:r', '/grant:r', `${user}:F`], {
          windowsHide: true,
        });
        child.on('error', (err) => {
          log.warn(`icacls hardening failed for ${filePath}: ${err.message}`);
          resolve();
        });
        child.on('exit', (code) => {
          if (code !== 0) log.warn(`icacls exited with code ${code} for ${filePath}`);
          resolve();
        });
      } catch (err) {
        log.warn(`icacls spawn failed for ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
        resolve();
      }
    });
  }

  /** Deterministic fallback key for a credential whose email is unknown (AC1a). */
  private fallbackKey(credential: ClaudeOAuthCredential): string {
    const token = credential.claudeAiOauth?.accessToken ?? '';
    const hash = createHash('sha256').update(token).digest('hex').slice(0, 8);
    return `account:${hash}`;
  }

  /** Project a stored entry to its token-free public summary (AC14/AC15). */
  private toSummary(key: string, account: StoredAccount, activeKey: string | null): AccountSummary {
    return {
      key,
      email: account.email,
      tier: storedAccountPlan(account),
      active: key === activeKey,
      lastUsedAt: account.lastUsedAt,
      ...(account.needsEmailBackfill ? { needsEmailBackfill: true } : {}),
      ...(account.credentialSuspect ? { credentialSuspect: true } : {}),
    };
  }

  // ── Public API ──

  /**
   * All stored accounts as token-free summaries (active account marked).
   *
   * Two stages on purpose: the integrity check does its own read-modify-write under the ledger
   * lock and returns, then the projection re-reads OUTSIDE the lock. Holding the lock across
   * both would nest it (the check already takes it) and would make a read wait behind a switch.
   * A path that slips between the two stages only means the list shows one generation older —
   * not a lost update.
   */
  async listAccounts(): Promise<AccountSummary[]> {
    // Opportunistic self-repair (AC11–13). Non-blocking: a switch can hold the ledger for tens
    // of seconds (two network calls plus two cross-process file locks) and a list read must not
    // queue behind that. Skipping costs nothing — marks and corrections are persisted, the
    // switch refusal reads the PERSISTED flag rather than a fresh check, and the next list or
    // the next boot runs it again.
    await this.verifyStoreIntegrity({ allowNetwork: false, wait: false });
    const store = await this.readStore();
    return Object.entries(store.accounts).map(([key, account]) =>
      this.toSummary(key, account, store.activeKey),
    );
  }

  /** The active store key (mirrors which credential is in `~/.claude/.credentials.json`). */
  async getActiveKey(): Promise<string | null> {
    return (await this.readStore()).activeKey;
  }

  /**
   * Which ledger slot owns `token` — the PURE core of the ownership question (BS-18 Task 1).
   *
   * Two steps, and both are needed: the local-only verdict, then the mapping of that verdict
   * onto a slot. Callers that only run the first get an identity with nothing to compare the
   * ledger against, which cannot answer "does the ledger point at the owner?" at all.
   *
   * Takes no lock and touches no file, so the integrity check — which already holds the ledger
   * AND has both inputs in hand — can call it inside its critical section without re-reading
   * them (a re-read there could observe a token another engine rotated mid-check, leaving the
   * marking decision and the ownership decision looking at different credentials).
   *
   * Returns null for BOTH ways of failing — no slot reached, or an identity that maps to no
   * slot. They are one answer for callers: there is nothing to compare the ledger with. Telling
   * them apart would let the display and the detector hold different notions of "unknown".
   */
  private resolveOwnerSlot(store: AccountsStore, token: string): OwnerSlot | null {
    const owner = resolveOwnerLocal(store, token);
    if (!owner) return null;
    // Local verdicts already carry their slot; only a cached `profile` verdict knows an
    // identity rather than a slot. Mapping a local one would discard a slot matched
    // byte-for-byte that nothing else can find again (see credentialOwnerService).
    const slotKey = owner.source === 'profile' ? resolveSlotForOwner(store, owner) : owner.slotKey ?? null;
    if (!slotKey || !store.accounts[slotKey]) return null;
    return { key: slotKey, email: owner.email, source: owner.source };
  }

  /**
   * Which ledger slot owns the credential currently on disk — LOCAL EVIDENCE ONLY (BS-18 AC2).
   *
   * The read-path entry to {@link resolveOwnerSlot}: reads the ledger and the live credential,
   * then answers with a slot key + email. Token material never leaves this method, which is why
   * this exists at all instead of exposing `readStore` / `readActiveCredential`.
   *
   * NEVER initiates a request. The account-info refresh behind it is a user-triggered REST
   * endpoint, so a lookup here would fire once per press — and the OAuth surface answers a
   * small burst with a 429 plus a 300s stand-down, which would make ownership permanently
   * unresolvable. Local-only is enforced by the entry point, not by discipline: use
   * `resolveOwnerLocal`, never `resolveOwner` / `resolveOwnerByProfile`.
   *
   * ⚠️ Takes NO ledger lock, and must not start. {@link verifyStoreIntegrity} calls the same
   * core while HOLDING the ledger; the mutex is non-reentrant, so a lock here would deadlock
   * against itself and never release — hanging the account list, the repair endpoint and every
   * switch, with no response at all (Express 4 cannot even turn it into a 500). The lock's unit
   * is read-modify-WRITE; plain reads (`getActiveKey`, `hasActiveCredential`) take none either.
   */
  async getLiveCredentialOwnerSlot(): Promise<OwnerSlot | null> {
    const store = await this.readStore();
    const live = await this.readActiveCredential();
    const token = live?.claudeAiOauth?.accessToken;
    if (typeof token !== 'string' || token.length === 0) return null;
    return this.resolveOwnerSlot(store, token);
  }

  /**
   * Who the CLI says is logged in, and which token is live — the zero-network evidence of a login
   * made outside Hammoc (SR-A v2 #11). A terminal `claude /login` issues a NEW token no slot holds,
   * so the ledger cannot name its owner offline; but that login rewrites the CLI's identity cache
   * along with the credential, while a token renewal leaves the identity alone. `identity` is the
   * cached account + organization (email when no uuid is cached), `fingerprint` the live token's
   * 12-char fingerprint — token material never leaves this method. No ledger lock (plain read).
   */
  async getLiveCredentialSignature(): Promise<{ identity: string | null; fingerprint: string | null }> {
    const cached = await this.readCliIdentity();
    const account = cached?.accountUuid ?? cached?.emailAddress;
    const identity = typeof account === 'string' && account.length > 0
      ? `${account}/${typeof cached?.organizationUuid === 'string' ? cached.organizationUuid : ''}`
      : null;
    const token = (await this.readActiveCredential())?.claudeAiOauth?.accessToken;
    return { identity, fingerprint: typeof token === 'string' && token.length > 0 ? fingerprint(token) : null };
  }

  /**
   * The plan of the credential currently on disk (`max`, `pro`, `team premium` …), or null when
   * the credential records none. The code is the credential's own — what an account was captured
   * and switched by; the engine's account report carries a display name instead, which the plan
   * was renamed in (seen 2026-10-31: a `max` credential reported as "Claude Ultra"). The code
   * cannot tell a Premium team / enterprise seat from a Standard one, so the seat comes from the
   * identity of `email`, the account shown for this credential ({@link planWithSeat}).
   *
   * Which identity: the CLI's live cache when it is that account's — the freshest, re-fetched by
   * the engine with the profile — else the identity captured into the slot that owns the live
   * credential. The cache is someone else's whenever its email differs: a CLI child that
   * outlived a switch can write the previous account's identity back into it. With a captured
   * identity at hand, an organization differing from it also rules the cache out (one email,
   * two organizations). No ledger lock (plain reads).
   */
  async getLiveCredentialPlan(email: string | null): Promise<string | null> {
    const live = await this.readActiveCredential();
    const code = live?.claudeAiOauth?.subscriptionType;
    if (typeof code !== 'string' || code.length === 0) return null;

    const token = live?.claudeAiOauth?.accessToken;
    let captured: Record<string, unknown> | undefined;
    if (typeof token === 'string' && token.length > 0) {
      const store = await this.readStore();
      const owner = this.resolveOwnerSlot(store, token);
      captured = owner ? store.accounts[owner.key]?.identity : undefined;
    }
    const cached = email ? await this.readCliIdentity() : null;
    const cacheIsTheAccount =
      !!cached &&
      cached.emailAddress === email &&
      (captured?.organizationUuid === undefined || cached.organizationUuid === captured.organizationUuid);
    return planWithSeat(code, (cacheIsTheAccount ? cached.seatTier : undefined) ?? captured?.seatTier);
  }

  /**
   * Whose credential this is, and whether a ledger slot already holds it — what an in-app login
   * uses to tell its own new credential apart from other writers of the shared file (RU-06.1 v2
   * #16): a resident engine renewing the same account's token, a switch planting a stored one.
   *
   * Network-permitted (`resolveOwner`) because it runs on the login capture's path and asks about
   * the very token that capture then saves: the profile verdict is cached per token, so the
   * capture reuses it instead of asking again, and a failed lookup is remembered for a minute,
   * so the login's poll cannot turn into a request burst. Takes no ledger lock (plain read).
   */
  async lookupCredentialOwner(token: string): Promise<{ owner: Owner | null; stored: boolean }> {
    const store = await this.readStore();
    const stored = Object.values(store.accounts).some((account) => account.credential?.claudeAiOauth?.accessToken === token);
    return { owner: await resolveOwner(store, token), stored };
  }

  /**
   * The last conclusion about ledger drift, or null for "none" (BS-18 AC13d).
   *
   * Read straight after a list read, this IS that request's own conclusion. A check that came
   * back `pending` leaves the previous conclusion standing, which is what lets a tab opened
   * during a switch still receive the finding from before it.
   */
  getLastDriftConclusion(): AccountDriftEvent | null {
    return this.lastDriftConclusion;
  }

  /** Set the active store key (no credential file write — see {@link switchAccount}). */
  async setActiveKey(key: string | null): Promise<void> {
    await this.withLedgerLock(() => this.setActiveKeyUnlocked(key));
  }

  private async setActiveKeyUnlocked(key: string | null): Promise<void> {
    const store = await this.readStore('write');
    store.activeKey = key;
    await this.writeStore(store);
  }

  /**
   * Insert or update an account entry (AC1, AC2, AC3). Keyed by email when present,
   * otherwise by the `account:<hash>` fallback (AC1a). Re-upserting the same key updates
   * in place — no duplicate (AC2). `Date()` is captured by the caller via `lastUsedAt`
   * defaulting to now here. Returns the resolved store key.
   */
  async upsertAccount(
    credential: ClaudeOAuthCredential,
    meta: UpsertAccountMeta,
  ): Promise<{ key: string; account: StoredAccount }> {
    return this.withLedgerLock(() => this.upsertAccountUnlocked(credential, meta));
  }

  private async upsertAccountUnlocked(
    credential: ClaudeOAuthCredential,
    meta: UpsertAccountMeta,
    /** A slot already proven to hold this credential — wins over the email/fallback key. */
    knownKey?: string,
  ): Promise<{ key: string; account: StoredAccount }> {
    const store = await this.readStore('write');
    const key = knownKey ?? meta.email ?? this.fallbackKey(credential);
    const existing = store.accounts[key];

    const account: StoredAccount = {
      email: meta.email,
      tier: meta.tier,
      credential,
      lastUsedAt: Date.now(),
      ...(meta.email ? {} : { needsEmailBackfill: true }),
      ...(meta.verifiedOwner ? { verifiedOwner: meta.verifiedOwner } : {}),
    };
    // Preserve nothing token-wise from the old entry — the fresh credential supersedes it.
    // A suspect mark is dropped along with it, which is exactly the intended (and only)
    // clearing path: a re-login is what proves the slot owns what it now holds (AC14).
    store.accounts[key] = account;
    void existing; // (in-place overwrite is intentional; AC2)
    await this.writeStore(store);
    return { key, account };
  }

  /**
   * Remove a stored account (AC8). Removing the currently active account is disallowed —
   * returns `{ removed: false, reason: 'active' }` so the caller can surface a 409.
   */
  async removeAccount(key: string): Promise<{ removed: boolean; reason?: 'active' | 'not-found' }> {
    return this.withLedgerLock(async () => {
      const store = await this.readStore('write');
      if (!this.entryOf(store, key)) return { removed: false, reason: 'not-found' as const };
      if (store.activeKey === key) return { removed: false, reason: 'active' as const };
      delete store.accounts[key];
      await this.writeStore(store);
      return { removed: true };
    });
  }

  /**
   * Capture the CURRENTLY ACTIVE credential into the store (Task 3 / AC1, AC1a, AC2, AC3).
   * Called right after a BS-7 login completes, when the live credential already is the new
   * account's. Reads the full `claudeAiOauth` block verbatim, takes the tier directly from it,
   * and keys the entry by the account its OWNER lookup names. Marks the captured account active.
   *
   * Returns null when there is no live credential — and also when the owner cannot be learned
   * right now (RU-06.1 v2 #20): the capture is then DEFERRED, never stored under a guessed key.
   * It asks again on its own and reports how that ended through
   * {@link onDeferredCaptureSettled}; the login itself stays in place either way.
   */
  async captureActiveCredential(email: string | null): Promise<{ key: string; account: StoredAccount } | null> {
    // A newer login supersedes whatever an earlier one was still waiting to save: the credential
    // that capture was saving is no longer the live one.
    this.cancelDeferredCapture();
    this.unsavedCapture = null;
    const attempt = await this.withLedgerLock(() => this.captureAttemptUnlocked(email, null));
    if (attempt.kind === 'unverified') {
      this.scheduleDeferredCapture(attempt.fingerprint, 0);
      return null;
    }
    return attempt.kind === 'captured' ? attempt.result : null;
  }

  /**
   * Subscribe to how a deferred login capture ended (one listener — the emitting layer).
   * Returns the unsubscribe function.
   */
  onDeferredCaptureSettled(listener: (outcome: DeferredCaptureOutcome) => void): () => void {
    this.deferredCaptureListener = listener;
    return () => {
      if (this.deferredCaptureListener === listener) this.deferredCaptureListener = null;
    };
  }

  /**
   * "Try again" after a deferred capture gave up: one attempt now, then a new round of retries
   * behind it. The attempt is a retry of the credential the capture gave up on (see
   * `captureAttemptUnlocked`), and its outcome is reported like a deferred one, including an
   * immediate success, which nobody is awaiting here.
   */
  async retryLoginCapture(): Promise<void> {
    // Already retrying — another tab's "try again", or this one's while the lookup still fails.
    // Cancelling that would drop the only attempt that can still save the login (verify6 new-3a);
    // its outcome reaches every tab when it settles.
    if (this.deferredCapture) return;
    const pending = { fingerprint: this.unsavedCapture, attempt: -1, timer: null };
    this.unsavedCapture = null;
    this.deferredCapture = pending;
    await this.runDeferredCapture(pending);
  }

  /** Drop a pending deferred capture and its timer (a newer capture; tests). */
  cancelDeferredCapture(): void {
    if (this.deferredCapture?.timer) clearTimeout(this.deferredCapture.timer);
    this.deferredCapture = null;
  }

  private notifyDeferredCapture(outcome: DeferredCaptureOutcome): void {
    try {
      this.deferredCaptureListener?.(outcome);
    } catch (err) {
      log.warn(`deferred capture listener threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** A finished (non-`unverified`) attempt as the outcome the user is told. */
  private settledOutcome(attempt: Exclude<CaptureAttempt, { kind: 'unverified' }>): DeferredCaptureOutcome {
    if (attempt.kind === 'captured') return { saved: true, ...attempt.result, active: true };
    // No longer the live login. Stored after all (a switch's re-snapshot learned its owner) is a
    // save; otherwise it can no longer be read, so the login has to be repeated to save it.
    if (attempt.kind === 'replaced' && attempt.stored) return { saved: true, ...attempt.stored, active: false };
    return { saved: false, reason: 'gone' };
  }

  private scheduleDeferredCapture(fp: string | null, attempt: number): void {
    if (attempt >= CAPTURE_RETRY_DELAYS_MS.length) {
      this.deferredCapture = null;
      this.unsavedCapture = fp;
      log.warn(`capture: owner of fp=${fp} still unknown after ${attempt} retries — login kept, account NOT saved`);
      this.notifyDeferredCapture({ saved: false, reason: 'unverified' });
      return;
    }
    const pending: { fingerprint: string | null; attempt: number; timer: ReturnType<typeof setTimeout> | null } = {
      fingerprint: fp,
      attempt,
      timer: null,
    };
    pending.timer = setTimeout(() => void this.runDeferredCapture(pending), CAPTURE_RETRY_DELAYS_MS[attempt]);
    pending.timer.unref?.();
    this.deferredCapture = pending;
  }

  private async runDeferredCapture(pending: { fingerprint: string | null; attempt: number }): Promise<void> {
    if (this.deferredCapture !== pending) return;
    let attempt: CaptureAttempt;
    try {
      attempt = await this.withLedgerLock(() => this.captureAttemptUnlocked(null, { fingerprint: pending.fingerprint }));
    } catch (err) {
      log.warn(`deferred capture attempt failed: ${err instanceof Error ? err.message : String(err)}`);
      attempt = { kind: 'unverified', fingerprint: pending.fingerprint };
    }
    // Superseded (a newer login) while this one waited for the ledger.
    if (this.deferredCapture !== pending) return;
    if (attempt.kind === 'unverified') {
      // Follow the credential the attempt found live — the same login, possibly renewed.
      this.scheduleDeferredCapture(attempt.fingerprint, pending.attempt + 1);
      return;
    }
    this.deferredCapture = null;
    this.notifyDeferredCapture(this.settledOutcome(attempt));
  }

  /**
   * One capture attempt (caller holds the ledger lock). `retry` marks a retry of an earlier
   * capture, with the fingerprint of the credential that capture was saving (null: nothing
   * remembered — a server restart). A live credential that differs from it does not by itself
   * mean the login is gone (verify6 new-3): the engine renews the same login's access token, and
   * a restart forgets the fingerprint. The login is `replaced` only when nothing is live or the
   * live credential is another stored account's (a switch) — that one is never captured in its
   * place (verify5 new-2). An unstored live credential is captured under its looked-up owner,
   * never a guessed key, like any login.
   */
  private async captureAttemptUnlocked(email: string | null, retry: { fingerprint: string | null } | null): Promise<CaptureAttempt> {
    const credential = await this.readActiveCredential();
    const token = credential?.claudeAiOauth?.accessToken ?? '';
    const fp = fingerprint(token);
    if (retry && (!credential || fp !== retry.fingerprint)) {
      const stored = retry.fingerprint === null ? null : await this.slotHoldingFingerprintUnlocked(retry.fingerprint);
      if (stored || !credential || (await this.slotHoldingFingerprintUnlocked(fp))) return { kind: 'replaced', stored };
    }
    if (!credential) {
      log.warn('captureActiveCredential: no active credential to capture');
      return { kind: 'no-credential' };
    }
    const tier = credential.claudeAiOauth?.subscriptionType ?? null;
    const store = await this.readStore('write');

    // Ask WHO this credential belongs to BEFORE it is planted anywhere.
    //
    // Order matters twice over. (1) A token that is already sitting in a slot resolves
    // locally, and a local verdict may not create a record — do it afterwards and the record
    // is never written at all. Right now this token is in no slot, so the lookup falls
    // through to the profile and comes back verified. (2) The `email` we were handed passed
    // through identity reconciliation, which substitutes the ledger's ACTIVE account's email
    // when it decides the bootstrap identity looks stale — and a re-login satisfies that rule
    // (the account being re-logged-in is a stored, inactive one). Using it as the store key
    // would drop this fresh credential into the OTHER account's slot, replacing that
    // account's real token permanently.
    //
    // No slot-count gate here, unlike the backup routing: an empty store is the FIRST login,
    // and this very verdict is what decides that account's key and its record eligibility.
    const owner = await resolveOwner(store, token);
    if (!owner) {
      // No verdict (a 429, a timeout). The handed-in email is exactly the guess (2) warns about,
      // so it is not used as a key — storing nothing yet is better than writing this token into
      // another account's slot (RU-06.1 v2 #20, owner decision 2026-10-27; this replaced AC5's
      // "store under a possibly wrong key"). The caller retries the lookup.
      log.warn(`capture: owner lookup for fp=${fp} failed — deferring the capture`);
      return { kind: 'unverified', fingerprint: fp };
    }
    const verified = owner.source === 'profile' ? owner : null;
    if (verified?.email && email && verified.email !== email) {
      log.warn(`capture: caller-supplied email disagrees with the verified owner (fp=${fp}) — following the profile`);
    }
    // A local verdict means a slot already holds this very token: that slot is the key.
    const knownKey = verified ? undefined : owner.slotKey;
    const keyEmail = owner.email;
    const verifiedOwner: VerifiedOwner | undefined =
      verified && verified.accountUuid
        ? { email: verified.email, accountUuid: verified.accountUuid, fingerprint: fp, verifiedAt: Date.now() }
        : undefined;

    const result = await this.upsertAccountUnlocked(credential, { email: keyEmail, tier, verifiedOwner }, knownKey);
    await this.setActiveKeyUnlocked(result.key);

    // The login PTY also rewrote the CLI's identity cache (`oauthAccount` in `~/.claude.json`).
    // Capture it alongside the credential — a later switch back to this account must restore
    // it, or the CLI keeps reporting the identity of whoever logged in last. Only attach when
    // the cached identity provably belongs to this login (emailAddress match): the config
    // write and the credential write are separate steps in the CLI, so an unmatched value
    // could still be the previous account's.
    //
    // That comparison follows the KEY's owner, never the handed-in email — the previous
    // account's identity is what is on disk at this moment (reconciliation fires a self-healing
    // re-assert of the ACTIVE account's identity that lands before we get here), and comparing
    // against the handed-in email would stamp it onto the new owner's slot: "the token is B's,
    // the screen says A", manufactured inside the very fix meant to remove it.
    if (keyEmail) {
      const identity = await this.readCliIdentity();
      if (identity && identity.emailAddress === keyEmail) {
        const attachStore = await this.readStore('write');
        const entry = attachStore.accounts[result.key];
        if (entry) {
          entry.identity = identity;
          await this.writeStore(attachStore);
          result.account.identity = identity;
        }
      }
    }
    log.info(`captured credential for account key=${result.key} (tier=${tier ?? 'unknown'}, owner=${owner.source})`);
    return { kind: 'captured', result };
  }

  /** The ledger slot whose stored access token has this fingerprint, or null (caller holds the lock). */
  private async slotHoldingFingerprintUnlocked(fp: string): Promise<{ key: string; account: StoredAccount } | null> {
    const store = await this.readStore();
    for (const [key, account] of Object.entries(store.accounts)) {
      const token = account.credential?.claudeAiOauth?.accessToken;
      if (typeof token === 'string' && token.length > 0 && fingerprint(token) === fp) return { key, account };
    }
    return null;
  }

  /**
   * Switch the active account (AC9, AC10, AC11, AC12). Renews the target's token first when it is
   * expired or close to it, and REFUSES the switch outright when the endpoint rejects that refresh
   * token rather than writing a credential no engine can renew. Planting a dead credential is what
   * ends every live turn with "OAuth session expired and could not be refreshed"; a refused switch
   * costs one re-login of the one account instead.
   */
  async switchAccount(key: string): Promise<
    | { switched: true; reauthRequired: boolean; account: StoredAccount }
    | { switched: false; reason: AccountSwitchRefusalReason }
  > {
    return this.withLedgerLock(() => this.switchAccountUnlocked(key));
  }

  private async switchAccountUnlocked(key: string): Promise<
    | { switched: true; reauthRequired: boolean; account: StoredAccount }
    | { switched: false; reason: AccountSwitchRefusalReason }
  > {
    const store = await this.readStore('write');
    const account = this.entryOf(store, key);
    if (!account) return { switched: false, reason: 'not-found' };

    // Refuse a slot the integrity check flagged as holding someone else's credential (AC14).
    // This test sits HERE — before the re-snapshot and before the renewal attempt — because a
    // refusal decided later would already have spent an ownership lookup and a token-endpoint
    // request on a switch that was never going to happen, and "a refused switch has no side
    // effects" would stop being true.
    if (account.credentialSuspect) {
      log.warn(`switch refused: account key=${key} is marked credential-suspect — re-login required`);
      return { switched: false, reason: 'credential-suspect' };
    }

    // Before overwriting the credential file, snapshot the CURRENT active credential back into
    // the store. The CLI binary continuously refreshes the active token (new accessToken +
    // potentially rotated refreshToken), but accounts.json still holds the copy from the
    // original login. Without this, switching away from A and then back writes the stale original
    // token — whose refreshToken may have been rotated and revoked.
    let snapshotToken = await this.resnapshotActiveCredentialInStore(store);

    // Renew the target's token when it is expired OR about to be: planting one that dies minutes
    // later just moves the failure into the user's next turn. Renewing an idle account's chain is
    // safe — no engine holds it — but we deliberately do NOT renew a healthy token, because
    // rotation invalidates every other copy of that chain (another machine signed into the same
    // account included).
    const expiresAt = account.credential.claudeAiOauth?.expiresAt;
    const needsRenewal = typeof expiresAt !== 'number' || expiresAt - Date.now() < SWITCH_RENEWAL_WINDOW_MS;
    let reauthRequired = false;

    if (needsRenewal) {
      const outcome = await this.refreshCredential(account.credential);
      if (outcome.ok) {
        account.credential = outcome.credential;
        account.tier = outcome.credential.claudeAiOauth?.subscriptionType ?? account.tier;
        log.info(`renewed token for account key=${key} ahead of the switch`);
        // Persist the renewed grant NOW. The renewal rotated this account's refresh token on the
        // server side, so the copy in the ledger died with it; kept only in memory until the end
        // of the switch, a failed credential write below (lock timeout, rename refusal, ENOSPC)
        // threw it away and left the account needing a re-login.
        await this.writeStore(store);
      } else if (outcome.dead) {
        // The endpoint REJECTED the refresh token: this chain is gone, and writing it would hand
        // every engine a credential it cannot renew — each live turn would then die with an
        // authentication error at its next renewal. Refuse instead, keeping the working credential
        // on disk, and let the user re-login into this one account.
        log.warn(`switch refused: account key=${key} has a dead refresh token — re-login required`);
        // Persist the re-snapshot above so the STILL-active account keeps its live token.
        await this.writeStore(store);
        return { switched: false, reason: 'reauth-required' };
      } else {
        // Could not reach the endpoint — the token itself may well be fine. Proceed with the
        // stored credential and let the engine renew it under its own lock.
        reauthRequired = typeof expiresAt === 'number' && expiresAt < Date.now();
        log.warn(`token renewal for account key=${key} failed transiently — switching with the stored credential (reauthRequired=${reauthRequired})`);
      }
    }

    // Replace the live credential only if it is still the one snapshotted above. The snapshot and
    // the renewal ran outside the engine's refresh lock (they wait on the network, and holding the
    // lock that long could outlast the engine's own lock retry budget and fail ITS renewal), so an
    // engine may have rotated the live token in the meantime — overwriting that would lose the outgoing account's newest refresh token, leaving
    // only the rotated-away copy in the ledger. When it moved, snapshot the newer one and retry.
    for (let attempt = 1; !(await this.writeCredentialFileAtomic(account.credential, snapshotToken)); attempt++) {
      if (attempt >= SWITCH_SNAPSHOT_ATTEMPTS) {
        throw new Error('the live credential kept changing during the switch — try again');
      }
      log.warn(`switch: the live credential changed after it was snapshotted — re-snapshotting (attempt ${attempt + 1})`);
      snapshotToken = await this.resnapshotActiveCredentialInStore(store);
      await this.writeStore(store);
    }

    // Swap the CLI's identity cache together with the credential. The CLI reports "who is
    // logged in" from `oauthAccount` in `~/.claude.json` (verified: a fresh bootstrap after a
    // credential-only swap still returns the previous login), so leaving it behind makes every
    // subsequent identity readout — settings card refresh, session-context email — show the old
    // account. With no captured identity, drop the field: the CLI re-fetches the profile from
    // the API on its next launch and rewrites the cache for the live token (verified).
    if (account.identity) {
      await this.writeCliIdentity(account.identity);
    } else {
      await this.writeCliIdentity(null);
    }

    account.lastUsedAt = Date.now();
    store.activeKey = key;
    await this.writeStore(store);

    return { switched: true, reauthRequired, account };
  }

  /**
   * Back-fill the email on the ACTIVE account when it was stored under the `account:<hash>`
   * fallback (AC1a / AC3). Called after a switch once accountInfoService resolves an email for
   * the now-active credential. Re-keys the entry from the fallback to the email key, clears the
   * back-fill flag, and moves the active marker. No-op when the active account already has an
   * email or no active account exists. Returns the (possibly new) active key.
   *
   * ## Why an ownership guard sits in a "display" path (BS-18 AC3)
   *
   * This writes a DISPLAYED email into whichever slot the ledger calls active and then moves
   * that slot to the email's key. It never asks who owns anything, and that was safe only
   * because the display email always described the active slot. BS-18 inverts that rule: the
   * display now names the owner of the LIVE credential, which during drift is by definition a
   * different account. Re-keying then lands the fallback slot on top of the owner's real entry
   * — stored credential included — and that token is gone for good, which is the very accident
   * BS-17 exists for. So: owner slot known and different from the active slot ⇒ write nothing.
   *
   * The guard lives HERE rather than at the call site, so any future caller inherits it — the
   * same reason the integrity check keeps its never-throws promise inside itself. It is
   * deliberately NOT "refuse when ownership is unknown": there the display falls back to the
   * old rules too, so behaviour must stay exactly as it is today — widening it would switch off
   * the post-login email resolution this function exists for.
   */
  async backfillActiveEmail(email: string): Promise<string | null> {
    if (!email) return (await this.readStore()).activeKey;

    // Decide "there is nothing to write" WITHOUT the lock. This runs on every account-list
    // read but almost never writes, and the account list is exactly the request that must not
    // stall behind a switch holding the ledger for tens of seconds. This is not an extension
    // of the integrity check's skip-if-busy rule — nothing is skipped here; a call that DOES
    // write still waits for the lock and re-reads inside it, so no update can be lost.
    const probe = await this.readStore();
    if (!probe.activeKey) return null;
    const probed = probe.accounts[probe.activeKey];
    if (!probed || probed.email) return probe.activeKey;

    return this.withLedgerLock(async () => {
      const store = await this.readStore('write');
      const oldKey = store.activeKey;
      if (!oldKey) return null;
      const account = store.accounts[oldKey];
      if (!account || account.email) return oldKey; // already has an email — nothing to back-fill

      // Ownership is re-checked HERE, inside the lock, for the same reason the emptiness probe
      // above is re-done here: a switch could have landed between the two.
      const live = await this.readActiveCredential();
      const liveToken = live?.claudeAiOauth?.accessToken;
      const ownerSlot = typeof liveToken === 'string' && liveToken.length > 0
        ? this.resolveOwnerSlot(store, liveToken)
        : null;
      if (ownerSlot && ownerSlot.key !== oldKey) {
        log.warn(`email back-fill skipped: the live credential belongs to slot=${ownerSlot.key}, not the active slot=${oldKey}`);
        return oldKey;
      }
      // An email that already keys ANOTHER slot cannot be this slot's: the ledger keys every
      // account by its own email. It is a display value left over from that other account — a
      // switch into an email-less slot does not refresh the cached identity — and re-keying onto
      // it replaced that account's entry, stored credential included. The owner check above
      // cannot see this: here the active slot really does own the live credential.
      if (oldKey !== email && this.entryOf(store, email)) {
        log.warn(`email back-fill skipped: ${email} already keys another slot — not re-keying slot=${oldKey} onto it`);
        return oldKey;
      }

      account.email = email;
      delete account.needsEmailBackfill;
      if (oldKey !== email) {
        delete store.accounts[oldKey];
        store.accounts[email] = account;
        store.activeKey = email;
      }
      await this.writeStore(store);
      log.info(`back-filled email for account: ${oldKey} → ${email}`);
      return store.activeKey;
    });
  }

  /**
   * Re-read the credential file and write it back into the slot that OWNS it.
   *
   * The CLI refreshes the live token continuously (new accessToken, sometimes a rotated
   * refreshToken) while accounts.json still holds the copy from the original login, so this
   * back-sync is what keeps a stored credential usable. It used to write into
   * `store.activeKey`'s slot — and that single assumption is what destroyed data: whenever the
   * live file had drifted from the ledger (an engine that outlived a switch rewrote it), the
   * back-sync copied one account's token over ANOTHER account's slot and the overwritten
   * account's real token was gone. Ownership is therefore established first, and the write
   * follows the owner rather than the ledger.
   *
   * When ownership cannot be established, nothing is written at all: writing the wrong thing is
   * strictly worse than writing nothing (AC6). The switch itself continues either way.
   *
   * Returns the live access token it read (null when there was none), whether or not it could be
   * stored — the switch replaces the live file only while it still holds exactly this token.
   */
  private async resnapshotActiveCredentialInStore(store: AccountsStore): Promise<string | null> {
    const live = await this.readActiveCredential();
    const token = live?.claudeAiOauth?.accessToken;
    if (!live || !token) return null;

    // Nothing to write into — skip the lookup entirely. (Only the ZERO case: with a single slot
    // this path is still meaningful and still needed. That is where a rotated token gets
    // written back, and matching this gate to the integrity check's "2 or more" would silently
    // switch that off for every single-account user, whose next switch would then try a
    // long-superseded refresh token.)
    if (Object.keys(store.accounts).length === 0) return token;

    const fp = fingerprint(token);
    const owner = await resolveOwner(store, token);
    if (!owner) {
      log.warn(`re-snapshot skipped: could not establish who owns the live credential (fp=${fp})`);
      return token;
    }
    // Local verdicts already know their slot; only a profile verdict — which knows an identity,
    // not a slot — needs mapping. Routing local ones through the mapper too would lose a
    // fallback-key slot that was just matched byte-for-byte and cannot be found by any other
    // means.
    const slotKey = owner.source === 'profile' ? resolveSlotForOwner(store, owner) : owner.slotKey ?? null;
    const target = slotKey ? store.accounts[slotKey] : undefined;
    if (!slotKey || !target) {
      log.warn(`re-snapshot skipped: the owner of the live credential is not in the store (fp=${fp}, source=${owner.source})`);
      return token;
    }

    target.credential = live;
    const tier = live.claudeAiOauth?.subscriptionType;
    if (tier) target.tier = tier;

    // The ledger said someone else was active. Believe the evidence, not the bookkeeping.
    if (store.activeKey !== slotKey) {
      log.warn(`re-snapshot: activeKey corrected ${store.activeKey ?? '(none)'} → ${slotKey} (fp=${fp}, source=${owner.source})`);
      store.activeKey = slotKey;
    }

    if (owner.source === 'profile') this.applyVerifiedOwner(target, owner, fp);

    // Also re-snapshot the CLI identity cache when it belongs to this account. This is how
    // legacy entries (captured before the identity field existed) converge: once the CLI has
    // regenerated `oauthAccount` for this account, switching away stores it, and every later
    // switch back can restore it directly instead of relying on regeneration. Routed to the
    // SAME owner slot as the credential — fixing one and leaving the other would keep the same
    // contamination alive at a smaller scale.
    const identity = await this.readCliIdentity();
    if (identity && target.email && identity.emailAddress === target.email) {
      target.identity = identity;
    }
    // No writeStore here — the caller (switchAccount) writes after updating the target too.
    return token;
  }

  /**
   * Persist a profile-grade verdict on `account` and fill in a missing email. Returns whether
   * anything actually changed, so callers can honour the no-change/no-write rule (AC13):
   * refreshing only `verifiedAt` would rewrite the ledger on every single boot.
   *
   * Only ever called with a `profile` verdict — see credentialOwnerService for why a local
   * guess must never be frozen into a record.
   */
  private applyVerifiedOwner(account: StoredAccount, owner: Owner, fp: string): boolean {
    if (!owner.accountUuid) return false;
    let changed = false;

    const existing = account.verifiedOwner;
    if (!existing || existing.fingerprint !== fp || existing.accountUuid !== owner.accountUuid) {
      account.verifiedOwner = {
        email: owner.email,
        accountUuid: owner.accountUuid,
        fingerprint: fp,
        verifiedAt: Date.now(),
      };
      changed = true;
    }

    // Fill the email while we hold a verified one. Leaving it empty leaves a loaded gun: the
    // email back-fill re-keys the ACTIVE slot using a cached display email it never verified,
    // and if that key is already taken it replaces that account's entry wholesale — the same
    // destruction as the two routing bugs, by a third route. Filling it here makes the back-fill
    // return early forever after. Deliberately NOT re-keyed: if the email key is already
    // occupied, re-keying IS the overwrite, and a fallback key harms neither display nor
    // ownership resolution (which goes by accountUuid).
    if (!account.email && owner.email) {
      account.email = owner.email;
      delete account.needsEmailBackfill;
      changed = true;
    }
    return changed;
  }

  /**
   * Public convenience: re-snapshot the active credential AND persist immediately.
   * Called before a login PTY overwrites the credential file with a new account.
   */
  async resnapshotAndSave(): Promise<void> {
    await this.withLedgerLock(async () => {
      const store = await this.readStore('write');
      await this.resnapshotActiveCredentialInStore(store);
      await this.writeStore(store);
    });
  }

  // ── Store integrity (BS-17 AC11–15) ──

  /**
   * Detect and self-repair a store that has already been contaminated.
   *
   * Two INDEPENDENT detection rules — not two stages of one pipeline:
   *
   *   A. Two slots holding the same token fingerprint. Nothing to do with the live file: once
   *      the real owner's engine rotates its token, the live file moves on while both slots
   *      still hold the old one. Gating this rule on a live comparison would therefore drop
   *      exactly the case it exists for, and so would judging the group by the live token — the
   *      group is judged by ITS OWN fingerprint.
   *   B. Compare the live credential against its real owner. Locally this yields the
   *      `activeKey` correction; at startup a forced profile verdict additionally catches the
   *      "rotated, then contaminated" shape, where the fingerprints no longer collide at all
   *      and no local computation can tell who owns what.
   *
   * `allowNetwork` decides what evidence is available; `wait` decides whether a contended
   * ledger is waited for. They are separate on purpose — folding them together would make the
   * concurrency regression test non-deterministic (a check that skipped is a check that proves
   * nothing about mutual exclusion). Their safe defaults point in OPPOSITE directions: forget
   * `allowNetwork` and no request goes out; forget `wait` and the check still runs.
   *
   * NEVER THROWS. This is opportunistic repair riding on callers that must not be able to fail
   * because of it — a read-only endpoint BS-8 deliberately made total, and a fire-and-forget
   * startup call. The promise is kept here rather than at each call site so the next path that
   * calls this inherits it instead of having to remember a `.catch`.
   *
   * Returns its {@link DriftVerdict} and remembers the last CONCLUSION (BS-18 AC13a) — the
   * detector is this function, not a second copy of its arithmetic elsewhere. It reports; it
   * never emits. Sockets belong to a layer that knows about them.
   */
  async verifyStoreIntegrity(options?: { allowNetwork?: boolean; wait?: boolean }): Promise<DriftVerdict> {
    const allowNetwork = options?.allowNetwork ?? false;
    const wait = options?.wait ?? true;

    const release = wait ? await this.ledger.acquire() : await this.ledger.tryAcquire();
    // Busy: nothing was computed, so there is no conclusion to report and the previous one
    // stands. A later list read or the next boot re-runs this.
    if (!release) return { state: 'pending' };
    /**
     * Starts as `pending` and is only ever promoted by reaching a conclusion, which is what
     * makes every early exit and every exception fall into the right bucket by construction.
     */
    let verdict: DriftVerdict = { state: 'pending' };
    /**
     * The drift payload IF the pointer correction fails to reach disk. Captured before the
     * correction is applied in memory: reading the ledger after the fact yields the corrected
     * value, and the banner would then report "actual A / ledger A" and say nothing at all.
     * Left null when only a suspect mark was pending — an unwritten mark is not drift.
     */
    let uncommittedDrift: AccountDriftEvent | null = null;
    try {
      const store = await this.readStore('write');
      let changed = false;

      const fingerprintBySlot = new Map<string, string>();
      for (const [key, account] of Object.entries(store.accounts)) {
        const token = account.credential?.claudeAiOauth?.accessToken;
        if (typeof token === 'string' && token.length > 0) fingerprintBySlot.set(key, fingerprint(token));
      }

      const mark = (slotKey: string, fp: string, reason: string, source: string): void => {
        if (store.accounts[slotKey]?.credentialSuspect) return;
        store.accounts[slotKey].credentialSuspect = true;
        changed = true;
        log.warn(`integrity: marked slot=${slotKey} credential-suspect (${reason}, fp=${fp}, source=${source})`);
      };

      // ── Rule A — duplicate fingerprints, live file irrelevant ──
      const groups = new Map<string, string[]>();
      for (const [key, fp] of fingerprintBySlot) {
        const group = groups.get(fp);
        if (group) group.push(key);
        else groups.set(fp, [key]);
      }
      for (const [fp, slotKeys] of groups) {
        if (slotKeys.length < 2) continue;
        const groupToken = store.accounts[slotKeys[0]].credential.claudeAiOauth.accessToken;
        const owner = resolveOwnerLocal(store, groupToken);
        const ownerSlot = owner
          ? (owner.source === 'profile' ? resolveSlotForOwner(store, owner) : owner.slotKey ?? null)
          : null;
        // Marking demands a VERIFIED owner. With only a fingerprint (or nothing), either slot
        // is a guess — and a wrong guess blocks a healthy account behind a re-login, so the
        // damage is lopsided. A duplicate group is multi-match by definition, so the local
        // chain already returns null unless a record or cached profile verdict decides it.
        if (!owner || owner.source === 'fingerprint' || !ownerSlot) {
          log.warn(`integrity: ${slotKeys.length} slots share fp=${fp} but the owner could not be established — not marking`);
          continue;
        }
        for (const slotKey of slotKeys) {
          if (slotKey !== ownerSlot) mark(slotKey, fp, `duplicate of owner slot=${ownerSlot}`, owner.source);
        }
      }

      // ── Rule B — live credential vs. its real owner ──
      const live = await this.readActiveCredential();
      const liveToken = live?.claudeAiOauth?.accessToken;
      if (typeof liveToken === 'string' && liveToken.length > 0) {
        const liveFp = fingerprint(liveToken);
        // Read the local verdict BEFORE any lookup: a successful lookup seeds the verdict cache,
        // which is the first link of the local chain, and would then mask the fingerprint step
        // that the `activeKey` correction still depends on below. Same core the display layer
        // calls, so "who owns the live credential" has exactly one implementation.
        const localSlot = this.resolveOwnerSlot(store, liveToken);

        // Only open a request when there is something to judge. Contamination needs two slots
        // by definition — below that there is nothing to mark and nothing to re-point, so the
        // detector loses no power, while a missing gate would cost every single-account user a
        // round trip plus a permanent "owner not in the store" warning on every boot. The gate
        // covers the REQUEST only: the local checks below run regardless of slot count.
        const mayOpenProfile = allowNetwork && Object.keys(store.accounts).length >= 2;
        const profileOwner = mayOpenProfile ? await resolveOwnerByProfile(liveToken) : null;
        if (mayOpenProfile && !profileOwner) {
          log.warn(`integrity: profile verification failed (fp=${liveFp}) — continuing with the local verdict only`);
        }

        const profileSlot = profileOwner ? resolveSlotForOwner(store, profileOwner) : null;
        if (profileOwner && !profileSlot) {
          // The verified owner is not in this store (an external `claude /login`, or a legacy
          // fallback-key slot with nothing to match on). Comparing "holder" against a null
          // owner would make `holder !== null` true and mark a perfectly healthy slot on every
          // boot — permanently, since marks are never cleared. Skip the comparison instead.
          log.warn(`integrity: the verified owner of the live credential (fp=${liveFp}) maps to no slot — no marking, no profile-derived correction`);
        }
        if (profileOwner && profileSlot) {
          for (const [slotKey, fp] of fingerprintBySlot) {
            if (fp === liveFp && slotKey !== profileSlot) {
              mark(slotKey, fp, `holds the live credential owned by slot=${profileSlot}`, profileOwner.source);
            }
          }
          if (this.applyVerifiedOwner(store.accounts[profileSlot], profileOwner, liveFp)) changed = true;
        }

        // `activeKey` follows the best verdict that actually names a slot. The local one still
        // applies when a profile verdict could not be mapped — a fingerprint match names its
        // slot directly, and dropping that would silently switch off drift correction for
        // exactly the legacy slots that cannot be mapped any other way.
        const correctedSlot = profileSlot ?? localSlot?.key ?? null;
        // "Identified" means the slot the correction actually rests on, not whatever the local
        // window alone would answer. Only the startup path can make those differ, and there the
        // profile verdict wins — reading `pending` off a local miss would discard the ONE
        // conclusion reachable after a token rotation, with no later chance to re-derive it.
        if (correctedSlot) {
          if (store.activeKey !== correctedSlot) {
            const source = profileSlot ? profileOwner!.source : localSlot!.source;
            uncommittedDrift = {
              actualKey: correctedSlot,
              // The verdict's own email first: a persisted record can name an owner whose slot
              // still carries no email of its own.
              actualEmail: (profileSlot ? profileOwner!.email : localSlot!.email)
                ?? store.accounts[correctedSlot]?.email ?? null,
              ledgerKey: store.activeKey,
              ledgerEmail: store.activeKey ? store.accounts[store.activeKey]?.email ?? null : null,
            };
            store.activeKey = correctedSlot;
            changed = true;
            log.warn(`integrity: activeKey corrected → ${correctedSlot} (fp=${liveFp}, source=${source})`);
          }
          // A conclusion exists either way; whether it survives to disk is decided by the write.
          verdict = { state: 'clean' };
        }
      } else {
        // No live credential (a logout, typically). Nothing is being billed, so nothing can be
        // adrift — that is a CONCLUSION, not an absence of one. Leaving it pending would keep
        // the previous finding alive and go on telling a logged-out user which account is "in
        // use right now".
        verdict = { state: 'clean' };
      }

      // No-change means no write (AC13): the list path calls this on every read, and a store
      // rewritten each time would defeat the point.
      if (changed) await this.writeStore(store);
    } catch (err) {
      // Swallow, so a failed repair cannot take down the request it rode in on. `readStore` and
      // `readActiveCredential` are already total, but `writeStore` can still throw (ENOSPC,
      // EACCES, EROFS, a ledger path that has become a directory) — and it only runs once a
      // repair was actually found, i.e. exactly when the account list matters most. Express 4
      // does not forward an async handler's rejection to the error middleware, so escaping here
      // would mean NO response at all rather than a 500: a read-only endpoint turned into a
      // hanging one. The `finally` below still releases the ledger.
      //
      // Only a correction that was COMPUTED and then failed to persist is drift — the state
      // nothing else will heal, and the only one worth a banner. Everything thrown earlier has
      // no conclusion behind it and stays pending; mapping the whole catch to "drift" would
      // raise a banner with nothing in it.
      if (uncommittedDrift) verdict = { state: 'drift', drift: uncommittedDrift };
      log.warn(`integrity: check failed — ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      release();
    }

    // `pending` deliberately does not touch the stored conclusion — see the field's comment.
    if (verdict.state === 'drift') this.lastDriftConclusion = verdict.drift;
    else if (verdict.state === 'clean') this.lastDriftConclusion = null;
    return verdict;
  }

  // ── OAuth token refresh ──

  /**
   * Exchange a refresh token for a fresh grant via the Claude OAuth endpoint, distinguishing a
   * REJECTED refresh token (the chain is dead — only a login recovers) from a transient failure
   * (the token is probably fine, we just could not reach the endpoint). The caller must treat
   * those two differently: planting a dead credential breaks every session, while refusing on a
   * network blip would block the user for nothing.
   *
   * Persists every field the endpoint restates, not just the access token. `refresh_token_expires_in`
   * matters most: it is the hard deadline of the refresh chain, and keeping an older grant's copy
   * of it makes the re-login prompt fire against a stale date (or never fire at all).
   */
  private async refreshCredential(credential: ClaudeOAuthCredential): Promise<RefreshOutcome> {
    const oauth = credential.claudeAiOauth;
    const refreshToken = oauth?.refreshToken;
    if (!refreshToken) {
      // No refresh token at all is not recoverable by retrying — it needs a login, same as a
      // rejected one.
      log.warn('refreshCredential: no refresh_token available');
      return { ok: false, dead: true };
    }

    try {
      const res = await fetch(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'anthropic-beta': 'oauth-2025-04-20',
        },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          // Stay on the client the grant was issued to when the credential records one.
          client_id: oauth?.clientId ?? OAUTH_CLIENT_ID,
        }),
        signal: AbortSignal.timeout(OAUTH_REFRESH_TIMEOUT_MS),
      });

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        log.warn(`refreshCredential: token endpoint returned ${res.status}: ${body.slice(0, 200)}`);
        // 4xx on a refresh grant means the token was rejected (invalid_grant / revoked /
        // past its deadline); 5xx and everything else is the endpoint's problem, not the token's.
        const dead = res.status === 400 || res.status === 401 || body.includes('invalid_grant');
        return { ok: false, dead };
      }

      const data = await res.json() as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        refresh_token_expires_in?: number;
        scope?: string;
      };
      if (!data.access_token) {
        log.warn('refreshCredential: response missing access_token');
        return { ok: false, dead: false };
      }

      const now = Date.now();
      const expiresAt = typeof data.expires_in === 'number' ? now + data.expires_in * 1000 : undefined;
      const refreshTokenExpiresAt = typeof data.refresh_token_expires_in === 'number'
        ? now + data.refresh_token_expires_in * 1000
        : oauth?.refreshTokenExpiresAt;
      const scopes = typeof data.scope === 'string' && data.scope.trim().length > 0
        ? data.scope.trim().split(/\s+/)
        : oauth?.scopes;

      return {
        ok: true,
        credential: {
          claudeAiOauth: {
            ...oauth,
            accessToken: data.access_token,
            refreshToken: data.refresh_token || refreshToken,
            ...(expiresAt !== undefined ? { expiresAt } : {}),
            ...(refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt } : {}),
            ...(scopes !== undefined ? { scopes } : {}),
          },
        },
      };
    } catch (err) {
      log.warn(`refreshCredential: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, dead: false };
    }
  }

  // ── CLI identity cache I/O (`oauthAccount` in `~/.claude.json`) ──

  /**
   * Read the CLI's cached identity block, or null when absent/unreadable. This is the value the
   * CLI reports as the logged-in account (email/organization) on every launch — it is written at
   * login (and on profile re-fetch), NOT derived from the credential file per launch.
   */
  async readCliIdentity(): Promise<Record<string, unknown> | null> {
    try {
      const raw = await fs.readFile(this.getClaudeConfigPath(), 'utf-8');
      const config = JSON.parse(raw) as Record<string, unknown>;
      const identity = config.oauthAccount;
      if (identity && typeof identity === 'object' && !Array.isArray(identity)) {
        return identity as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Patch ONLY the `oauthAccount` field of `~/.claude.json` (set when `identity` is given,
   * delete when null), preserving every other field byte-for-value. Atomic write (temp +
   * rename) so a concurrently launching CLI never reads a partial config. Best-effort:
   * failures are logged and never block the credential switch itself. The config file is
   * never CREATED here — a missing/corrupt file carries per-project state (trust prompts
   * etc.) we must not fabricate, and the CLI regenerates identity on its own anyway.
   *
   * Three guards on the read-modify-replace, each closing a way it lost data:
   * - In-process patches run one at a time, each with its own temp name. Unserialized, a
   *   switch's identity swap and the account-info re-assertion (fire-and-forget, no ledger lock)
   *   shared one `.tmp-<pid>` file: contents mixed, or one rename failed and the CLI kept the
   *   other account's identity.
   * - The CLI rewrites this file too (project trust, MCP settings) and shares no lock with us,
   *   so it is re-read just before the swap; when it moved, the patch is redone on the newer
   *   content (up to {@link CLI_CONFIG_PATCH_ATTEMPTS} times) instead of writing the CLI's
   *   change away.
   * - The temp file takes the original's mode: it may hold secrets (MCP server env), and a
   *   file the user keeps 0600 must not come back 0644.
   */
  async writeCliIdentity(identity: Record<string, unknown> | null): Promise<boolean> {
    const done = await this.patchCliConfig('writeCliIdentity', (config) => {
      if (identity) {
        config.oauthAccount = identity;
      } else {
        delete config.oauthAccount;
      }
      return true;
    });
    if (done) {
      log.info(identity
        ? `CLI identity cache set to ${String(identity.emailAddress ?? '(no email)')}`
        : 'CLI identity cache dropped (CLI will re-derive from the live token)');
    }
    return done !== false;
  }

  /**
   * Mark the CLI's first-run onboarding as done in `~/.claude.json` (`hasCompletedOnboarding:
   * true`) unless it already is (RU-06.1 v2 verify17 new-A). Without the mark the interactive CLI
   * opens on its first-run theme picker instead of the input box, and the in-app login cannot
   * drive that screen. The mark is missing on a PC that never ran the CLI itself (the server's
   * own startup query creates the file without it) and is reset to `false` by the CLI's own
   * logout — so the test is "not `true`", not "absent". This is the same write the CLI makes when
   * its non-interactive `claude auth login` succeeds or its onboarding finishes.
   *
   * Same guarded patch as {@link writeCliIdentity}: one field, never creating a missing file nor
   * overwriting an unreadable one (a home whose CLI still uses the legacy
   * `~/.claude/.config.json` would otherwise get a second config file). Returns true when the
   * mark is in place afterwards.
   */
  async ensureCliOnboardingComplete(): Promise<boolean> {
    const done = await this.patchCliConfig('ensureCliOnboardingComplete', (config) => {
      if (config.hasCompletedOnboarding === true) return false;
      config.hasCompletedOnboarding = true;
      return true;
    });
    if (done) log.info('CLI first-run onboarding marked complete (in-app login)');
    return done !== false;
  }

  /** Tail of the in-process `~/.claude.json` patch queue (see {@link writeCliIdentity}). */
  private cliConfigWrites: Promise<unknown> = Promise.resolve();

  /**
   * Run one guarded read-modify-replace of `~/.claude.json` on the in-process queue (see
   * {@link writeCliIdentity} for the guards). `mutate` edits the parsed config in place and
   * returns whether it changed anything. Resolves to true (written), null (nothing to change)
   * or false (failed — logged, never thrown).
   */
  private patchCliConfig(label: string, mutate: (config: Record<string, unknown>) => boolean): Promise<boolean | null> {
    const run = this.cliConfigWrites.then(() => this.runCliConfigPatch(label, mutate));
    this.cliConfigWrites = run.catch(() => {});
    return run;
  }

  private async runCliConfigPatch(label: string, mutate: (config: Record<string, unknown>) => boolean): Promise<boolean | null> {
    const configPath = this.getClaudeConfigPath();
    try {
      for (let attempt = 1; ; attempt++) {
        const raw = await fs.readFile(configPath, 'utf-8');
        const config = JSON.parse(raw) as Record<string, unknown>;
        if (!mutate(config)) return null;
        const mode = (await fs.stat(configPath)).mode & 0o777;
        const tmp = `${configPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
        try {
          await fs.writeFile(tmp, JSON.stringify(config, null, 2), { encoding: 'utf-8', mode });
          const latest = await fs.readFile(configPath, 'utf-8').catch(() => null);
          if (latest !== raw && attempt < CLI_CONFIG_PATCH_ATTEMPTS) {
            await fs.rm(tmp, { force: true });
            continue;
          }
          await fs.rename(tmp, configPath);
        } catch (err) {
          await fs.rm(tmp, { force: true }).catch(() => {});
          throw err;
        }
        break;
      }
      return true;
    } catch (err) {
      log.warn(`${label} failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** Drop the CLI identity cache (logout: no login should be reported afterwards). */
  async clearCliIdentity(): Promise<void> {
    await this.writeCliIdentity(null);
  }

  /**
   * Re-assert into the CLI cache the identity of the account that OWNS the live credential.
   * Used as self-healing when a stale identity readout is detected (e.g. a CLI child that
   * outlived a switch flushed its in-memory config back over our patch). Falls back to
   * dropping the cache when that account has no captured identity, so the CLI regenerates it
   * from the live token.
   *
   * Keyed on the owner rather than on `activeKey` (BS-18 AC3): the cache answers "who is logged
   * in", and while the ledger is adrift the answer the ledger gives is the wrong account —
   * re-asserting it would keep re-writing the stale identity the caller is trying to repair.
   * When ownership cannot be established the ledger is used as before, which keeps this in step
   * with the display layer (it falls back for the same reason at the same moment).
   */
  async reassertActiveCliIdentity(): Promise<void> {
    const store = await this.readStore();
    const live = await this.readActiveCredential();
    const token = live?.claudeAiOauth?.accessToken;
    const ownerSlot = typeof token === 'string' && token.length > 0
      ? this.resolveOwnerSlot(store, token)
      : null;
    const key = ownerSlot?.key ?? store.activeKey;
    const target = key ? store.accounts[key] : null;
    if (!target) return;
    await this.writeCliIdentity(target.identity ?? null);
  }

  /** Whether an active credential file with a usable token exists on disk. */
  async hasActiveCredential(): Promise<boolean> {
    return (await this.readActiveCredential()) !== null;
  }


  // ── Credential file I/O ──

  /**
   * Read & parse the live credential into a credential block, or null — `~/.claude/.credentials.json`,
   * or the macOS keychain item when there is no file (RU-06.1 v2 #5). Always fresh: every caller
   * here either writes from what it reads or compares it against what it is about to write.
   */
  private async readActiveCredential(): Promise<ClaudeOAuthCredential | null> {
    try {
      const live = readLiveClaudeCredential({ fresh: true });
      if (!live) return null;
      const parsed = JSON.parse(live.text) as ClaudeOAuthCredential;
      const token = parsed?.claudeAiOauth?.accessToken;
      if (typeof token === 'string' && token.length > 0) return parsed;
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Run `fn` while holding both locks the engine takes around an OAuth refresh, so our write can
   * never land in the middle of an engine's read-rotate-write cycle (whose write-back would then
   * clobber ours and silently revert the switch). Acquires them in the engine's order — the
   * current lock inside the config dir, then the legacy sibling — and releases in reverse.
   *
   * A lock we cannot get inside the retry budget makes this THROW rather than write anyway:
   * clobbering a freshly rotated credential costs a full re-login, a refused switch costs a retry.
   */
  private async withOAuthRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
    const dir = path.dirname(this.getCredentialsPath());
    await fs.mkdir(dir, { recursive: true });
    const current = path.join(dir, OAUTH_LOCK_FILE_NAME);
    // The legacy lock is a sibling of the RESOLVED config dir (`~/.claude.lock`), locked as itself.
    const legacy = `${await fs.realpath(dir).catch(() => dir)}.lock`;

    const releases: Array<() => Promise<void>> = [];
    try {
      releases.push(await lock(dir, oauthLockOptions(current)));
      releases.push(await lock(legacy, oauthLockOptions(legacy)));
      return await fn();
    } finally {
      for (const release of releases.reverse()) {
        await release().catch((err: unknown) => {
          log.warn(`oauth refresh lock release failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    }
  }

  /**
   * Atomically write the credential block to `~/.claude/.credentials.json`:
   * write to a temp file in the SAME directory, harden its perms, then `fs.rename`
   * (atomic on the same filesystem). Readers see either the old or the new complete file.
   *
   * Serialized behind the engine's refresh locks (see {@link withOAuthRefreshLock}) — atomicity
   * alone is not enough here, because the hazard is not a torn read but a concurrent
   * read-modify-write by a process that rotates the very token we are replacing.
   *
   * `expectedLiveToken` (null = no live credential) makes the write conditional: checked under
   * the locks, so an engine cannot rotate in between, and when the live file no longer holds
   * that token nothing is written and this returns false. Omitted, the write is unconditional.
   */
  private async writeCredentialFileAtomic(
    credential: ClaudeOAuthCredential,
    expectedLiveToken?: string | null,
  ): Promise<boolean> {
    const target = this.getCredentialsPath();
    const dir = path.dirname(target);
    return this.withOAuthRefreshLock(async () => {
      if (expectedLiveToken !== undefined) {
        const liveToken = (await this.readActiveCredential())?.claudeAiOauth?.accessToken ?? null;
        if (liveToken !== expectedLiveToken) return false;
      }
      // A credential the CLI keeps in the macOS keychain (no file) is replaced THERE: a file
      // written next to it would be what this server reads from then on, while the CLI — whose
      // primary store is the keychain — went on using the old account (RU-06.1 v2 #5). A
      // failed keychain write refuses the switch rather than splitting the two views.
      if (readLiveClaudeCredential({ fresh: true })?.source === 'keychain') {
        if (!writeKeychainCredential(JSON.stringify(credential))) {
          throw new Error('could not write the credential to the macOS keychain');
        }
        return true;
      }
      // Vary the temp name by pid so two concurrent switches can't collide on one temp file.
      // Created owner-only: the tokens never sit in a world-readable file waiting for a chmod.
      const tmp = path.join(dir, `.credentials.json.tmp-${process.pid}`);
      await fs.writeFile(tmp, JSON.stringify(credential, null, 2), { encoding: 'utf-8', mode: 0o600 });
      await this.hardenFilePermissions(tmp);
      try {
        await fs.rename(tmp, target);
      } catch (err) {
        // Clean up the temp file if the rename failed so we don't leak it.
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
      return true;
    });
  }
}

export const accountStorageService = new AccountStorageService();
