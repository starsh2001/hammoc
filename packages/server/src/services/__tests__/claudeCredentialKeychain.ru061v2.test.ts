/**
 * RU-06.1 v2 #5 — a macOS Claude Code login keeps its OAuth credential in the login keychain and
 * no `~/.claude/.credentials.json`. Every reader looked only for the file, so such a user was
 * "not logged in": chat sends were refused, usage/deadlines read nothing, a switch wrote a file
 * the CLI never reads and a logout left the keychain credential behind.
 *
 * The platform is faked as darwin and `security` is replaced by an in-memory keychain that
 * answers the exact argv the CLI itself uses (static extraction of the bundled CLI). The real
 * home directory is never touched (os.homedir is redirected to a temp dir). Not a real Mac —
 * these pin the wiring and the fail-safe fallbacks, not Apple's `security` behaviour.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import type { AccountsStore, ClaudeOAuthCredential, StoredAccount } from '@hammoc/shared';

type SpawnSyncResult = { status: number | null; stdout: string; stderr: string; error?: Error };

const keychain = vi.hoisted(() => ({
  /** The stored generic-password value, or null when there is no item. */
  value: null as string | null,
  /** Overrides the next answers (fail-safe cases). */
  fault: null as null | 'throw' | 'exit-1' | 'timeout',
  calls: [] as string[][],
}));

const fakeSecurity = vi.hoisted(() => (cmd: string, args: string[], options?: { input?: string }): SpawnSyncResult => {
  if (cmd !== 'security') throw new Error(`unexpected spawnSync: ${cmd}`);
  keychain.calls.push(args);
  if (keychain.fault === 'throw') throw new Error('spawnSync security ENOENT');
  if (keychain.fault === 'exit-1') return { status: 1, stdout: '', stderr: 'locked' };
  if (keychain.fault === 'timeout') return { status: null, stdout: '', stderr: '', error: new Error('ETIMEDOUT') };
  const [verb] = args;
  if (verb === 'find-generic-password') {
    return keychain.value === null
      ? { status: 44, stdout: '', stderr: 'could not be found' }
      : { status: 0, stdout: `${keychain.value}\n`, stderr: '' };
  }
  if (verb === '-i') {
    // `security -i` reads a bounded line; the CLI only uses it up to 4032 characters.
    if ((options?.input ?? '').length > 4032) return { status: 1, stdout: '', stderr: 'line too long' };
    const match = /add-generic-password -U -a "([^"]+)" -s "([^"]+)" -X "([0-9a-f]+)"/.exec(options?.input ?? '');
    if (!match) return { status: 1, stdout: '', stderr: 'bad command' };
    keychain.value = Buffer.from(match[3], 'hex').toString('utf-8');
    return { status: 0, stdout: '', stderr: '' };
  }
  if (verb === 'add-generic-password') {
    const hex = args[args.indexOf('-X') + 1];
    if (!args.includes('-U') || !/^(?:[0-9a-f]{2})+$/.test(hex ?? '')) return { status: 1, stdout: '', stderr: 'bad args' };
    keychain.value = Buffer.from(hex, 'hex').toString('utf-8');
    return { status: 0, stdout: '', stderr: '' };
  }
  if (verb === 'delete-generic-password') {
    if (keychain.value === null) return { status: 44, stdout: '', stderr: 'could not be found' };
    keychain.value = null;
    return { status: 0, stdout: '', stderr: '' };
  }
  return { status: 1, stdout: '', stderr: 'unknown verb' };
});

// Both specifiers: the store imports `child_process`, the account service `node:child_process`
// (its icacls/chmod hardening spawn is answered with a clean exit).
const childProcessMock = vi.hoisted(() => ({
  spawnSync: (cmd: string, args: string[], options?: { input?: string }) => fakeSecurity(cmd, args, options),
  spawn: () => {
    const fake = {
      on(ev: string, cb: (a: unknown) => void) {
        if (ev === 'exit') queueMicrotask(() => cb(0));
        return fake;
      },
    };
    return fake;
  },
  execSync: () => '',
  exec: () => undefined,
}));
vi.mock('child_process', () => ({ ...childProcessMock, default: childProcessMock }));
vi.mock('node:child_process', () => ({ ...childProcessMock, default: childProcessMock }));

