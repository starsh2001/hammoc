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
import type { ClaudeOAuthCredential } from '@hammoc/shared';
import { accountStorageService } from '../accountStorageService.js';

// Mock child_process so the Windows icacls hardening path is deterministic across platforms
// (ESM named exports can't be spied in place). Default: a fake process that exits 0 (success).
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => makeFakeChild('exit', 0)),
}));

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

  const writeActiveCredential = async (cred: ClaudeOAuthCredential) => {
    await fs.mkdir(path.join(tmpHome, '.claude'), { recursive: true });
    await fs.writeFile(credentialsPath(), JSON.stringify(cred, null, 2), 'utf-8');
  };

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'acct-svc-home-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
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

  it('attempts OAuth refresh on expired token; falls back to reauthRequired when refresh fails (AC12)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
    );
    const expired = makeCredential({ expiresAt: Date.now() - 1000 });
    await accountStorageService.upsertAccount(expired, { email: 'old@example.com', tier: 'max' });

    const res = await accountStorageService.switchAccount('old@example.com');
    expect(res.switched).toBe(true);
    if (res.switched) expect(res.reauthRequired).toBe(true);
    // The service attempted a refresh before giving up.
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0][0]).toBe('https://platform.claude.com/v1/oauth/token');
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
    const claudeConfigPath = () => path.join(tmpHome, '.claude.json');

    const identityFor = (email: string): Record<string, unknown> => ({
      accountUuid: `uuid-${email}`,
      emailAddress: email,
      organizationName: `${email}'s Organization`,
    });

    const writeClaudeConfig = async (config: Record<string, unknown>) => {
      await fs.writeFile(claudeConfigPath(), JSON.stringify(config, null, 2), 'utf-8');
    };

    it('captureActiveCredential attaches the CLI identity when its email matches the login', async () => {
      await writeActiveCredential(makeCredential());
      await writeClaudeConfig({ numStartups: 3, oauthAccount: identityFor('cap@example.com') });

      const result = await accountStorageService.captureActiveCredential('cap@example.com');
      expect(result?.account.identity).toEqual(identityFor('cap@example.com'));

      const store = JSON.parse(await fs.readFile(storePath(), 'utf-8'));
      expect(store.accounts['cap@example.com'].identity.emailAddress).toBe('cap@example.com');
    });

    it('captureActiveCredential does NOT attach a mismatching identity (config write may lag)', async () => {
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

    it('clearCliIdentity removes only the oauthAccount field', async () => {
      await writeClaudeConfig({ numStartups: 2, oauthAccount: identityFor('x@example.com') });
      await accountStorageService.clearCliIdentity();
      const config = JSON.parse(await fs.readFile(claudeConfigPath(), 'utf-8'));
      expect(config.oauthAccount).toBeUndefined();
      expect(config.numStartups).toBe(2);
    });

    it('reassertActiveCliIdentity restores the active account identity over a clobbered cache', async () => {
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
});
