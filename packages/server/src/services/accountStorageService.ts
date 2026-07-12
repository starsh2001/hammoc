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
 * Data safety (AC13): the store file is hardened after every write — `chmod 0600` on Unix,
 * `icacls /inheritance:r /grant:r` on Windows. The credentials file is written atomically
 * (temp file in the same dir + rename) so a concurrent CLI read never sees a partial file.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import type {
  AccountsStore,
  StoredAccount,
  AccountSummary,
  ClaudeOAuthCredential,
} from '@hammoc/shared';
import { createLogger } from '../utils/logger.js';

const log = createLogger('accountStorageService');

// Claude Code OAuth constants (extracted from the bundled SDK binary).
const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const OAUTH_REFRESH_TIMEOUT_MS = 10_000;

/** Metadata supplied alongside a credential on upsert. */
export interface UpsertAccountMeta {
  /** Account email, or null when unavailable (AC1a → fallback key). */
  email: string | null;
  /** Subscription tier (from `credential.claudeAiOauth.subscriptionType`). */
  tier: string | null;
}

const EMPTY_STORE: AccountsStore = { activeKey: null, accounts: {} };

class AccountStorageService {
  private getDataDir(): string {
    return path.join(os.homedir(), '.hammoc');
  }

  private getStorePath(): string {
    return path.join(this.getDataDir(), 'accounts.json');
  }

  private getCredentialsPath(): string {
    return path.join(os.homedir(), '.claude', '.credentials.json');
  }

  private getClaudeConfigPath(): string {
    return path.join(os.homedir(), '.claude.json');
  }

  /** Read the store, returning an empty store when the file is absent/unreadable. */
  private async readStore(): Promise<AccountsStore> {
    try {
      const content = await fs.readFile(this.getStorePath(), 'utf-8');
      const parsed = JSON.parse(content) as AccountsStore;
      // Defensive normalization: guarantee the shape downstream code relies on.
      return {
        activeKey: typeof parsed.activeKey === 'string' ? parsed.activeKey : null,
        accounts: parsed.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : {},
      };
    } catch {
      return { ...EMPTY_STORE, accounts: {} };
    }
  }