vi.mock('../../utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/logger.js')>();
  const quiet = () => {};
  return {
    ...actual,
    createLogger: (module: string) => ({ ...actual.createLogger(module), info: quiet, warn: quiet, debug: quiet }),
  };
});

import { CliService } from '../cliService.js';
import { deleteCredentials } from '../claudeLoginService.js';
import { rateLimitProbeService } from '../rateLimitProbeService.js';
import { accountStorageService } from '../accountStorageService.js';
import { resetOwnerCache } from '../credentialOwnerService.js';
import { resetClaudeCredentialStoreCache } from '../../utils/claudeCredentialStore.js';

function makeCredential(overrides: Partial<ClaudeOAuthCredential['claudeAiOauth']> = {}): ClaudeOAuthCredential {
  return {
    claudeAiOauth: {
      accessToken: 'sk-ant-oat01-keychain',
      refreshToken: 'sk-ant-ort01-keychain',
      expiresAt: Date.now() + 60 * 60 * 1000,
      refreshTokenExpiresAt: 1_900_000_000_000,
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

describe('RU-06.1 v2 #5 — macOS keychain credential', () => {
  let tmpHome: string;
  const realPlatform = process.platform;
  const credentialsPath = () => path.join(tmpHome, '.claude', '.credentials.json');
  const setPlatform = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value, configurable: true });

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'keychain-ru061-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    // No network in a unit test: an ownership lookup that slipped through would fail loudly.
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('no network in unit tests')));
    setPlatform('darwin');
    keychain.value = null;
    keychain.fault = null;
    keychain.calls = [];
    resetClaudeCredentialStoreCache();
    resetOwnerCache();
    rateLimitProbeService.invalidateTokenCache();
  });

  afterEach(async () => {
    setPlatform(realPlatform);
    vi.restoreAllMocks();
    resetClaudeCredentialStoreCache();
    resetOwnerCache();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('a keychain-only login counts as authenticated, so chat sends are not refused', async () => {
    keychain.value = JSON.stringify(makeCredential());
    const cli = new CliService();
    expect(existsSync(credentialsPath())).toBe(false);
    expect(await cli.checkAuthentication()).toBe(true);
    expect(await cli.checkAvailability()).toBe(true);
  });

  it('reads the session deadlines from the keychain credential', async () => {
    keychain.value = JSON.stringify(makeCredential({ refreshTokenExpiresAt: 1_900_000_000_000, expiresAt: 1_900_000_100_000 }));
    expect(await new CliService().readCredentialDeadlines()).toEqual({
      sessionExpiresAt: 1_900_000_000_000,
      accessTokenExpiresAt: 1_900_000_100_000,
    });
  });

  it('accepts the hex form `security -w` prints for a value with a newline in it', async () => {
    keychain.value = Buffer.from(JSON.stringify(makeCredential({ accessToken: 'tok-hex' }), null, 2), 'utf-8').toString('hex');
    expect((rateLimitProbeService as unknown as { readAccessToken(): string | null }).readAccessToken()).toBe('tok-hex');
  });

  it('the usage probe queries with the keychain token', () => {
    keychain.value = JSON.stringify(makeCredential({ accessToken: 'tok-usage' }));
    expect((rateLimitProbeService as unknown as { readAccessToken(): string | null }).readAccessToken()).toBe('tok-usage');
  });

  it('a switch replaces the KEYCHAIN credential and does not plant a file the CLI would not read', async () => {
    keychain.value = JSON.stringify(makeCredential({ accessToken: 'tok-a' }));
    const store: AccountsStore = {
      activeKey: 'a@example.com',
      accounts: {
        'a@example.com': slotFor('tok-a', { email: 'a@example.com' }),
        'b@example.com': slotFor('tok-b', { email: 'b@example.com' }),
      },
    };
    await fs.mkdir(path.join(tmpHome, '.hammoc'), { recursive: true });
    await fs.writeFile(path.join(tmpHome, '.hammoc', 'accounts.json'), JSON.stringify(store), 'utf-8');

    const result = await accountStorageService.switchAccount('b@example.com');

    expect(result.switched).toBe(true);
    expect(JSON.parse(keychain.value!).claudeAiOauth.accessToken).toBe('tok-b');
    expect(existsSync(credentialsPath())).toBe(false);
    // The secret travels on stdin (`security -i`), never on the argv.
    const writes = keychain.calls.filter((args) => args[0] === '-i');
    expect(writes).toHaveLength(1);
    expect(keychain.calls.flat().join(' ')).not.toContain('tok-b');
  });

  // verify5 new-1: a document carrying MCP OAuth tokens outgrows `security -i`'s line; the write
  // must switch to plain arguments as the CLI does, not fail (or truncate) the switch.
  it('a switch writes a credential document too long for `security -i` as plain arguments', async () => {
    keychain.value = JSON.stringify(makeCredential({ accessToken: 'tok-a' }));
    const big = {
      ...makeCredential({ accessToken: 'tok-b', refreshToken: 'refresh-tok-b' }),
      mcpOAuth: Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [`server-${i}`, { accessToken: `mcp-${i}-${'x'.repeat(200)}` }]),
      ),
    };
    const store: AccountsStore = {
      activeKey: 'a@example.com',
      accounts: {
        'a@example.com': slotFor('tok-a', { email: 'a@example.com' }),
        'b@example.com': { ...slotFor('tok-b', { email: 'b@example.com' }), credential: big as ClaudeOAuthCredential },
      },
    };
    await fs.mkdir(path.join(tmpHome, '.hammoc'), { recursive: true });
    await fs.writeFile(path.join(tmpHome, '.hammoc', 'accounts.json'), JSON.stringify(store), 'utf-8');

    const result = await accountStorageService.switchAccount('b@example.com');

    expect(result.switched).toBe(true);
    expect(JSON.parse(keychain.value!)).toEqual(big);
    expect(keychain.calls.filter((args) => args[0] === '-i')).toHaveLength(0);
    expect(keychain.calls.filter((args) => args[0] === 'add-generic-password')).toHaveLength(1);
    expect(existsSync(credentialsPath())).toBe(false);
  });

  it('logout removes the keychain credential, so the next check reads logged out', async () => {
    keychain.value = JSON.stringify(makeCredential());
    expect(deleteCredentials()).toBe(true);
    expect(keychain.value).toBeNull();
    expect(await new CliService().checkAuthentication()).toBe(false);
  });

  describe('fail-safe — a keychain problem reads exactly like the old file-only rule', () => {
    for (const fault of ['throw', 'exit-1', 'timeout'] as const) {
      it(`security ${fault} → not authenticated, no throw`, async () => {
        keychain.value = JSON.stringify(makeCredential());
        keychain.fault = fault;
        expect(await new CliService().checkAuthentication()).toBe(false);
      });
    }

    it('a `security` that cannot run does not turn a logout into a failure', () => {
      keychain.fault = 'throw';
      expect(deleteCredentials()).toBe(true);
    });

    it('a keychain value that is not a credential document is no credential', async () => {
      keychain.value = 'not json at all';
      expect(await new CliService().checkAuthentication()).toBe(false);
      keychain.value = JSON.stringify({ claudeAiOauth: { accessToken: '' } });
      resetClaudeCredentialStoreCache();
      expect(await new CliService().checkAuthentication()).toBe(false);
    });

    it('a credentials file wins and the keychain is never consulted', async () => {
      await fs.mkdir(path.dirname(credentialsPath()), { recursive: true });
      await fs.writeFile(credentialsPath(), JSON.stringify(makeCredential({ accessToken: 'tok-file' })), 'utf-8');
      keychain.value = JSON.stringify(makeCredential({ accessToken: 'tok-keychain' }));
      expect((rateLimitProbeService as unknown as { readAccessToken(): string | null }).readAccessToken()).toBe('tok-file');
      expect(keychain.calls.filter((args) => args[0] === 'find-generic-password')).toHaveLength(0);
    });

    it('off macOS the keychain does not exist', async () => {
      setPlatform('linux');
      keychain.value = JSON.stringify(makeCredential());
      expect(await new CliService().checkAuthentication()).toBe(false);
      expect(deleteCredentials()).toBe(true);
      expect(keychain.calls).toHaveLength(0);
    });
  });
});
