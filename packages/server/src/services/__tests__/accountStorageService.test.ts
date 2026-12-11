/**
 * Story BS-8: accountStorageService unit tests.
 *
 * Runs against a real temp `~/.hammoc` + `~/.claude` by spying os.homedir() to a tmp dir
 * (the precedent used by other service tests). Covers: email-keyed upsert; missing-email
 * fallback key (AC1a); idempotent update (AC2); removeAccount refusing the active account;
 * atomic credential write (temp + rename) leaving no partial file; expiry detection without
 * any network call (AC12); token-free listing (AC14); and the Windows icacls non-fatal path.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import type { AccountsStore, ClaudeOAuthCredential, StoredAccount } from '@hammoc/shared';
import { accountStorageService } from '../accountStorageService.js';
import { fingerprint, resetOwnerCache } from '../credentialOwnerService.js';

// Mock child_process so the Windows icacls hardening path is deterministic across platforms
// (ESM named exports can't be spied in place). Default: a fake process that exits 0 (success).
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => makeFakeChild('exit', 0)),
}));

// The logger captures `console.warn` by reference at module load, so spying on the console
// afterwards would never intercept it. Swap the warn channel itself instead — self-repair that
// leaves no trace is indistinguishable from self-repair that never ran (AC15).
const { warnSpy } = vi.hoisted(() => ({ warnSpy: vi.fn() }));
vi.mock('../../utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) => ({ ...actual.createLogger(module), warn: warnSpy }),
  };
});

/** Every warn message emitted so far, joined — for "was it logged / is the token in it" checks. */
const warnLog = (): string => warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');

/** A minimal child-process stand-in that emits one lifecycle event on registration. */
function makeFakeChild(event: 'exit' | 'error', arg: unknown) {
  const fake = {
    on(ev: string, cb: (a: unknown) => void) {
      if (ev === event) queueMicrotask(() => cb(arg));
      return fake;
    },
  };
  return fake as unknown as ReturnType<typeof spawn>;
}

function makeCredential(overrides: Partial<ClaudeOAuthCredential['claudeAiOauth']> = {}): ClaudeOAuthCredential {
  return {
    claudeAiOauth: {
      accessToken: 'sk-ant-oat01-test-token',
      refreshToken: 'sk-ant-ort01-test-refresh',
      expiresAt: Date.now() + 60 * 60 * 1000, // 1h ahead
      scopes: ['user:inference'],
      subscriptionType: 'max',
      rateLimitTier: 'default_test',
      ...overrides,
    },
  };
}