  /** Write the store as pretty JSON, then harden file permissions (AC13). */
  private async writeStore(store: AccountsStore): Promise<void> {
    const dataDir = this.getDataDir();
    await fs.mkdir(dataDir, { recursive: true });
    const storePath = this.getStorePath();
    await fs.writeFile(storePath, JSON.stringify(store, null, 2), 'utf-8');
    await this.hardenFilePermissions(storePath);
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
      tier: account.tier,
      active: key === activeKey,
      lastUsedAt: account.lastUsedAt,
      ...(account.needsEmailBackfill ? { needsEmailBackfill: true } : {}),
    };
  }

  // ── Public API ──

  /** All stored accounts as token-free summaries (active account marked). */
  async listAccounts(): Promise<AccountSummary[]> {
    const store = await this.readStore();
    return Object.entries(store.accounts).map(([key, account]) =>
      this.toSummary(key, account, store.activeKey),
    );
  }

  /** The active store key (mirrors which credential is in `~/.claude/.credentials.json`). */
  async getActiveKey(): Promise<string | null> {
    return (await this.readStore()).activeKey;
  }

  /** Set the active store key (no credential file write — see {@link switchAccount}). */
  async setActiveKey(key: string | null): Promise<void> {
    const store = await this.readStore();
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
    const store = await this.readStore();
    const key = meta.email ?? this.fallbackKey(credential);
    const existing = store.accounts[key];

    const account: StoredAccount = {
      email: meta.email,
      tier: meta.tier,
      credential,
      lastUsedAt: Date.now(),
      ...(meta.email ? {} : { needsEmailBackfill: true }),
    };
    // Preserve nothing token-wise from the old entry — the fresh credential supersedes it.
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
    const store = await this.readStore();
    if (!store.accounts[key]) return { removed: false, reason: 'not-found' };
    if (store.activeKey === key) return { removed: false, reason: 'active' };
    delete store.accounts[key];
    await this.writeStore(store);
    return { removed: true };
  }

  /**
   * Capture the CURRENTLY ACTIVE credential file into the store (Task 3 / AC1, AC1a, AC2, AC3).
   * Called right after a BS-7 login completes, when `~/.claude/.credentials.json` already holds
   * the new account's credential. Reads the full `claudeAiOauth` block verbatim, takes the tier
   * directly from it, and uses the email resolved by accountInfoService (or the fallback key).
   * Marks the captured account active. Returns null when no credential file is present.
   */
  async captureActiveCredential(email: string | null): Promise<{ key: string; account: StoredAccount } | null> {
    const credential = await this.readActiveCredential();
    if (!credential) {
      log.warn('captureActiveCredential: no active credential file to capture');
      return null;
    }
    const tier = credential.claudeAiOauth?.subscriptionType ?? null;
    const result = await this.upsertAccount(credential, { email, tier });
    await this.setActiveKey(result.key);
    // The login PTY also rewrote the CLI's identity cache (`oauthAccount` in `~/.claude.json`).
    // Capture it alongside the credential — a later switch back to this account must restore it,
    // or the CLI keeps reporting the identity of whoever logged in last. Only attach when the
    // cached identity provably belongs to this login (emailAddress match): the config write and
    // the credential write are separate steps in the CLI, so an unmatched value could still be
    // the previous account's.
    if (email) {
      const identity = await this.readCliIdentity();
      if (identity && identity.emailAddress === email) {
        const store = await this.readStore();
        const entry = store.accounts[result.key];
        if (entry) {
          entry.identity = identity;
          await this.writeStore(store);
          result.account.identity = identity;
        }
      }
    }
    log.info(`captured credential for account key=${result.key} (tier=${tier ?? 'unknown'})`);
    return result;
  }

  /**
   * Switch the active account (AC9, AC10, AC11, AC12). If the stored access token is expired
   * but a refresh token is available, automatically obtains a fresh access token via the OAuth
   * token endpoint before writing the credential file. Falls back to reauthRequired when the
   * refresh itself fails (e.g., refresh token revoked).
   */
  async switchAccount(key: string): Promise<
    | { switched: true; reauthRequired: boolean; account: StoredAccount }
    | { switched: false; reason: 'not-found' }
  > {
    const store = await this.readStore();
    const account = store.accounts[key];
    if (!account) return { switched: false, reason: 'not-found' };

    // Before overwriting the credential file, snapshot the CURRENT active credential back into
    // the store. The CLI binary continuously refreshes the active token (new accessToken +
    // potentially rotated refreshToken), but accounts.json still holds the copy from the
    // original login. Without this, switching away from A and then back writes the stale original
    // token — whose refreshToken may have been rotated and revoked.
    await this.resnapshotActiveCredentialInStore(store);

    const expiresAt = account.credential.claudeAiOauth?.expiresAt;
    const expired = typeof expiresAt === 'number' && expiresAt < Date.now();
    let reauthRequired = false;

    if (expired) {
      const refreshed = await this.refreshCredential(account.credential);
      if (refreshed) {
        account.credential = refreshed;
        account.tier = refreshed.claudeAiOauth?.subscriptionType ?? account.tier;
        log.info(`refreshed expired token for account key=${key}`);
      } else {
        reauthRequired = true;
      }
    }

    await this.writeCredentialFileAtomic(account.credential);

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
   */
  async backfillActiveEmail(email: string): Promise<string | null> {
    if (!email) return (await this.readStore()).activeKey;
    const store = await this.readStore();
    const oldKey = store.activeKey;
    if (!oldKey) return null;
    const account = store.accounts[oldKey];
    if (!account || account.email) return oldKey; // already has an email — nothing to back-fill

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
  }

  /**
   * Re-read the credential file and update the CURRENT active account's stored entry.
   * The CLI binary refreshes the active token continuously (accessToken + possibly rotated
   * refreshToken), but accounts.json still holds the snapshot from original login. This
   * method syncs the store with the live file so the stored copy is always up-to-date
   * before the credential file is overwritten by a switch or a new login.
   */
  private async resnapshotActiveCredentialInStore(store: AccountsStore): Promise<void> {
    const currentKey = store.activeKey;
    if (!currentKey) return;
    const currentAccount = store.accounts[currentKey];
    if (!currentAccount) return;

    const live = await this.readActiveCredential();
    if (!live) return;

    currentAccount.credential = live;
    const tier = live.claudeAiOauth?.subscriptionType;
    if (tier) currentAccount.tier = tier;

    // Also re-snapshot the CLI identity cache when it belongs to this account. This is how
    // legacy entries (captured before the identity field existed) converge: once the CLI has
    // regenerated `oauthAccount` for this account, switching away stores it, and every later
    // switch back can restore it directly instead of relying on regeneration.
    const identity = await this.readCliIdentity();
    if (identity && currentAccount.email && identity.emailAddress === currentAccount.email) {
      currentAccount.identity = identity;
    }
    // No writeStore here — the caller (switchAccount) writes after updating the target too.
  }

  /**
   * Public convenience: re-snapshot the active credential AND persist immediately.
   * Called before a login PTY overwrites the credential file with a new account.
   */
  async resnapshotAndSave(): Promise<void> {
    const store = await this.readStore();
    await this.resnapshotActiveCredentialInStore(store);
    await this.writeStore(store);
  }

  // ── OAuth token refresh ──

  /**
   * Exchange a refresh token for a fresh access token via the Claude OAuth endpoint.
   * Returns the updated credential on success, or null on failure (caller falls back to
   * reauthRequired). The returned credential preserves all original fields and only updates
   * accessToken, expiresAt, and (if rotated) refreshToken — matching the CLI's own refresh logic.
   */
  private async refreshCredential(credential: ClaudeOAuthCredential): Promise<ClaudeOAuthCredential | null> {
    const oauth = credential.claudeAiOauth;
    const refreshToken = oauth?.refreshToken;
    if (!refreshToken) {
      log.warn('refreshCredential: no refresh_token available');
      return null;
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
          client_id: OAUTH_CLIENT_ID,
        }),
        signal: AbortSignal.timeout(OAUTH_REFRESH_TIMEOUT_MS),
      });

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        log.warn(`refreshCredential: token endpoint returned ${res.status}: ${body.slice(0, 200)}`);
        return null;
      }

      const data = await res.json() as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      };
      if (!data.access_token) {
        log.warn('refreshCredential: response missing access_token');
        return null;
      }

      const expiresAt = typeof data.expires_in === 'number'
        ? Date.now() + data.expires_in * 1000
        : undefined;

      return {
        claudeAiOauth: {
          ...oauth,
          accessToken: data.access_token,
          refreshToken: data.refresh_token || refreshToken,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        },
      };
    } catch (err) {
      log.warn(`refreshCredential: ${err instanceof Error ? err.message : String(err)}`);
      return null;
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
   */
  async writeCliIdentity(identity: Record<string, unknown> | null): Promise<boolean> {
    const configPath = this.getClaudeConfigPath();
    try {
      const raw = await fs.readFile(configPath, 'utf-8');
      const config = JSON.parse(raw) as Record<string, unknown>;
      if (identity) {
        config.oauthAccount = identity;
      } else {
        delete config.oauthAccount;
      }
      const tmp = `${configPath}.tmp-${process.pid}`;
      await fs.writeFile(tmp, JSON.stringify(config, null, 2), 'utf-8');
      try {
        await fs.rename(tmp, configPath);
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
      log.info(identity
        ? `CLI identity cache set to ${String(identity.emailAddress ?? '(no email)')}`
        : 'CLI identity cache dropped (CLI will re-derive from the live token)');
      return true;
    } catch (err) {
      log.warn(`writeCliIdentity failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** Drop the CLI identity cache (logout: no login should be reported afterwards). */
  async clearCliIdentity(): Promise<void> {
    await this.writeCliIdentity(null);
  }

  /**
   * Re-assert the ACTIVE account's identity into the CLI cache. Used as self-healing when a
   * stale identity readout is detected (e.g. a CLI child that outlived a switch flushed its
   * in-memory config back over our patch). Falls back to dropping the cache when the active
   * account has no captured identity, so the CLI regenerates it from the live token.
   */
  async reassertActiveCliIdentity(): Promise<void> {
    const store = await this.readStore();
    const active = store.activeKey ? store.accounts[store.activeKey] : null;
    if (!active) return;
    await this.writeCliIdentity(active.identity ?? null);
  }

  /** Whether an active credential file with a usable token exists on disk. */
  async hasActiveCredential(): Promise<boolean> {
    return (await this.readActiveCredential()) !== null;
  }

  // ── Credential file I/O ──

  /** Read & parse `~/.claude/.credentials.json` into a credential block, or null. */
  private async readActiveCredential(): Promise<ClaudeOAuthCredential | null> {
    try {
      const raw = await fs.readFile(this.getCredentialsPath(), 'utf-8');
      const parsed = JSON.parse(raw) as ClaudeOAuthCredential;
      const token = parsed?.claudeAiOauth?.accessToken;
      if (typeof token === 'string' && token.length > 0) return parsed;
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Atomically write the credential block to `~/.claude/.credentials.json`:
   * write to a temp file in the SAME directory, harden its perms, then `fs.rename`
   * (atomic on the same filesystem). Readers see either the old or the new complete file.
   */
  private async writeCredentialFileAtomic(credential: ClaudeOAuthCredential): Promise<void> {
    const target = this.getCredentialsPath();
    const dir = path.dirname(target);
    await fs.mkdir(dir, { recursive: true });
    // Vary the temp name by pid so two concurrent switches can't collide on one temp file.
    const tmp = path.join(dir, `.credentials.json.tmp-${process.pid}`);
    await fs.writeFile(tmp, JSON.stringify(credential, null, 2), 'utf-8');
    await this.hardenFilePermissions(tmp);
    try {
      await fs.rename(tmp, target);
    } catch (err) {
      // Clean up the temp file if the rename failed so we don't leak it.
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }
}

export const accountStorageService = new AccountStorageService();
