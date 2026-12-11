/**
 * RU-06.1 v2 regression tests for accountStorageService — real temp `~/.hammoc` + `~/.claude`
 * (os.homedir spied), the same harness as accountStorageService.test.ts.
 *
 *   #1  — email back-fill re-keyed an email-less slot onto ANOTHER account's key
 *   #2  — accounts.json was rewritten in place, and an unreadable file read as an empty ledger
 *   #6  — the switch overwrote a live token an engine rotated after the switch snapshotted it
 *   #7  — a renewed (rotated) target grant lived only in memory until the switch finished
 *   #8  — prototype member names passed the "does this account exist" check
 *   #13 — token files were created world-readable and narrowed afterwards
 *   #17 — the `~/.claude.json` identity patch shared one temp name, raced the CLI, dropped the mode
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { statSync } from 'node:fs';
import type { AccountsStore, ClaudeOAuthCredential, StoredAccount } from '@hammoc/shared';
import { accountStorageService } from '../accountStorageService.js';
import { resetOwnerCache } from '../credentialOwnerService.js';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => {
    const fake = {
      on(ev: string, cb: (a: unknown) => void) {
        if (ev === 'exit') queueMicrotask(() => cb(0));
        return fake;
      },
    };
    return fake;
  }),
}));

vi.mock('../../utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/logger.js')>();
  const quiet = () => {};
  return {
    ...actual,
    createLogger: (module: string) => ({ ...actual.createLogger(module), info: quiet, warn: quiet }),
  };
});

function makeCredential(overrides: Partial<ClaudeOAuthCredential['claudeAiOauth']> = {}): ClaudeOAuthCredential {
  return {
    claudeAiOauth: {
      accessToken: 'sk-ant-oat01-test-token',
      refreshToken: 'sk-ant-ort01-test-refresh',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: ['user:inference'],
      subscriptionType: 'max',
      ...overrides,
    },
  };
}

const slotFor = (token: string, overrides: Partial<StoredAccount> = {}): StoredAccount => ({
  email: null,
  tier: 'max',
  credential: makeCredential({ accessToken: token, refreshToken: `refresh-${token}` }),
  lastUsedAt: 1,
  ...overrides,
});

describe('accountStorageService — RU-06.1 v2', () => {
  let tmpHome: string;
  const storePath = () => path.join(tmpHome, '.hammoc', 'accounts.json');
  const credentialsPath = () => path.join(tmpHome, '.claude', '.credentials.json');
  const claudeConfigPath = () => path.join(tmpHome, '.claude.json');

  const writeStoreFile = async (store: AccountsStore) => {
    await fs.mkdir(path.dirname(storePath()), { recursive: true });
    await fs.writeFile(storePath(), JSON.stringify(store, null, 2), 'utf-8');
  };
  const readStoreFile = async (): Promise<AccountsStore> => JSON.parse(await fs.readFile(storePath(), 'utf-8'));
  const writeActiveCredential = async (cred: ClaudeOAuthCredential) => {
    await fs.mkdir(path.dirname(credentialsPath()), { recursive: true });
    await fs.writeFile(credentialsPath(), JSON.stringify(cred, null, 2), 'utf-8');
  };
  const liveToken = async () => JSON.parse(await fs.readFile(credentialsPath(), 'utf-8')).claudeAiOauth.accessToken;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'acct-ru061-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    resetOwnerCache();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetOwnerCache();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  describe('#1 — email back-fill', () => {
    it('does not re-key an email-less slot onto a key another account already holds', async () => {
      // A is stored; B was captured without an email. Switching to B leaves A's email in the
      // display cache, and the account list hands it to the back-fill — while B really does own
      // the live credential, so the ownership guard lets it through.
      await writeActiveCredential(makeCredential({ accessToken: 'tok-b' }));
      await writeStoreFile({
        activeKey: 'account:bbbb',
        accounts: {
          'a@example.com': slotFor('tok-a', { email: 'a@example.com' }),
          'account:bbbb': slotFor('tok-b', { needsEmailBackfill: true }),
        },
      });
      const before = await readStoreFile();

      const key = await accountStorageService.backfillActiveEmail('a@example.com');

      expect(key).toBe('account:bbbb');
      // A's stored credential survives; nothing moved.
      expect(await readStoreFile()).toEqual(before);
    });
  });

  describe('#2 — the ledger file', () => {
    it('leaves the previous ledger intact when a write dies halfway', async () => {
      await accountStorageService.upsertAccount(makeCredential({ accessToken: 'tok-a' }), { email: 'a@example.com', tier: 'max' });
      const before = await fs.readFile(storePath(), 'utf-8');
      const realWriteFile = fs.writeFile.bind(fs);
      vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (file, data) => {
        const text = String(data);
        await fs.appendFile(file as string, text.slice(0, text.length / 2));
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }).mockImplementation(realWriteFile as typeof fs.writeFile);

      await expect(
        accountStorageService.upsertAccount(makeCredential({ accessToken: 'tok-b' }), { email: 'b@example.com', tier: 'max' }),
      ).rejects.toThrow(/ENOSPC/);

      expect(await fs.readFile(storePath(), 'utf-8')).toBe(before);
      expect((await fs.readdir(path.dirname(storePath()))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    });

    it('refuses to write over a ledger it cannot parse, but still lists (empty) for display', async () => {
      await fs.mkdir(path.dirname(storePath()), { recursive: true });
      const damaged = '{"activeKey":"a@example.com","accounts":{"a@example.com":{"credential":';
      await fs.writeFile(storePath(), damaged, 'utf-8');

      await expect(
        accountStorageService.upsertAccount(makeCredential({ accessToken: 'tok-b' }), { email: 'b@example.com', tier: 'max' }),
      ).rejects.toThrow(/unreadable/);
      await expect(accountStorageService.removeAccount('a@example.com')).rejects.toThrow(/unreadable/);

      // The damaged file — and whatever tokens are still recoverable from it — is untouched.
      expect(await fs.readFile(storePath(), 'utf-8')).toBe(damaged);
      expect(await accountStorageService.listAccounts()).toEqual([]);
    });
  });

  describe('#6 — the live credential moving during a switch', () => {
    it('keeps a token the engine rotated after the snapshot, then completes the switch', async () => {
      // A is live and stored; B needs renewal, so the switch waits on the token endpoint — and
      // the engine running on A rotates A's token right then.
      await writeActiveCredential(makeCredential({ accessToken: 'tok-a1', refreshToken: 'refresh-a1' }));
      await writeStoreFile({
        activeKey: 'a@example.com',
        accounts: {
          'a@example.com': slotFor('tok-a1', { email: 'a@example.com' }),
          'b@example.com': {
            ...slotFor('tok-b1', { email: 'b@example.com' }),
            credential: makeCredential({ accessToken: 'tok-b1', refreshToken: 'refresh-b1', expiresAt: Date.now() - 1000 }),
          },
        },
      });
      const rotatedA = makeCredential({ accessToken: 'tok-a2', refreshToken: 'refresh-a2' });
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/v1/oauth/token')) {
          await writeActiveCredential(rotatedA); // the engine's refresh lands mid-switch
          return new Response(JSON.stringify({ access_token: 'tok-b2', refresh_token: 'refresh-b2', expires_in: 3600 }), { status: 200 });
        }
        if (url.includes('/api/oauth/profile')) {
          return new Response(JSON.stringify({
            account: { uuid: 'uuid-a', email: 'a@example.com' },
            organization: { uuid: 'org-a' },
          }), { status: 200 });
        }
        throw new Error(`unexpected fetch: ${url}`);
      });

      const res = await accountStorageService.switchAccount('b@example.com');

      expect(res.switched).toBe(true);
      expect(await liveToken()).toBe('tok-b2');
      const store = await readStoreFile();
      // A's newest grant was snapshotted, not overwritten and lost.
      expect(store.accounts['a@example.com'].credential.claudeAiOauth.refreshToken).toBe('refresh-a2');
      expect(store.activeKey).toBe('b@example.com');
    });
  });

  describe('#7 — renewed target grant vs. a failed credential write', () => {
    it('keeps the rotated grant in the ledger when writing the credential file fails', async () => {
      await writeStoreFile({
        activeKey: null,
        accounts: {
          'b@example.com': {
            ...slotFor('tok-b1', { email: 'b@example.com' }),
            credential: makeCredential({ accessToken: 'tok-b1', refreshToken: 'refresh-b1', expiresAt: Date.now() - 1000 }),
          },
        },
      });
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ access_token: 'tok-b2', refresh_token: 'refresh-b2', expires_in: 3600 }), { status: 200 }),
      );
      const realWriteFile = fs.writeFile.bind(fs);
      vi.spyOn(fs, 'writeFile').mockImplementation(async (file, ...rest) => {
        if (String(file).includes('.credentials.json')) {
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        return (realWriteFile as (...a: unknown[]) => Promise<void>)(file, ...rest);
      });

      await expect(accountStorageService.switchAccount('b@example.com')).rejects.toThrow(/ENOSPC/);

      // refresh-b1 died on the server when it was rotated; only refresh-b2 can renew B now.
      const store = await readStoreFile();
      expect(store.accounts['b@example.com'].credential.claudeAiOauth.refreshToken).toBe('refresh-b2');
    });
  });

  describe('#8 — prototype member names are not accounts', () => {
    it.each(['constructor', '__proto__', 'toString'])('treats %s as not-found for switch and remove', async (key) => {
      await accountStorageService.upsertAccount(makeCredential({ accessToken: 'tok-a' }), { email: 'a@example.com', tier: 'max' });

      await expect(accountStorageService.switchAccount(key)).resolves.toEqual({ switched: false, reason: 'not-found' });
      await expect(accountStorageService.removeAccount(key)).resolves.toEqual({ removed: false, reason: 'not-found' });
    });
  });

  describe('#13 — token files are owner-only from creation', () => {
    it('creates the ledger and the credential temp file with mode 0600', async () => {
      const writeFile = vi.spyOn(fs, 'writeFile');
      await accountStorageService.upsertAccount(makeCredential({ accessToken: 'tok-a' }), { email: 'a@example.com', tier: 'max' });
      await accountStorageService.switchAccount('a@example.com');

      const tokenWrites = writeFile.mock.calls.filter(([file]) =>
        String(file).includes('accounts.json') || String(file).includes('.credentials.json'));
      expect(tokenWrites.length).toBeGreaterThanOrEqual(2);
      for (const [, , options] of tokenWrites) {
        expect(options).toMatchObject({ mode: 0o600 });
      }
    });
  });

  describe('#17 — the ~/.claude.json identity patch', () => {
    const identity = (email: string) => ({ accountUuid: `uuid-${email}`, emailAddress: email });

    it('runs overlapping patches one after another, both succeeding', async () => {
      await fs.writeFile(claudeConfigPath(), JSON.stringify({ numStartups: 3 }), 'utf-8');
      // Hold each temp write until a second patch has written too (or 1s passes), so overlapping
      // patches really overlap — one shared temp name then loses a rename. Serialized patches
      // never meet here; each just waits out the second.
      const realWriteFile = fs.writeFile.bind(fs);
      let arrived = 0;
      let overlapped = false;
      let meet!: () => void;
      const bothArrived = new Promise<void>((resolve) => { meet = resolve; });
      vi.spyOn(fs, 'writeFile').mockImplementation(async (file, ...rest) => {
        await (realWriteFile as (...a: unknown[]) => Promise<void>)(file, ...rest);
        if (String(file).startsWith(`${claudeConfigPath()}.`)) {
          if (++arrived === 2) { overlapped = true; meet(); }
          await Promise.race([bothArrived, new Promise((r) => setTimeout(r, 1_000))]);
          arrived--;
        }
      });

      const results = await Promise.all([
        accountStorageService.writeCliIdentity(identity('a@example.com')),
        accountStorageService.writeCliIdentity(identity('b@example.com')),
      ]);

      expect(results).toEqual([true, true]);
      // The second patch never wrote while the first was still between its write and its rename.
      expect(overlapped).toBe(false);
      const config = JSON.parse(await fs.readFile(claudeConfigPath(), 'utf-8'));
      expect(config).toEqual({ numStartups: 3, oauthAccount: identity('b@example.com') });
      expect((await fs.readdir(tmpHome)).filter((f) => f.includes('.tmp'))).toEqual([]);
    });

    it('keeps a change the CLI wrote between our read and our swap', async () => {
      await fs.writeFile(claudeConfigPath(), JSON.stringify({ numStartups: 3 }), 'utf-8');
      const realWriteFile = fs.writeFile.bind(fs);
      let cliWrote = false;
      vi.spyOn(fs, 'writeFile').mockImplementation(async (file, ...rest) => {
        if (!cliWrote && String(file).startsWith(`${claudeConfigPath()}.`)) {
          cliWrote = true; // the CLI trusts a project while our patch is in flight
          await realWriteFile(claudeConfigPath(), JSON.stringify({ numStartups: 3, projects: { '/p': { trusted: true } } }), 'utf-8');
        }
        return (realWriteFile as (...a: unknown[]) => Promise<void>)(file, ...rest);
      });

      expect(await accountStorageService.writeCliIdentity(identity('a@example.com'))).toBe(true);

      const config = JSON.parse(await fs.readFile(claudeConfigPath(), 'utf-8'));
      expect(config.projects).toEqual({ '/p': { trusted: true } });
      expect(config.oauthAccount).toEqual(identity('a@example.com'));
    });

    it('creates the replacement with the original file\'s mode', async () => {
      await fs.writeFile(claudeConfigPath(), JSON.stringify({ numStartups: 3 }), { encoding: 'utf-8', mode: 0o600 });
      const originalMode = statSync(claudeConfigPath()).mode & 0o777;
      const writeFile = vi.spyOn(fs, 'writeFile');

      await accountStorageService.writeCliIdentity(identity('a@example.com'));

      const patch = writeFile.mock.calls.find(([file]) => String(file).startsWith(`${claudeConfigPath()}.`));
      expect(patch?.[2]).toMatchObject({ mode: originalMode });
    });
  });

  // RU-06.1 v2 verify17 new-A (verdict #29): the in-app login marks the CLI's first-run
  // onboarding done so its PTY opens on the input box instead of the theme picker.
  describe('verify17 new-A — the first-run onboarding mark', () => {
    // What the server's own startup query leaves in a home that never ran the CLI: no mark.
    const serverCreated = { firstStartTime: '2026-12-09T03:32:21.194Z', numStartups: 0, userID: 'u', migrationVersion: 15 };

    it('sets only the mark when it is missing, leaving every other field as it was', async () => {
      await fs.writeFile(claudeConfigPath(), JSON.stringify(serverCreated), 'utf-8');

      expect(await accountStorageService.ensureCliOnboardingComplete()).toBe(true);

      expect(JSON.parse(await fs.readFile(claudeConfigPath(), 'utf-8'))).toEqual({ ...serverCreated, hasCompletedOnboarding: true });
    });

    it('sets it when the CLI\'s own logout reset it to false', async () => {
      await fs.writeFile(claudeConfigPath(), JSON.stringify({ ...serverCreated, hasCompletedOnboarding: false }), 'utf-8');

      expect(await accountStorageService.ensureCliOnboardingComplete()).toBe(true);

      expect(JSON.parse(await fs.readFile(claudeConfigPath(), 'utf-8')).hasCompletedOnboarding).toBe(true);
    });

    it('does not write at all when the mark is already true', async () => {
      const raw = JSON.stringify({ ...serverCreated, hasCompletedOnboarding: true });
      await fs.writeFile(claudeConfigPath(), raw, 'utf-8');
      const writeFile = vi.spyOn(fs, 'writeFile');
      const rename = vi.spyOn(fs, 'rename');

      expect(await accountStorageService.ensureCliOnboardingComplete()).toBe(true);

      expect(writeFile).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
      expect(await fs.readFile(claudeConfigPath(), 'utf-8')).toBe(raw);
    });

    it('neither creates a missing file nor overwrites one it cannot parse', async () => {
      expect(await accountStorageService.ensureCliOnboardingComplete()).toBe(false);
      await expect(fs.access(claudeConfigPath())).rejects.toThrow();

      await fs.writeFile(claudeConfigPath(), '{ not json', 'utf-8');
      expect(await accountStorageService.ensureCliOnboardingComplete()).toBe(false);
      expect(await fs.readFile(claudeConfigPath(), 'utf-8')).toBe('{ not json');
    });

    it('redoes the patch on the CLI\'s newer content when the file moved meanwhile', async () => {
      await fs.writeFile(claudeConfigPath(), JSON.stringify(serverCreated), 'utf-8');
      const realWriteFile = fs.writeFile.bind(fs);
      let cliWrote = false;
      vi.spyOn(fs, 'writeFile').mockImplementation(async (file, ...rest) => {
        if (!cliWrote && String(file).startsWith(`${claudeConfigPath()}.`)) {
          cliWrote = true;
          await realWriteFile(claudeConfigPath(), JSON.stringify({ ...serverCreated, projects: { '/p': { trusted: true } } }), 'utf-8');
        }
        return (realWriteFile as (...a: unknown[]) => Promise<void>)(file, ...rest);
      });

      expect(await accountStorageService.ensureCliOnboardingComplete()).toBe(true);

      const config = JSON.parse(await fs.readFile(claudeConfigPath(), 'utf-8'));
      expect(config.projects).toEqual({ '/p': { trusted: true } });
      expect(config.hasCompletedOnboarding).toBe(true);
    });

    it('shares the identity patch queue — overlapping patches keep both fields', async () => {
      await fs.writeFile(claudeConfigPath(), JSON.stringify(serverCreated), 'utf-8');

      const [mark, ident] = await Promise.all([
        accountStorageService.ensureCliOnboardingComplete(),
        accountStorageService.writeCliIdentity({ accountUuid: 'uuid-a', emailAddress: 'a@example.com' }),
      ]);

      expect([mark, ident]).toEqual([true, true]);
      const config = JSON.parse(await fs.readFile(claudeConfigPath(), 'utf-8'));
      expect(config.hasCompletedOnboarding).toBe(true);
      expect(config.oauthAccount).toEqual({ accountUuid: 'uuid-a', emailAddress: 'a@example.com' });
    });
  });
});