describe('accountStorageService', () => {
  let tmpHome: string;

  const storePath = () => path.join(tmpHome, '.hammoc', 'accounts.json');
  const credentialsPath = () => path.join(tmpHome, '.claude', '.credentials.json');
  // Hoisted out of the identity-cache describe below so the switch-refusal cases can assert
  // the cache is untouched — the same helper, just visible to both.
  const claudeConfigPath = () => path.join(tmpHome, '.claude.json');

  const writeActiveCredential = async (cred: ClaudeOAuthCredential) => {
    await fs.mkdir(path.join(tmpHome, '.claude'), { recursive: true });
    await fs.writeFile(credentialsPath(), JSON.stringify(cred, null, 2), 'utf-8');
  };

  const writeClaudeConfigFile = async (config: Record<string, unknown>) => {
    await fs.writeFile(claudeConfigPath(), JSON.stringify(config, null, 2), 'utf-8');
  };

  const writeStoreFile = async (store: AccountsStore) => {
    await fs.mkdir(path.join(tmpHome, '.hammoc'), { recursive: true });
    await fs.writeFile(storePath(), JSON.stringify(store, null, 2), 'utf-8');
  };
  const readStoreFile = async (): Promise<AccountsStore> =>
    JSON.parse(await fs.readFile(storePath(), 'utf-8'));

  /** A store slot built directly, so contaminated states can be expressed as fixtures. */
  const slotFor = (token: string, overrides: Partial<StoredAccount> = {}): StoredAccount => ({
    email: null,
    tier: 'max',
    credential: makeCredential({ accessToken: token }),
    lastUsedAt: 1,
    ...overrides,
  });

  /** The profile endpoint's real response shape (measured 2026-08-06). */
  const profileBody = (uuid: string, email: string) => JSON.stringify({
    account: { uuid, email, full_name: 'Test User', has_claude_max: true },
    organization: { uuid: `org-${uuid}`, name: `${email}'s Organization` },
    application: { uuid: 'app', name: 'Claude Code', slug: 'claude-code' },
  });

  /**
   * Answer the ownership lookup with `email` as the owner. Unit tests must never reach the real
   * endpoint — and a missing stub would NOT show up as a failure: the lookup fails, the code
   * falls back to its previous behaviour, and every assertion still passes while each run
   * quietly spends a 5s timeout on the live API.
   */
  const stubProfile = (uuid: string, email: string) =>
    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/oauth/profile')) {
        return Promise.resolve(new Response(profileBody(uuid, email), { status: 200 }));
      }
      return Promise.reject(new Error(`unexpected fetch in a unit test: ${url}`));
    });

  /** Answer the ownership lookup with a refusal (the "verdict unavailable" path). */
  const stubProfileRefused = () =>
    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/oauth/profile')) {
        return Promise.resolve(new Response('rate limited', { status: 429 }));
      }
      return Promise.reject(new Error(`unexpected fetch in a unit test: ${url}`));
    });

  /**
   * Un-park hooks for every {@link stubProfileHeld}, drained in `afterEach`. The service is a
   * module singleton, so a case that bails out before its own release (a timeout, a failed
   * assertion) would leave the ledger held for every case after it — one clear failure becomes a
   * cascade of confusing ones. Worse, a straggler that resumes AFTER `os.homedir` is restored
   * would write to the developer's real `~/.hammoc/accounts.json`.
   */
  const parkedReleases: Array<() => void> = [];

  /**
   * Like {@link stubProfile}, but the request is PARKED until `release()` is called, so a check
   * that opens it sits inside its critical section with the ledger held for as long as the case
   * wants. `entered` resolves once the request is actually in flight — awaiting that is what
   * turns "the ledger is busy right now" from a race into a fact, with no timer involved.
   */
  const stubProfileHeld = (uuid: string, email: string) => {
    let release!: () => void;
    let markEntered!: () => void;
    const parked = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    parkedReleases.push(() => release());
    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/oauth/profile')) {
        markEntered();
        return parked.then(() => new Response(profileBody(uuid, email), { status: 200 }));
      }
      return Promise.reject(new Error(`unexpected fetch in a unit test: ${url}`));
    });
    return { entered, release };
  };

  const profileCallCount = (spy: ReturnType<typeof vi.spyOn>): number =>
    spy.mock.calls.filter((c) => String(c[0]).includes('/api/oauth/profile')).length;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'acct-svc-home-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    warnSpy.mockClear();
    // The ownership verdict cache is module-global and successes never expire, so a verdict
    // warmed by an earlier case would answer the next one from the first link of the chain.
    resetOwnerCache();
  });

  afterEach(async () => {
    // Order matters: un-park and let the critical section END while the temp home is still
    // mocked in. Restoring `os.homedir` first would point a straggler's write at the real
    // ledger. Taking the lock is the drain — `setActiveKey` queues behind any holder, so
    // awaiting it proves the holder is done rather than hoping a tick was enough.
    const parked = parkedReleases.splice(0);
    if (parked.length > 0) {
      parked.forEach((release) => release());
      await accountStorageService.setActiveKey(await accountStorageService.getActiveKey());
    }
    vi.restoreAllMocks();
    resetOwnerCache();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('upserts an account keyed by email', async () => {
    const cred = makeCredential();
    const { key } = await accountStorageService.upsertAccount(cred, { email: 'a@example.com', tier: 'max' });
    expect(key).toBe('a@example.com');

    const store = JSON.parse(await fs.readFile(storePath(), 'utf-8'));
    expect(store.accounts['a@example.com'].email).toBe('a@example.com');
    expect(store.accounts['a@example.com'].tier).toBe('max');
    expect(store.accounts['a@example.com'].credential.claudeAiOauth.accessToken).toBe(cred.claudeAiOauth.accessToken);
  });

  it('falls back to account:<hash> key when email is missing (AC1a)', async () => {
    const cred = makeCredential();
    const { key, account } = await accountStorageService.upsertAccount(cred, { email: null, tier: 'team' });
    expect(key).toMatch(/^account:[0-9a-f]{8}$/);
    expect(account.email).toBeNull();
    expect(account.needsEmailBackfill).toBe(true);
  });

  it('updates in place without duplicating on repeated upsert of the same key (AC2)', async () => {
    await accountStorageService.upsertAccount(makeCredential({ accessToken: 'old' }), { email: 'a@example.com', tier: 'pro' });
    await accountStorageService.upsertAccount(makeCredential({ accessToken: 'new' }), { email: 'a@example.com', tier: 'max' });

    const accounts = await accountStorageService.listAccounts();
    expect(accounts.filter((a) => a.key === 'a@example.com')).toHaveLength(1);
    expect(accounts[0].tier).toBe('max');
  });

  it('listAccounts returns only token-free summaries (AC14)', async () => {
    await accountStorageService.upsertAccount(makeCredential(), { email: 'a@example.com', tier: 'max' });
    const accounts = await accountStorageService.listAccounts();
    const serialized = JSON.stringify(accounts);
    expect(serialized).not.toContain('sk-ant-oat01');
    expect(serialized).not.toContain('sk-ant-ort01');
    expect(accounts[0]).not.toHaveProperty('credential');
  });

  // RU-06.1 v2 verify11 new-1: the credential's code is only pro / max / team / enterprise, so a
  // Premium team seat listed as `team` lost Fable (and the switch set the same `team`).
  it('lists a team / enterprise account with the seat type its captured identity records', async () => {
    await writeStoreFile({
      activeKey: 'premium@example.com',
      accounts: {
        'premium@example.com': slotFor('tok-premium', {
          email: 'premium@example.com', tier: 'team',
          identity: { emailAddress: 'premium@example.com', seatTier: 'team_tier_1' },
        }),
        'standard@example.com': slotFor('tok-standard', {
          email: 'standard@example.com', tier: 'team',
          identity: { emailAddress: 'standard@example.com', seatTier: 'team_standard' },
        }),
        'legacy@example.com': slotFor('tok-legacy', { email: 'legacy@example.com', tier: 'enterprise' }),
      },
    });
    await writeActiveCredential(makeCredential({ accessToken: 'tok-premium', subscriptionType: 'team' }));

    const tiers = Object.fromEntries((await accountStorageService.listAccounts()).map((a) => [a.key, a.tier]));
    expect(tiers).toEqual({
      'premium@example.com': 'team premium',
      'standard@example.com': 'team standard',
      'legacy@example.com': 'enterprise',
    });
    const { subscriptionIncludesPlanGatedModels } = await import('@hammoc/shared');
    expect(subscriptionIncludesPlanGatedModels(tiers['premium@example.com'])).toBe(true);
    expect(subscriptionIncludesPlanGatedModels(tiers['standard@example.com'])).toBe(false);
    // The stored code itself is unchanged — the seat is read, not written.
    expect((await readStoreFile()).accounts['premium@example.com'].tier).toBe('team');
  });

  it('planWithSeat appends only the seat types the engine names, never the raw seat tier', async () => {
    const { planWithSeat, storedAccountPlan } = await import('../accountPlan.js');
    expect(planWithSeat('enterprise', 'enterprise_tier_1')).toBe('enterprise premium');
    expect(planWithSeat('team', 'team_labs_standard')).toBe('team standard');
    expect(planWithSeat('enterprise', 'enterprise_usage_based')).toBe('enterprise');
    expect(planWithSeat('team', 'team_tier_9_future')).toBe('team');
    expect(planWithSeat('max', null)).toBe('max');
    expect(planWithSeat(null, 'team_tier_1')).toBeNull();
    expect(storedAccountPlan({ tier: 'team', identity: { seatTier: 'team_tier_1' } })).toBe('team premium');
    expect(storedAccountPlan({ tier: 'team' })).toBe('team');
  });

  it('refuses to remove the active account (AC8) and removes an inactive one', async () => {
    await accountStorageService.upsertAccount(makeCredential(), { email: 'active@example.com', tier: 'max' });
    await accountStorageService.upsertAccount(makeCredential({ accessToken: 'other' }), { email: 'other@example.com', tier: 'pro' });
    await accountStorageService.setActiveKey('active@example.com');

    const refused = await accountStorageService.removeAccount('active@example.com');
    expect(refused).toEqual({ removed: false, reason: 'active' });

    const removed = await accountStorageService.removeAccount('other@example.com');
    expect(removed).toEqual({ removed: true });

    const missing = await accountStorageService.removeAccount('nope@example.com');
    expect(missing).toEqual({ removed: false, reason: 'not-found' });
  });

  it('captureActiveCredential reads the active file, sets active, and takes tier from the credential (AC3)', async () => {
    // The capture asks who owns the freshly logged-in token before planting it, and a brand-new
    // token is in no slot yet, so that lookup necessarily goes to the profile endpoint. The stub
    // answers with the SAME owner the case hands in — any other identity would legitimately move
    // the store key and break this case's existing expectation.
    stubProfile('uuid-cap', 'cap@example.com');
    await writeActiveCredential(makeCredential({ subscriptionType: 'team' }));
    const result = await accountStorageService.captureActiveCredential('cap@example.com');
    expect(result?.key).toBe('cap@example.com');
    expect(result?.account.tier).toBe('team');
    expect(await accountStorageService.getActiveKey()).toBe('cap@example.com');
  });

  it('captureActiveCredential returns null when no credential file exists', async () => {
    const result = await accountStorageService.captureActiveCredential('x@example.com');
    expect(result).toBeNull();
  });

  it('switchAccount writes the credential file atomically with no leftover temp file', async () => {
    const cred = makeCredential({ accessToken: 'sk-ant-oat01-switched' });
    await accountStorageService.upsertAccount(cred, { email: 'a@example.com', tier: 'max' });
    await accountStorageService.upsertAccount(makeCredential({ accessToken: 'b' }), { email: 'b@example.com', tier: 'pro' });

    const res = await accountStorageService.switchAccount('a@example.com');
    expect(res.switched).toBe(true);

    const written = JSON.parse(await fs.readFile(credentialsPath(), 'utf-8'));
    expect(written.claudeAiOauth.accessToken).toBe('sk-ant-oat01-switched');
    expect(await accountStorageService.getActiveKey()).toBe('a@example.com');

    // No partial/temp artifact left behind in the credentials dir.
    const dirEntries = await fs.readdir(path.join(tmpHome, '.claude'));
    expect(dirEntries.some((e) => e.includes('.tmp'))).toBe(false);
  });

  it('refuses the switch when the refresh token is rejected, leaving the live credential in place (AC12)', async () => {
    // A rejected refresh token means that chain is gone. Activating it anyway would put a
    // credential on disk that no engine can renew, so every live turn would end with
    // "OAuth session expired and could not be refreshed" at its next renewal.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
    );
    await writeClaudeConfigFile({ numStartups: 5, oauthAccount: { accountUuid: 'uuid-live', emailAddress: 'live@example.com' } });
    await writeActiveCredential(makeCredential({ accessToken: 'sk-ant-oat01-live' }));
    await accountStorageService.upsertAccount(makeCredential({ accessToken: 'sk-ant-oat01-live' }), { email: 'live@example.com', tier: 'max' });
    const expired = makeCredential({ expiresAt: Date.now() - 1000 });
    await accountStorageService.upsertAccount(expired, { email: 'old@example.com', tier: 'max' });
    const configBefore = await fs.readFile(claudeConfigPath(), 'utf-8');

    const res = await accountStorageService.switchAccount('old@example.com');
    expect(res).toEqual({ switched: false, reason: 'reauth-required' });
    // The service attempted a refresh before refusing.
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0][0]).toBe('https://platform.claude.com/v1/oauth/token');
    // The credential file still holds the working account — the dead token was never planted.
    const onDisk = JSON.parse(await fs.readFile(credentialsPath(), 'utf-8'));
    expect(onDisk.claudeAiOauth.accessToken).toBe('sk-ant-oat01-live');
    // The CLI identity cache was not swapped either — the sixth side effect a refused switch
    // must not produce (and the one the controller-level suite cannot see, since it mocks this
    // service away entirely).
    expect(await fs.readFile(claudeConfigPath(), 'utf-8')).toBe(configBefore);
    // The refused target did not take the active slot. Deliberately NOT an equality check
    // against the previous value: the re-snapshot legitimately re-points `activeKey` at the
    // credential's real owner on a drifted store, and the refusal branch persists that. What must
    // hold is that the REFUSED account is not the one now marked active.
    expect(await accountStorageService.getActiveKey()).not.toBe('old@example.com');
  });

  it('switches with the stored credential when the refresh fails transiently (endpoint unreachable)', async () => {
    // A network failure says nothing about the token — refusing here would block the user for
    // nothing, so proceed and let the engine renew it under its own lock.
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('ECONNRESET'));
    const expired = makeCredential({ accessToken: 'sk-ant-oat01-stored', expiresAt: Date.now() - 1000 });
    await accountStorageService.upsertAccount(expired, { email: 'flaky@example.com', tier: 'max' });

    const res = await accountStorageService.switchAccount('flaky@example.com');
    expect(res.switched).toBe(true);
    if (res.switched) expect(res.reauthRequired).toBe(true);
    const onDisk = JSON.parse(await fs.readFile(credentialsPath(), 'utf-8'));
    expect(onDisk.claudeAiOauth.accessToken).toBe('sk-ant-oat01-stored');
  });

  it('leaves a healthy token alone instead of rotating it on every switch', async () => {
    // Rotation invalidates every other copy of the chain (another machine signed into the same
    // account included), so a token nowhere near expiry must not be renewed just to switch.
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await accountStorageService.upsertAccount(makeCredential({ expiresAt: Date.now() + 60 * 60 * 1000 }), { email: 'healthy@example.com', tier: 'max' });

    const res = await accountStorageService.switchAccount('healthy@example.com');
    expect(res.switched).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('persists the refresh-token deadline the endpoint reports, not an older grant\'s copy', async () => {
    // This deadline is the hard wall behind the mid-conversation auth failure; keeping a stale
    // copy is what makes an advance re-login prompt fire against the wrong date (or never).
    const staleDeadline = Date.now() + 60 * 60 * 1000;
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({
        access_token: 'sk-ant-oat01-renewed',
        refresh_token: 'sk-ant-ort01-rotated',
        expires_in: 28_800,
        refresh_token_expires_in: 2_592_000,
        scope: 'user:inference user:profile',
      }), { status: 200 }),
    );
    await accountStorageService.upsertAccount(
      makeCredential({ expiresAt: Date.now() - 1000, refreshTokenExpiresAt: staleDeadline }),
      { email: 'deadline@example.com', tier: 'max' },
    );

    const res = await accountStorageService.switchAccount('deadline@example.com');
    expect(res.switched).toBe(true);
    const oauth = JSON.parse(await fs.readFile(credentialsPath(), 'utf-8')).claudeAiOauth;
    expect(oauth.refreshToken).toBe('sk-ant-ort01-rotated');
    expect(oauth.refreshTokenExpiresAt).toBeGreaterThan(staleDeadline);
    expect(oauth.scopes).toEqual(['user:inference', 'user:profile']);
    // The stored copy has to agree — the re-login prompt is driven off this field, and a store
    // that keeps the old deadline would warn against the wrong date.
    const stored = JSON.parse(await fs.readFile(storePath(), 'utf-8'));
    expect(stored.accounts['deadline@example.com'].credential.claudeAiOauth.refreshTokenExpiresAt)
      .toBe(oauth.refreshTokenExpiresAt);
  });

  it('releases the engine refresh locks after writing the credential', async () => {
    // The write is serialized behind the same locks the engine takes around its own refresh; a
    // leaked lock would stall every later engine renewal for its full stale window.
    await accountStorageService.upsertAccount(makeCredential(), { email: 'lock@example.com', tier: 'max' });
    const res = await accountStorageService.switchAccount('lock@example.com');
    expect(res.switched).toBe(true);

    await expect(fs.access(path.join(tmpHome, '.claude', '.oauth_refresh.lock'))).rejects.toThrow();
    await expect(fs.access(path.join(tmpHome, '.claude.lock'))).rejects.toThrow();
  });

  it('auto-refreshes an expired token and updates stored credential on success', async () => {
    const newToken = 'sk-ant-oat01-fresh-' + 'f'.repeat(80);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: newToken, expires_in: 86400 }), { status: 200 }),
    );
    const expired = makeCredential({ expiresAt: Date.now() - 1000 });
    await accountStorageService.upsertAccount(expired, { email: 'refresh@example.com', tier: 'max' });

    const res = await accountStorageService.switchAccount('refresh@example.com');
    expect(res.switched).toBe(true);
    if (res.switched) {
      expect(res.reauthRequired).toBe(false);
      expect(res.account.credential.claudeAiOauth.accessToken).toBe(newToken);
      expect(res.account.credential.claudeAiOauth.expiresAt).toBeGreaterThan(Date.now());
    }
  });

  it('switchAccount returns not-found for an unknown key', async () => {
    const res = await accountStorageService.switchAccount('ghost@example.com');
    expect(res).toEqual({ switched: false, reason: 'not-found' });
  });

  it('backfillActiveEmail re-keys a fallback entry to the resolved email (AC1a/AC3)', async () => {
    const { key } = await accountStorageService.upsertAccount(makeCredential(), { email: null, tier: 'max' });
    await accountStorageService.setActiveKey(key);

    const newKey = await accountStorageService.backfillActiveEmail('resolved@example.com');
    expect(newKey).toBe('resolved@example.com');

    const accounts = await accountStorageService.listAccounts();
    expect(accounts.map((a) => a.key)).toEqual(['resolved@example.com']);
    expect(accounts[0].email).toBe('resolved@example.com');
    expect(accounts[0].needsEmailBackfill).toBeUndefined();
  });

  it('Windows icacls failure is non-fatal — the write still succeeds', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    // Force the spawned icacls to emit an error so the harden path takes its catch branch.
    vi.mocked(spawn).mockImplementationOnce(() => makeFakeChild('error', new Error('icacls not found')));

    const { key } = await accountStorageService.upsertAccount(makeCredential(), { email: 'win@example.com', tier: 'max' });
    expect(key).toBe('win@example.com');
    // The store file was still written despite the icacls failure.
    const store = JSON.parse(await fs.readFile(storePath(), 'utf-8'));
    expect(store.accounts['win@example.com']).toBeDefined();
    expect(spawn).toHaveBeenCalled();

    platformSpy.mockRestore();
  });

  // ── CLI identity cache (`oauthAccount` in `~/.claude.json`) ──
  // The CLI reports "who is logged in" from this on-disk cache, not from the credential file,
  // so switching must swap it together with the credential (verified via SDK probe 2026-07-02).

  describe('CLI identity cache lifecycle', () => {
    const identityFor = (email: string): Record<string, unknown> => ({
      accountUuid: `uuid-${email}`,
      emailAddress: email,
      organizationName: `${email}'s Organization`,
    });

    const writeClaudeConfig = async (config: Record<string, unknown>) => {
      await fs.writeFile(claudeConfigPath(), JSON.stringify(config, null, 2), 'utf-8');
    };

    it('captureActiveCredential attaches the CLI identity when its email matches the login', async () => {
      stubProfile('uuid-cap', 'cap@example.com'); // same owner as the handed-in email
      await writeActiveCredential(makeCredential());
      await writeClaudeConfig({ numStartups: 3, oauthAccount: identityFor('cap@example.com') });

      const result = await accountStorageService.captureActiveCredential('cap@example.com');
      expect(result?.account.identity).toEqual(identityFor('cap@example.com'));

      const store = JSON.parse(await fs.readFile(storePath(), 'utf-8'));
      expect(store.accounts['cap@example.com'].identity.emailAddress).toBe('cap@example.com');
    });

    it('captureActiveCredential does NOT attach a mismatching identity (config write may lag)', async () => {
      stubProfile('uuid-cap', 'cap@example.com'); // same owner as the handed-in email
      await writeActiveCredential(makeCredential());
      await writeClaudeConfig({ oauthAccount: identityFor('previous@example.com') });

      const result = await accountStorageService.captureActiveCredential('cap@example.com');
      expect(result?.account.identity).toBeUndefined();
    });

    it('switchAccount writes the captured identity into ~/.claude.json, preserving other fields', async () => {
      await writeClaudeConfig({ numStartups: 7, projects: { '/p': { hasTrustDialogAccepted: true } }, oauthAccount: identityFor('b@example.com') });
      await accountStorageService.upsertAccount(makeCredential({ accessToken: 'tok-a' }), { email: 'a@example.com', tier: 'max' });
      // Give a@ a captured identity by hand-editing the store (as a prior capture would).
      const raw = JSON.parse(await fs.readFile(storePath(), 'utf-8'));
      raw.accounts['a@example.com'].identity = identityFor('a@example.com');
      await fs.writeFile(storePath(), JSON.stringify(raw, null, 2), 'utf-8');

      const res = await accountStorageService.switchAccount('a@example.com');
      expect(res.switched).toBe(true);

      const config = JSON.parse(await fs.readFile(claudeConfigPath(), 'utf-8'));
      expect(config.oauthAccount).toEqual(identityFor('a@example.com'));
      // Everything else in the config survives the patch.
      expect(config.numStartups).toBe(7);
      expect(config.projects['/p'].hasTrustDialogAccepted).toBe(true);
    });

    it('switchAccount drops oauthAccount when the target has no captured identity (CLI re-derives)', async () => {
      await writeClaudeConfig({ numStartups: 1, oauthAccount: identityFor('stale@example.com') });
      await accountStorageService.upsertAccount(makeCredential(), { email: 'noid@example.com', tier: 'max' });

      const res = await accountStorageService.switchAccount('noid@example.com');
      expect(res.switched).toBe(true);

      const config = JSON.parse(await fs.readFile(claudeConfigPath(), 'utf-8'));
      expect(config.oauthAccount).toBeUndefined();
      expect(config.numStartups).toBe(1);
    });

    it('switchAccount re-snapshots the OUTGOING account identity when the cache belongs to it', async () => {
      // Active = out@, whose identity the CLI has (re)generated on disk since the last capture.
      await accountStorageService.upsertAccount(makeCredential({ accessToken: 'tok-out' }), { email: 'out@example.com', tier: 'max' });
      await accountStorageService.upsertAccount(makeCredential({ accessToken: 'tok-in' }), { email: 'in@example.com', tier: 'pro' });
      await accountStorageService.setActiveKey('out@example.com');
      await writeActiveCredential(makeCredential({ accessToken: 'tok-out' }));
      await writeClaudeConfig({ oauthAccount: identityFor('out@example.com') });

      await accountStorageService.switchAccount('in@example.com');

      const store = JSON.parse(await fs.readFile(storePath(), 'utf-8'));
      expect(store.accounts['out@example.com'].identity).toEqual(identityFor('out@example.com'));
      // The switch target had no identity → the cache was dropped for regeneration.
      const config = JSON.parse(await fs.readFile(claudeConfigPath(), 'utf-8'));
      expect(config.oauthAccount).toBeUndefined();
    });

    it('switchAccount succeeds and creates no config file when ~/.claude.json is absent', async () => {
      await accountStorageService.upsertAccount(makeCredential(), { email: 'a@example.com', tier: 'max' });
      const res = await accountStorageService.switchAccount('a@example.com');
      expect(res.switched).toBe(true);
      await expect(fs.access(claudeConfigPath())).rejects.toThrow();
      // No temp artifact from the aborted identity patch either.
      const entries = await fs.readdir(tmpHome);
      expect(entries.some((e) => e.startsWith('.claude.json.tmp'))).toBe(false);
    });

    // SR-A v2 #11: the offline evidence of an outside login — identity cache + live token.
    it('getLiveCredentialSignature reports the cached identity and the live token fingerprint only', async () => {
      expect(await accountStorageService.getLiveCredentialSignature()).toEqual({ identity: null, fingerprint: null });

      await writeActiveCredential(makeCredential({ accessToken: 'sk-ant-oat01-terminal-login' }));
      await writeClaudeConfig({ oauthAccount: { ...identityFor('b@example.com'), organizationUuid: 'org-b' } });
      const signature = await accountStorageService.getLiveCredentialSignature();
      expect(signature).toEqual({ identity: 'uuid-b@example.com/org-b', fingerprint: fingerprint('sk-ant-oat01-terminal-login') });
      expect(JSON.stringify(signature)).not.toContain('terminal-login');
    });

    it('clearCliIdentity removes only the oauthAccount field', async () => {
      await writeClaudeConfig({ numStartups: 2, oauthAccount: identityFor('x@example.com') });
      await accountStorageService.clearCliIdentity();
      const config = JSON.parse(await fs.readFile(claudeConfigPath(), 'utf-8'));
      expect(config.oauthAccount).toBeUndefined();
      expect(config.numStartups).toBe(2);
    });

    it('reassertActiveCliIdentity uses the ledger when there is no credential to establish an owner from', async () => {
      // Since BS-18 the identity written back is the LIVE credential's owner (asserted in that
      // suite below); with no credential file there is nothing to own, so the ledger's active
      // slot decides exactly as it always did.
      await writeClaudeConfig({ oauthAccount: identityFor('clobbered@example.com') });
      await accountStorageService.upsertAccount(makeCredential(), { email: 'active@example.com', tier: 'max' });
      const raw = JSON.parse(await fs.readFile(storePath(), 'utf-8'));
      raw.accounts['active@example.com'].identity = identityFor('active@example.com');
      raw.activeKey = 'active@example.com';
      await fs.writeFile(storePath(), JSON.stringify(raw, null, 2), 'utf-8');

      await accountStorageService.reassertActiveCliIdentity();

      const config = JSON.parse(await fs.readFile(claudeConfigPath(), 'utf-8'));
      expect(config.oauthAccount).toEqual(identityFor('active@example.com'));
    });
  });

  // ── Story BS-17: credential ownership routing + store integrity ──
  //
  // Nearly every case here guards a failure mode whose symptom is "nothing happens" rather than
  // a red test: a write lands in the wrong slot but both slots hold byte-identical tokens; a
  // detector never fires because its comparison is against itself; a record is never written
  // because the lookup ran one step too late. Each case notes which wrong implementation it
  // catches, because the fixture is usually the only thing making the property observable.

  describe('BS-17 — ownership routing and store integrity', () => {
    const identityFor = (email: string, uuid: string): Record<string, unknown> => ({
      accountUuid: uuid,
      emailAddress: email,
      organizationName: `${email}'s Organization`,
    });

    const verifiedOwnerFor = (email: string, uuid: string, token: string) => ({
      email,
      accountUuid: uuid,
      fingerprint: fingerprint(token),
      verifiedAt: 1,
    });

    describe('backup routing (the switch / pre-login re-snapshot)', () => {
      it('writes the live credential into its OWNER, not into whatever the ledger calls active', async () => {
        // The drifted state: the ledger says B is active, but the file on disk holds A's token
        // (an engine that outlived an earlier switch put it back). The old code copied that
        // token straight into B's slot, and B's real token was gone for good.
        const stub = stubProfile('uuid-a', 'a@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-a' }));
        await writeStoreFile({
          activeKey: 'b@example.com',
          accounts: {
            'a@example.com': slotFor('tok-a', { email: 'a@example.com' }),
            'b@example.com': slotFor('tok-b-secret', { email: 'b@example.com' }),
            'c@example.com': slotFor('tok-c', { email: 'c@example.com' }),
          },
        });

        await accountStorageService.switchAccount('c@example.com');

        const store = await readStoreFile();
        expect(store.accounts['b@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-b-secret');
        expect(store.accounts['a@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-a');
        // A byte-identical local match settled this; no lookup was needed.
        expect(profileCallCount(stub)).toBe(0);
      });

      it('skips the backup entirely when ownership cannot be established', async () => {
        // Writing the wrong thing is worse than writing nothing (AC6): the switch proceeds, the
        // skip is recorded, and no slot is touched.
        stubProfileRefused();
        await writeActiveCredential(makeCredential({ accessToken: 'tok-orphan' }));
        await writeStoreFile({
          activeKey: 'a@example.com',
          accounts: {
            'a@example.com': slotFor('tok-a', { email: 'a@example.com' }),
            'b@example.com': slotFor('tok-b', { email: 'b@example.com' }),
          },
        });

        await accountStorageService.switchAccount('b@example.com');

        const store = await readStoreFile();
        expect(store.accounts['a@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-a');
        expect(warnLog()).toContain('re-snapshot skipped');
        expect(warnLog()).not.toContain('tok-orphan');
      });

      it('writes nothing when the verified owner is not in the store at all', async () => {
        // An account signed in outside Hammoc (`claude /login` in a terminal) owns the live
        // file. There is no slot that may receive it, and inventing one would write a falsehood.
        stubProfile('uuid-outsider', 'outsider@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-outsider' }));
        await writeStoreFile({
          activeKey: 'a@example.com',
          accounts: {
            'a@example.com': slotFor('tok-a', { email: 'a@example.com' }),
            'b@example.com': slotFor('tok-b', { email: 'b@example.com' }),
          },
        });

        await accountStorageService.switchAccount('b@example.com');

        const store = await readStoreFile();
        expect(store.accounts['a@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-a');
        expect(store.accounts['b@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-b');
      });

      it('routes the identity stamp to the same owner slot as the credential', async () => {
        // The method stamps two things. Fixing the credential's routing and leaving the identity
        // on the ledger's guess keeps the same contamination alive at a smaller scale.
        stubProfile('uuid-a', 'a@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-a' }));
        await writeClaudeConfigFile({ oauthAccount: identityFor('a@example.com', 'uuid-a') });
        await writeStoreFile({
          activeKey: 'b@example.com',
          accounts: {
            'a@example.com': slotFor('tok-a', { email: 'a@example.com' }),
            'b@example.com': slotFor('tok-b', { email: 'b@example.com' }),
          },
        });

        await accountStorageService.resnapshotAndSave();

        const store = await readStoreFile();
        expect(store.accounts['a@example.com'].identity).toEqual(identityFor('a@example.com', 'uuid-a'));
        expect(store.accounts['b@example.com'].identity).toBeUndefined();
        // The pre-login re-snapshot goes through the same private path as the switch, so fixing
        // one fixes both — this is the case that pins that down.
        expect(store.activeKey).toBe('a@example.com');
      });

      it('opens a lookup with only ONE slot stored, so a rotated token is still written back', async () => {
        // Writing back a rotated token is this path's whole purpose and it works fine with a
        // single account. Matching this gate to the integrity check's "two or more" would switch
        // it off for every single-account user, whose next switch would then present a
        // long-superseded refresh token and be refused.
        const stub = stubProfile('uuid-solo', 'solo@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-rotated' }));
        await writeStoreFile({
          activeKey: 'solo@example.com',
          accounts: { 'solo@example.com': slotFor('tok-original', { email: 'solo@example.com' }) },
        });

        await accountStorageService.resnapshotAndSave();

        expect(profileCallCount(stub)).toBe(1);
        const store = await readStoreFile();
        expect(store.accounts['solo@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-rotated');
      });
    });

    describe('login capture', () => {
      it('records a profile-derived ownership verdict on the new slot', async () => {
        // The fixture is an EMPTY store — a first login, which is also the only moment the
        // token is in no slot. Do the lookup after planting it and the local fast path always
        // hits, the verdict is never profile-grade, and the record is never written at all.
        const stub = stubProfile('uuid-fresh', 'fresh@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-fresh' }));

        const result = await accountStorageService.captureActiveCredential('fresh@example.com');

        // Two different mistakes land on the same symptom ("no record"), so the call count is
        // what separates them: 0 means the lookup was gated off on an empty store, 1 with no
        // record means it ran too late.
        expect(profileCallCount(stub)).toBe(1);
        const store = await readStoreFile();
        expect(store.accounts[result!.key].verifiedOwner).toMatchObject({
          accountUuid: 'uuid-fresh',
          email: 'fresh@example.com',
          fingerprint: fingerprint('tok-fresh'),
        });
      });

      it('plants the credential in the OWNER slot even when handed another account\'s email', async () => {
        // Reproduces the real path: identity reconciliation substitutes the ledger's active
        // email when it judges the bootstrap identity stale, and a re-login satisfies that rule
        // exactly. Following that email would drop B's fresh token into A's slot and destroy A's
        // token — the recovery action for one account destroying another.
        stubProfile('uuid-b', 'b@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-b-new' }));
        await writeClaudeConfigFile({ oauthAccount: identityFor('a@example.com', 'uuid-a') });
        await writeStoreFile({
          activeKey: 'a@example.com',
          accounts: {
            'a@example.com': slotFor('tok-a-secret', { email: 'a@example.com', identity: identityFor('a@example.com', 'uuid-a') }),
            'b@example.com': slotFor('tok-b-old', { email: 'b@example.com' }),
          },
        });

        await accountStorageService.captureActiveCredential('a@example.com');

        const store = await readStoreFile();
        expect(store.accounts['a@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-a-secret');
        expect(store.accounts['b@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-b-new');
        expect(store.activeKey).toBe('b@example.com');
        // …and the identity gate moves with the key. What is on disk right now is A's identity
        // (reconciliation's self-healing re-assert lands before the capture does); comparing it
        // against the handed-in email would stamp A's identity onto B's slot and manufacture
        // "the token is B's, the screen says A" inside the very fix meant to remove that.
        expect(store.accounts['b@example.com'].identity).toBeUndefined();
        expect(store.accounts['a@example.com'].identity).toEqual(identityFor('a@example.com', 'uuid-a'));
      });
    });

    describe('integrity check — rule A (duplicate fingerprints, live file irrelevant)', () => {
      const rotatedDuplicateStore = (): AccountsStore => ({
        activeKey: 'a@example.com',
        accounts: {
          'a@example.com': slotFor('tok-shared', {
            email: 'a@example.com',
            verifiedOwner: verifiedOwnerFor('a@example.com', 'uuid-a', 'tok-shared'),
          }),
          'b@example.com': slotFor('tok-shared', { email: 'b@example.com' }),
        },
      });

      it('marks the non-owner even when the duplicated token is no longer the live one', async () => {
        // A = T, B = T, live = T'. The owner's engine rotated right after the contamination —
        // a perfectly ordinary state. Gating the marking on a live comparison drops it entirely,
        // and so does judging the group by the LIVE token (the chain then matches no slot).
        // Every other contaminated fixture has "duplicate == live", so this is the only place
        // either mistake becomes visible.
        const stub = stubProfile('uuid-a', 'a@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-rotated-away' }));
        await writeStoreFile(rotatedDuplicateStore());

        await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

        const store = await readStoreFile();
        expect(store.accounts['b@example.com'].credentialSuspect).toBe(true);
        expect(store.accounts['a@example.com'].credentialSuspect).toBeUndefined();
        expect(profileCallCount(stub)).toBe(0); // local-only mode really is local-only
      });

      it('keeps the mark after the duplicate disappears', async () => {
        // The duplicate vanishes on its own as soon as the real owner's token rotates. Clearing
        // the mark then would re-open switching into a slot that still holds someone else's
        // credential. Only a re-login (which replaces the entry wholesale) clears it.
        stubProfile('uuid-a', 'a@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-rotated-away' }));
        await writeStoreFile(rotatedDuplicateStore());
        await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

        const withoutDuplicate = await readStoreFile();
        withoutDuplicate.accounts['a@example.com'].credential.claudeAiOauth.accessToken = 'tok-a-rotated';
        await writeStoreFile(withoutDuplicate);

        await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

        expect((await readStoreFile()).accounts['b@example.com'].credentialSuspect).toBe(true);
      });

      it('logs the duplicate but marks nobody when no verified owner exists', async () => {
        // Either slot would be a guess, and a wrong guess locks a healthy account behind a
        // re-login — the damage is lopsided, so silence is the correct output.
        await writeStoreFile({
          activeKey: 'a@example.com',
          accounts: {
            'a@example.com': slotFor('tok-shared', { email: 'a@example.com' }),
            'b@example.com': slotFor('tok-shared', { email: 'b@example.com' }),
          },
        });

        await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

        const store = await readStoreFile();
        expect(store.accounts['a@example.com'].credentialSuspect).toBeUndefined();
        expect(store.accounts['b@example.com'].credentialSuspect).toBeUndefined();
        expect(warnLog()).toContain('the owner could not be established');
      });
    });

    describe('integrity check — rule B (live credential vs. its owner)', () => {
      /** Rotated-then-contaminated: no duplicate at all, so nothing local can see it. */
      const rotatedContaminationStore = (): AccountsStore => ({
        activeKey: 'b@example.com',
        accounts: {
          'a@example.com': slotFor('tok-a-rotated', { email: 'a@example.com' }),
          'b@example.com': slotFor('tok-live', { email: 'b@example.com' }),
        },
      });

      it('detects nothing locally — that blind spot is why the startup lookup exists', async () => {
        await writeActiveCredential(makeCredential({ accessToken: 'tok-live' }));
        await writeStoreFile(rotatedContaminationStore());

        await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

        const store = await readStoreFile();
        expect(store.accounts['b@example.com'].credentialSuspect).toBeUndefined();
      });

      it('detects it at startup, corrects the active marker, and persists the verdict', async () => {
        const stub = stubProfile('uuid-a', 'a@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-live' }));
        await writeStoreFile(rotatedContaminationStore());

        await accountStorageService.verifyStoreIntegrity({ allowNetwork: true, wait: true });

        // The lookup must ACTUALLY have gone out. Local evidence is available here and points
        // at B, so a "local first, network only if undecided" startup check never sends the
        // request, then compares the slot it just picked against itself — a comparison that is
        // false forever. Every other assertion in this case would fail too, but only the call
        // count says the cause was the entry point rather than the logic.
        expect(profileCallCount(stub)).toBe(1);
        const store = await readStoreFile();
        expect(store.accounts['b@example.com'].credentialSuspect).toBe(true);
        expect(store.activeKey).toBe('a@example.com');
        expect(store.accounts['a@example.com'].verifiedOwner).toMatchObject({
          accountUuid: 'uuid-a',
          fingerprint: fingerprint('tok-live'),
        });
      });

      it('shrinks to the local verdict without throwing when the lookup fails', async () => {
        stubProfileRefused();
        await writeActiveCredential(makeCredential({ accessToken: 'tok-live' }));
        await writeStoreFile(rotatedContaminationStore());

        // No throw, and — since BS-18 — no phantom finding either: the local verdict names the
        // slot the ledger already points at, which is a conclusion of "nothing wrong", not a
        // failure. A failed lookup must not by itself become something the user is told about.
        await expect(
          accountStorageService.verifyStoreIntegrity({ allowNetwork: true, wait: true }),
        ).resolves.toEqual({ state: 'clean' });
        expect(warnLog()).toContain('profile verification failed');
      });

      it('keeps the corrected answer afterwards from the persisted record alone', async () => {
        const stub = stubProfile('uuid-a', 'a@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-live' }));
        await writeStoreFile(rotatedContaminationStore());
        await accountStorageService.verifyStoreIntegrity({ allowNetwork: true, wait: true });

        // Clearing the verdict cache is what makes this case ask its real question. The cache
        // is the FIRST link of the chain, so leaving it warm answers from memory: the persisted
        // record is never consulted, and a fingerprint-first chain passes too.
        resetOwnerCache();
        const mtimeBefore = (await fs.stat(storePath())).mtimeMs;

        await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

        const store = await readStoreFile();
        // A chain that asks the fingerprint first hands the active marker back to B here —
        // undoing the startup repair on every list read and every switch, silently.
        expect(store.activeKey).toBe('a@example.com');
        expect((await fs.stat(storePath())).mtimeMs).toBe(mtimeBefore); // nothing to change → no write
        expect(profileCallCount(stub)).toBe(1); // still just the startup one
      });

      it('re-points the active marker at a legacy fallback-key slot with no email or identity', async () => {
        // This is what a real fallback slot looks like: nothing to map an identity onto. The
        // local verdict names it directly; routing local verdicts through the identity mapper
        // too would hand back null and silently switch drift correction off for this account.
        const stub = stubProfile('uuid-p', 'p@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-p' }));
        await writeStoreFile({
          activeKey: 'q@example.com',
          accounts: {
            'account:beefbeef': slotFor('tok-p'),
            'q@example.com': slotFor('tok-q', { email: 'q@example.com' }),
          },
        });

        await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

        expect((await readStoreFile()).activeKey).toBe('account:beefbeef');
        expect(profileCallCount(stub)).toBe(0);
        expect(warnLog()).toContain('activeKey corrected');
      });

      it('does not mark a slot whose owner cannot be mapped — but still corrects the marker', async () => {
        // Same fixture at startup. The lookup answers with an identity that maps to no slot, and
        // comparing "the holder" against that null would make `P !== null` true: a healthy
        // account marked suspect on every boot, switching refused with 409 forever (marks are
        // never cleared). The opposite overcorrection — excluding the slot from the check
        // altogether — loses the correction in the same case, so the two wrong answers fall out
        // of this one case in opposite directions.
        const stub = stubProfile('uuid-p', 'p@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-p' }));
        await writeStoreFile({
          activeKey: 'q@example.com',
          accounts: {
            'account:beefbeef': slotFor('tok-p'),
            'q@example.com': slotFor('tok-q', { email: 'q@example.com' }),
          },
        });

        await accountStorageService.verifyStoreIntegrity({ allowNetwork: true, wait: true });

        const store = await readStoreFile();
        expect(profileCallCount(stub)).toBe(1);
        expect(store.accounts['account:beefbeef'].credentialSuspect).toBeUndefined();
        expect(store.accounts['q@example.com'].credentialSuspect).toBeUndefined();
        expect(warnLog()).toContain('maps to no slot');
        expect(store.activeKey).toBe('account:beefbeef');
      });

      it('fills a fallback slot\'s empty email when recording the verdict, closing the back-fill route', async () => {
        // Third route to the same destruction: the email back-fill re-keys the ACTIVE slot using
        // an unverified cached email, and replaces whatever entry already holds that key. Two
        // slots on purpose — the lookup only opens with two or more (F alone leaves the verdict
        // at fingerprint grade and nothing would be recorded), and R is the account that would
        // be destroyed.
        stubProfile('uuid-f', 'f@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-f' }));
        await writeStoreFile({
          activeKey: 'r@example.com',
          accounts: {
            'account:facefeed': slotFor('tok-f', {
              email: null,
              needsEmailBackfill: true,
              identity: identityFor('f@example.com', 'uuid-f'),
            }),
            'r@example.com': slotFor('tok-r', { email: 'r@example.com' }),
          },
        });

        await accountStorageService.verifyStoreIntegrity({ allowNetwork: true, wait: true });

        const store = await readStoreFile();
        expect(store.accounts['account:facefeed'].verifiedOwner).toMatchObject({ accountUuid: 'uuid-f' });
        expect(store.accounts['account:facefeed'].email).toBe('f@example.com');
        expect(store.accounts['account:facefeed'].needsEmailBackfill).toBeUndefined();
        expect(Object.keys(store.accounts)).toContain('account:facefeed'); // filled, never re-keyed
        // The check also moved the active marker onto F (it owns the live token), which is what
        // exposes F to the back-fill in the first place. With the email filled, the back-fill
        // now returns early instead of re-keying F onto R's key and erasing R.
        expect(store.activeKey).toBe('account:facefeed');
        await accountStorageService.backfillActiveEmail('r@example.com');
        const after = await readStoreFile();
        expect(after.accounts['r@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-r');
        expect(Object.keys(after.accounts).sort()).toEqual(['account:facefeed', 'r@example.com']);
      });
    });

    describe('integrity check — idempotence, gating, and evidence rules', () => {
      it('does not write the ledger when there is nothing to repair', async () => {
        await writeActiveCredential(makeCredential({ accessToken: 'tok-a' }));
        await writeStoreFile({
          activeKey: 'a@example.com',
          accounts: { 'a@example.com': slotFor('tok-a', { email: 'a@example.com' }) },
        });

        await accountStorageService.listAccounts();
        const mtimeBefore = (await fs.stat(storePath())).mtimeMs;
        await accountStorageService.listAccounts();
        await accountStorageService.listAccounts();

        expect((await fs.stat(storePath())).mtimeMs).toBe(mtimeBefore);
      });

      it('opens no lookup when there is nothing to judge (0 or 1 slots)', async () => {
        // Contamination needs two slots by definition, so below that the lookup can change no
        // outcome — while its absence spares every single-account user a round trip on every
        // boot plus a permanent "owner not in the store" warning that would bury real signals.
        const stub = stubProfile('uuid-x', 'x@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-x' }));

        await accountStorageService.verifyStoreIntegrity({ allowNetwork: true, wait: true });
        expect(profileCallCount(stub)).toBe(0);
        await expect(fs.access(storePath())).rejects.toThrow(); // empty store: nothing written

        // One slot, and deliberately already consistent: the local `activeKey` correction still
        // runs at any slot count (the gate covers the REQUEST only), so a slot left inactive
        // would be corrected — legitimately — and this case would blame the wrong thing.
        await writeStoreFile({
          activeKey: 'x@example.com',
          accounts: { 'x@example.com': slotFor('tok-x', { email: 'x@example.com' }) },
        });
        const mtimeBefore = (await fs.stat(storePath())).mtimeMs;

        await accountStorageService.verifyStoreIntegrity({ allowNetwork: true, wait: true });

        expect(profileCallCount(stub)).toBe(0);
        expect((await fs.stat(storePath())).mtimeMs).toBe(mtimeBefore);
      });

      it('never turns a local verdict into a persisted record', async () => {
        // A fingerprint match proves possession, not ownership. Freezing that guess into a
        // record would make a misattribution survive token rotation — the one thing that
        // naturally clears it — turning a temporary error into a permanent one.
        await writeActiveCredential(makeCredential({ accessToken: 'tok-a' }));
        await writeStoreFile({
          activeKey: 'a@example.com',
          accounts: {
            'a@example.com': slotFor('tok-a', { email: 'a@example.com' }),
            'b@example.com': slotFor('tok-b', { email: 'b@example.com' }),
          },
        });

        await accountStorageService.resnapshotAndSave();

        expect((await readStoreFile()).accounts['a@example.com'].verifiedOwner).toBeUndefined();
      });

      it('does not refresh an existing record\'s timestamp when nothing changed', async () => {
        // Rewriting only `verifiedAt` would rewrite the ledger on every single boot.
        await writeActiveCredential(makeCredential({ accessToken: 'tok-a' }));
        await writeStoreFile({
          activeKey: 'a@example.com',
          accounts: {
            'a@example.com': slotFor('tok-a', {
              email: 'a@example.com',
              verifiedOwner: verifiedOwnerFor('a@example.com', 'uuid-a', 'tok-a'),
            }),
            'b@example.com': slotFor('tok-b', { email: 'b@example.com' }),
          },
        });

        await accountStorageService.resnapshotAndSave();

        expect((await readStoreFile()).accounts['a@example.com'].verifiedOwner?.verifiedAt).toBe(1);
      });

      it('carries the suspect flag into the token-free summary', async () => {
        // The projection is the ONLY channel this signal reaches a client on (BS-18 draws it).
        await writeStoreFile({
          activeKey: 'a@example.com',
          accounts: {
            'a@example.com': slotFor('tok-a', { email: 'a@example.com' }),
            'b@example.com': slotFor('tok-b', { email: 'b@example.com', credentialSuspect: true }),
          },
        });

        const accounts = await accountStorageService.listAccounts();

        expect(accounts.find((a) => a.key === 'b@example.com')?.credentialSuspect).toBe(true);
        expect(accounts.find((a) => a.key === 'a@example.com')?.credentialSuspect).toBeUndefined();
        expect(JSON.stringify(accounts)).not.toContain('tok-b');
      });

      it('reports what it repaired, by fingerprint and never by token', async () => {
        // Every other warning in this path is about something NOT done (owner unknown, owner
        // absent, lookup failed). Without this one, a repair that DID happen leaves no trace at
        // all until BS-18's banner exists — and over-correction becomes untraceable after the
        // fact.
        stubProfile('uuid-a', 'a@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-rotated-away' }));
        await writeStoreFile({
          activeKey: 'a@example.com',
          accounts: {
            'a@example.com': slotFor('tok-shared', {
              email: 'a@example.com',
              verifiedOwner: verifiedOwnerFor('a@example.com', 'uuid-a', 'tok-shared'),
            }),
            'b@example.com': slotFor('tok-shared', { email: 'b@example.com' }),
          },
        });

        await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

        const logged = warnLog();
        expect(logged).toContain('marked slot=b@example.com credential-suspect');
        expect(logged).toContain(fingerprint('tok-shared'));  // 12 chars, not the token
        expect(logged).toContain('source=record');            // which grade decided it
        expect(logged).not.toContain('tok-shared');
      });
    });

    describe('switching into a suspect slot', () => {
      it('is refused, with no credential write and no identity swap', async () => {
        // The controller-level suite mocks this service away, so these two side effects can only
        // be observed here.
        await writeActiveCredential(makeCredential({ accessToken: 'tok-live' }));
        await writeClaudeConfigFile({ numStartups: 4, oauthAccount: identityFor('a@example.com', 'uuid-a') });
        await writeStoreFile({
          activeKey: 'a@example.com',
          accounts: {
            'a@example.com': slotFor('tok-live', { email: 'a@example.com' }),
            'b@example.com': slotFor('tok-suspect', { email: 'b@example.com', credentialSuspect: true }),
          },
        });
        const credentialBefore = await fs.readFile(credentialsPath(), 'utf-8');
        const configBefore = await fs.readFile(claudeConfigPath(), 'utf-8');

        const res = await accountStorageService.switchAccount('b@example.com');

        expect(res).toEqual({ switched: false, reason: 'credential-suspect' });
        expect(await fs.readFile(credentialsPath(), 'utf-8')).toBe(credentialBefore);
        expect(await fs.readFile(claudeConfigPath(), 'utf-8')).toBe(configBefore);
      });
    });

    describe('concurrency (the read-modify-write window, not just the write)', () => {
      it('keeps BOTH results when the integrity check and a switch overlap', async () => {
        // Serializing only writes leaves both paths reading their own stale copy; the later
        // write then replaces the earlier one wholesale and the fresh suspect mark vanishes.
        //
        // Three slots on purpose: with two, the switch target would BE the suspect slot, the
        // switch would be refused before writing anything, and no contention would occur — a
        // write-only implementation would pass. The owner also carries a record, without which
        // the duplicate has no verified owner and could not be marked at all.
        const stub = stubProfile('uuid-a', 'a@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-shared' }));
        await writeStoreFile({
          activeKey: 'a@example.com',
          accounts: {
            'a@example.com': slotFor('tok-shared', {
              email: 'a@example.com',
              verifiedOwner: verifiedOwnerFor('a@example.com', 'uuid-a', 'tok-shared'),
            }),
            'b@example.com': slotFor('tok-shared', { email: 'b@example.com' }),
            'c@example.com': slotFor('tok-c', { email: 'c@example.com' }),
          },
        });

        // `wait: true` on purpose: with the non-blocking list-read mode, the half of the runs
        // where the switch grabs the ledger first would skip the check entirely and a CORRECT
        // implementation would fail at random. What this measures is the width of the critical
        // section, not the skip policy.
        await Promise.all([
          accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true }),
          accountStorageService.switchAccount('c@example.com'),
        ]);

        const store = await readStoreFile();
        expect(store.accounts['b@example.com'].credentialSuspect).toBe(true);
        expect(store.activeKey).toBe('c@example.com');
        expect(profileCallCount(stub)).toBe(0); // the record decides everything: no network
      });

      it('keeps both when a login capture and the integrity check overlap', async () => {
        // The capture runs its own inline read-modify-write to attach the identity, which is
        // easy to leave outside the lock. It also composes two locking methods, so this doubles
        // as the early warning for a self-deadlock: that shows up here as a timeout.
        stubProfile('uuid-new', 'new@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-new' }));
        await writeClaudeConfigFile({ oauthAccount: identityFor('new@example.com', 'uuid-new') });
        await writeStoreFile({
          activeKey: 'a@example.com',
          accounts: {
            'a@example.com': slotFor('tok-shared', {
              email: 'a@example.com',
              verifiedOwner: verifiedOwnerFor('a@example.com', 'uuid-a', 'tok-shared'),
            }),
            'b@example.com': slotFor('tok-shared', { email: 'b@example.com' }),
          },
        });

        await Promise.all([
          accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true }),
          accountStorageService.captureActiveCredential('new@example.com'),
        ]);

        const store = await readStoreFile();
        expect(store.accounts['b@example.com'].credentialSuspect).toBe(true);
        expect(store.accounts['new@example.com'].identity).toEqual(identityFor('new@example.com', 'uuid-new'));
        expect(store.activeKey).toBe('new@example.com');
      });

      it('lets an account-list read finish while a check holds the ledger (AC13 — non-blocking)', async () => {
        // The availability half of AC13, and the half nothing else measures. Every OTHER check
        // in this suite is called with `wait: true`, so `tryAcquire` returning null — the entire
        // mechanism — is only ever exercised against a free ledger. Flipping the listAccounts
        // call site to `wait: true`, or regressing `tryAcquire` into always acquiring, would
        // leave the whole suite green while every account-list read stalled behind a switch for
        // tens of seconds. That silent-stall symptom is the one this story ranks as worst.
        //
        // Measured as the ORDER in which two promises settle, never as elapsed time, so there is
        // no threshold here to flake on.
        const held = stubProfileHeld('uuid-a', 'a@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-a' }));
        await writeStoreFile({
          activeKey: 'a@example.com',
          accounts: {
            'a@example.com': slotFor('tok-a', { email: 'a@example.com' }),
            'b@example.com': slotFor('tok-b', { email: 'b@example.com' }),
          },
        });

        const settled: string[] = [];
        const holder = accountStorageService
          .verifyStoreIntegrity({ allowNetwork: true, wait: true })
          .then(() => { settled.push('check'); });
        // In flight ⇒ the check is inside its critical section with the ledger taken. Without
        // this the lock might not be held yet and the case would prove nothing.
        await held.entered;
        const mtimeBefore = (await fs.stat(storePath())).mtimeMs;

        const summaries = await accountStorageService
          .listAccounts()
          .then((result) => { settled.push('list'); return result; });

        expect(settled).toEqual(['list']); // the read is done; the holder is still holding
        expect(summaries.map((s) => s.key).sort()).toEqual(['a@example.com', 'b@example.com']);
        expect((await fs.stat(storePath())).mtimeMs).toBe(mtimeBefore); // the skipped check wrote nothing

        held.release();
        await holder;
        expect(settled).toEqual(['list', 'check']);
      });

      it('lets a no-change email back-fill finish while a check holds the ledger (AC13)', async () => {
        // The back-fill rides on the SAME request as the list read, so making only the check
        // non-blocking would leave the stall in place through the side door. The lock-free probe
        // is covered elsewhere for its RESULT (early return, no re-key); what is covered only
        // here is the property that gives the probe a reason to exist — a call that will not
        // write never queues in the first place. Delete the probe, wrap the method in
        // withLedgerLock, and every other assertion in this file still passes.
        const held = stubProfileHeld('uuid-a', 'a@example.com');
        await writeActiveCredential(makeCredential({ accessToken: 'tok-a' }));
        await writeStoreFile({
          activeKey: 'a@example.com',
          accounts: {
            // The active slot already has an email — i.e. nothing to back-fill.
            'a@example.com': slotFor('tok-a', { email: 'a@example.com' }),
            'b@example.com': slotFor('tok-b', { email: 'b@example.com' }),
          },
        });

        const settled: string[] = [];
        const holder = accountStorageService
          .verifyStoreIntegrity({ allowNetwork: true, wait: true })
          .then(() => { settled.push('check'); });
        await held.entered;

        const activeKey = await accountStorageService
          .backfillActiveEmail('a@example.com')
          .then((key) => { settled.push('backfill'); return key; });

        expect(activeKey).toBe('a@example.com');
        expect(settled).toEqual(['backfill']); // decided outside the lock, so it did not wait

        held.release();
        await holder;
        expect(settled).toEqual(['backfill', 'check']);
      });
    });

    describe('fault isolation (a repair must not fail the request it rode in on)', () => {
      it('still returns the account list when the repair write fails', async () => {
        // BS-8 deliberately made this endpoint total — readStore swallows everything and returns
        // an empty store rather than throwing. The opportunistic repair re-introduces a throw
        // source: writeStore can fail on ENOSPC, EACCES, EROFS, or a ledger path that has become
        // a directory. It only runs once a repair was actually FOUND, which is exactly the
        // moment the account list matters most. And Express 4 does not forward an async
        // handler's rejection to the error middleware, so an escape here is not a 500 — it is no
        // response at all, i.e. a read-only endpoint turned into a hanging one.
        await writeActiveCredential(makeCredential({ accessToken: 'tok-a' }));
        await writeStoreFile({
          // Drifted on purpose: the live token belongs to A, so the check HAS something to
          // repair and therefore reaches the write.
          activeKey: 'b@example.com',
          accounts: {
            'a@example.com': slotFor('tok-a', { email: 'a@example.com' }),
            'b@example.com': slotFor('tok-b', { email: 'b@example.com' }),
          },
        });
        const writeFile = vi
          .spyOn(fs, 'writeFile')
          .mockRejectedValue(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));

        const summaries = await accountStorageService.listAccounts();

        expect(writeFile).toHaveBeenCalled(); // the repair really did reach the write
        expect(summaries.map((s) => s.key).sort()).toEqual(['a@example.com', 'b@example.com']);
        expect(warnLog()).toContain('integrity: check failed');
      });
    });
  });

  // ── Story BS-18: the drift verdict, the back-fill guard, owner-keyed identity ──
  //
  // The verdict has THREE values and the line between them is "is there a conclusion?", not
  // "which exit was taken". Both ways of collapsing it to two look reasonable and both are
  // wrong in opposite directions, so each entrance to "no conclusion" gets its own case — the
  // fixture is the only thing that makes the difference observable.

  describe('BS-18 — drift verdict and its consumers', () => {
    /** The ledger points at B while the file on disk holds A's token. */
    const driftedStore = (): AccountsStore => ({
      activeKey: 'b@example.com',
      accounts: {
        'a@example.com': slotFor('tok-live', { email: 'a@example.com' }),
        'b@example.com': slotFor('tok-b', { email: 'b@example.com' }),
      },
    });

    /**
     * Put the service into the "drift found, could not persist it" state and hand back the
     * conclusion it stored. Used by the cases that must prove a LATER check does not disturb it.
     */
    const seedStoredDrift = async () => {
      await writeActiveCredential(makeCredential({ accessToken: 'tok-live' }));
      await writeStoreFile(driftedStore());
      const writeFile = vi
        .spyOn(fs, 'writeFile')
        .mockRejectedValue(Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }));
      const verdict = await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });
      writeFile.mockRestore();
      expect(verdict.state).toBe('drift'); // the seed itself must have worked
      return accountStorageService.getLastDriftConclusion();
    };

    it('concludes CLEAN once the correction reaches disk — the common case raises no banner', async () => {
      await writeActiveCredential(makeCredential({ accessToken: 'tok-live' }));
      await writeStoreFile(driftedStore());

      const verdict = await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

      expect(verdict.state).toBe('clean');
      expect((await readStoreFile()).activeKey).toBe('a@example.com');
      // Self-repair succeeded, so there is nothing left to tell the user about.
      expect(accountStorageService.getLastDriftConclusion()).toBeNull();
    });

    it('concludes DRIFT when the correction was computed but could not be written', async () => {
      // The one state that does not heal on its own and that the user cannot otherwise see:
      // the check knows the answer and the ledger file refuses it.
      await writeActiveCredential(makeCredential({ accessToken: 'tok-live' }));
      await writeStoreFile(driftedStore());
      vi.spyOn(fs, 'writeFile')
        .mockRejectedValue(Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }));

      const verdict = await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

      expect(verdict.state).toBe('drift');
      if (verdict.state !== 'drift') return;
      // Both sides carry a key AND an email: an owner email is legitimately null for a
      // fallback-key slot, and the ledger key is the only thing that survives that.
      expect(verdict.drift).toEqual({
        actualKey: 'a@example.com',
        actualEmail: 'a@example.com',
        // The PRE-correction ledger value. The pointer is fixed in memory before the write, so
        // reading it afterwards yields "actual A / ledger A" and the banner says nothing at all.
        ledgerKey: 'b@example.com',
        ledgerEmail: 'b@example.com',
      });
      // Token material and fingerprints stay server-side (BS-8 / BS-17 AC7).
      const serialized = JSON.stringify(verdict.drift);
      expect(serialized).not.toContain('tok-live');
      expect(serialized).not.toContain(fingerprint('tok-live'));
      expect(accountStorageService.getLastDriftConclusion()).toEqual(verdict.drift);
    });

    it('carries the store KEY on both sides when the owner slot has no email', async () => {
      // A slot created before any email resolved is keyed `account:<hash>` and has none — and it
      // is exactly the slot the fingerprint step exists for, so "the verdict succeeded" and "an
      // email came with it" are different facts. Rendering only emails blanks the banner here.
      await writeActiveCredential(makeCredential({ accessToken: 'tok-live' }));
      await writeStoreFile({
        activeKey: 'b@example.com',
        accounts: {
          'account:legacy': slotFor('tok-live', { email: null }),
          'b@example.com': slotFor('tok-b', { email: 'b@example.com' }),
        },
      });
      vi.spyOn(fs, 'writeFile').mockRejectedValue(new Error('EROFS'));

      const verdict = await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

      expect(verdict).toEqual({
        state: 'drift',
        drift: {
          actualKey: 'account:legacy',
          actualEmail: null,
          ledgerKey: 'b@example.com',
          ledgerEmail: 'b@example.com',
        },
      });
    });

    it('stays PENDING when the ledger is busy, and leaves the stored conclusion standing', async () => {
      // A switch holds the ledger for tens of seconds. Calling that "drift" raises a banner on
      // every normal switch; calling it "clean" erases a true one. It is neither: nothing was
      // computed at all — the lock is taken before any evidence is read.
      const seeded = await seedStoredDrift();
      expect(seeded).not.toBeNull();

      const held = stubProfileHeld('uuid-a', 'a@example.com');
      const holder = accountStorageService.verifyStoreIntegrity({ allowNetwork: true, wait: true });
      await held.entered;

      const verdict = await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: false });

      expect(verdict.state).toBe('pending');
      expect(accountStorageService.getLastDriftConclusion()).toEqual(seeded);

      held.release();
      await holder;
    });

    it('stays PENDING when no local evidence names an owner — this story\'s headline case', async () => {
      // A surviving engine rotated the token, so the live credential matches no slot's copy and
      // no ownership record covers it. Filing that under "clean" broadcasts an all-clear and
      // WIPES a true banner, in precisely the scenario the feature exists for.
      const seeded = await seedStoredDrift();
      await writeActiveCredential(makeCredential({ accessToken: 'tok-rotated-nobody-holds' }));

      const verdict = await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

      expect(verdict.state).toBe('pending');
      expect(accountStorageService.getLastDriftConclusion()).toEqual(seeded);
    });

    it('stays PENDING when an exception lands before any conclusion', async () => {
      // The check's try block spans the ledger read through the write, and mapping the whole
      // catch to "drift" would raise a banner with nothing in it. Only a computed correction
      // that failed to persist is drift. Reaching through the prototype is the only way to make
      // the ledger read throw — readStore is deliberately total.
      const seeded = await seedStoredDrift();
      vi.spyOn(
        Object.getPrototypeOf(accountStorageService) as { readStore: () => Promise<AccountsStore> },
        'readStore',
      ).mockRejectedValueOnce(new Error('ledger unreadable'));

      const verdict = await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

      expect(verdict.state).toBe('pending');
      expect(accountStorageService.getLastDriftConclusion()).toEqual(seeded);
    });

    it('concludes CLEAN, not pending, when there is no live credential at all', async () => {
      // Logged out: ownership never runs, which LOOKS like "unknown" but is not. Nothing is
      // being billed, so nothing can be adrift — and leaving it pending keeps a banner telling a
      // logged-out user which account is "in use right now".
      await seedStoredDrift();
      await fs.rm(credentialsPath(), { force: true });

      const verdict = await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

      expect(verdict.state).toBe('clean');
      expect(accountStorageService.getLastDriftConclusion()).toBeNull();
    });

    it('repairs the ledger when re-run in waiting mode (the banner\'s action)', async () => {
      const seeded = await seedStoredDrift();
      expect(seeded).not.toBeNull();
      const credentialBefore = await fs.readFile(credentialsPath(), 'utf-8');

      const verdict = await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: true });

      expect(verdict.state).toBe('clean');
      expect((await readStoreFile()).activeKey).toBe('a@example.com');
      expect(accountStorageService.getLastDriftConclusion()).toBeNull();
      // Pointer only: the credential file already holds the owner's NEWER token, so a repair
      // that wrote credentials would replace it with an older stored copy and destroy it.
      expect(await fs.readFile(credentialsPath(), 'utf-8')).toBe(credentialBefore);
      expect(await readStoreFile()).toMatchObject({
        accounts: { 'b@example.com': { credential: { claudeAiOauth: { accessToken: 'tok-b' } } } },
      });
    });

    describe('email back-fill — the display value is an input to a ledger WRITE', () => {
      it('writes nothing while the owner slot is not the active slot', async () => {
        // The back-fill stamps the displayed email onto whatever the ledger calls active and
        // re-keys that slot to the email. Since BS-18 the displayed email names the LIVE
        // credential's owner, which during drift is a different account — so re-keying would
        // drop the fallback slot on top of the owner's real entry and lose its stored token,
        // the very accident BS-17 exists for.
        await writeActiveCredential(makeCredential({ accessToken: 'tok-live' }));
        await writeStoreFile({
          activeKey: 'account:legacy',
          accounts: {
            'account:legacy': slotFor('tok-fallback', { email: null, needsEmailBackfill: true }),
            'owner@example.com': slotFor('tok-live', { email: 'owner@example.com' }),
          },
        });
        const before = await readStoreFile();

        const key = await accountStorageService.backfillActiveEmail('owner@example.com');

        expect(key).toBe('account:legacy');
        // No re-key, no active-pointer move, and above all the owner's credential survives.
        expect(await readStoreFile()).toEqual(before);
        expect(warnLog()).toContain('email back-fill skipped');
      });

      it('still back-fills normally when the active slot IS the owner (post-login)', async () => {
        // The opposite direction, and it has to be asserted too: widening the guard to "refuse
        // whenever ownership is unknown or different" silently switches off the email
        // resolution this function exists for, and nothing else would notice.
        await writeActiveCredential(makeCredential({ accessToken: 'tok-live' }));
        await writeStoreFile({
          activeKey: 'account:legacy',
          accounts: { 'account:legacy': slotFor('tok-live', { email: null, needsEmailBackfill: true }) },
        });

        const key = await accountStorageService.backfillActiveEmail('resolved@example.com');

        expect(key).toBe('resolved@example.com');
        const store = await readStoreFile();
        expect(Object.keys(store.accounts)).toEqual(['resolved@example.com']);
        expect(store.accounts['resolved@example.com'].needsEmailBackfill).toBeUndefined();
      });
    });

    describe('CLI identity re-assertion follows the owner, not the ledger', () => {
      const identityFor = (email: string): Record<string, unknown> => ({
        accountUuid: `uuid-${email}`,
        emailAddress: email,
        organizationName: `${email}'s Organization`,
      });

      it('restores the identity of the slot that OWNS the live credential', async () => {
        // Re-asserting the ledger's idea of "active" while it is adrift would keep rewriting the
        // stale identity the caller is trying to repair.
        await writeClaudeConfigFile({ oauthAccount: identityFor('clobbered@example.com') });
        await writeActiveCredential(makeCredential({ accessToken: 'tok-live' }));
        await writeStoreFile({
          activeKey: 'b@example.com',
          accounts: {
            'a@example.com': slotFor('tok-live', { email: 'a@example.com', identity: identityFor('a@example.com') }),
            'b@example.com': slotFor('tok-b', { email: 'b@example.com', identity: identityFor('b@example.com') }),
          },
        });

        await accountStorageService.reassertActiveCliIdentity();

        const config = JSON.parse(await fs.readFile(claudeConfigPath(), 'utf-8'));
        expect(config.oauthAccount).toEqual(identityFor('a@example.com'));
      });

      it('falls back to the ledger when ownership cannot be established', async () => {
        // The display layer falls back at the same moment for the same reason, so the two never
        // end up asserting different accounts.
        await writeClaudeConfigFile({ oauthAccount: identityFor('clobbered@example.com') });
        await writeActiveCredential(makeCredential({ accessToken: 'tok-rotated-nobody-holds' }));
        await writeStoreFile({
          activeKey: 'active@example.com',
          accounts: {
            'active@example.com': slotFor('tok-a', {
              email: 'active@example.com',
              identity: identityFor('active@example.com'),
            }),
          },
        });

        await accountStorageService.reassertActiveCliIdentity();

        const config = JSON.parse(await fs.readFile(claudeConfigPath(), 'utf-8'));
        expect(config.oauthAccount).toEqual(identityFor('active@example.com'));
      });
    });
  });

});
