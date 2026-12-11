/**
 * RU-06.1 v2 verify17 new-B (verdict #30) — a home whose credential arrived without the engine's
 * identity field (`oauthAccount` in `~/.claude.json`: only the credential file copied in, or a
 * terminal login while the server runs) got an email-less startup answer, cached as "no account".
 * The engine fills the field in on its first real turn, but nothing re-read the cache: the plan
 * stayed unknown (Fable hidden from a Max account) until a restart or a manual refresh.
 *
 * Now, while the cache holds no account, the service watches the credential and the engine
 * config (file stats only) and refreshes once the field carries an email it has not tried yet.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
vi.mock('../../utils/bundledBinaryModelSupport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/bundledBinaryModelSupport.js')>()),
  resolveBundledBinaryPath: () => '/bundled/claude',
}));

import { query } from '@anthropic-ai/claude-agent-sdk';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('accountInfoService — the engine writes its identity after the cache holds none (RU-06.1 v2 verify17 new-B)', () => {
  let tmpHome: string;
  let service: typeof import('../accountInfoService.js');
  /** What the engine's bootstrap answers: the identity field's email, or an email-less stub. */
  let engineAnswersWithIdentity = true;

  const configPath = () => path.join(tmpHome, '.claude.json');
  const writeCredential = async () => {
    await fs.mkdir(path.join(tmpHome, '.claude'), { recursive: true });
    await fs.writeFile(path.join(tmpHome, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok-a' } }));
  };
  const writeConfig = async (config: Record<string, unknown>) => {
    await fs.writeFile(configPath(), JSON.stringify(config));
  };
  /** Advance one watch period and let its async tick (file stats, reads, refresh) finish. */
  const tick = async () => {
    vi.advanceTimersByTime(service.IDENTITY_WATCH_INTERVAL_MS);
    await sleep(150);
  };

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'acctinfo-watch-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    engineAnswersWithIdentity = true;
    vi.mocked(query).mockReset();
    vi.mocked(query).mockImplementation((() => ({
      initializationResult: async () => {
        let identity: { emailAddress?: string } | undefined;
        try {
          identity = JSON.parse(await fs.readFile(configPath(), 'utf-8')).oauthAccount;
        } catch {
          identity = undefined;
        }
        const email = engineAnswersWithIdentity ? identity?.emailAddress : undefined;
        return { account: email ? { email, subscriptionType: 'Claude Max' } : { subscriptionType: 'Claude Max', apiProvider: 'firstParty' } };
      },
      return: async () => undefined,
    })) as unknown as typeof query);

    vi.resetModules();
    const storage = await import('../accountStorageService.js');
    vi.spyOn(storage.accountStorageService, 'listAccounts').mockResolvedValue([]);
    vi.spyOn(storage.accountStorageService, 'getLiveCredentialOwnerSlot').mockResolvedValue(null);
    vi.spyOn(storage.accountStorageService, 'getLiveCredentialPlan').mockResolvedValue(null);
    service = await import('../accountInfoService.js');
  });

  afterEach(async () => {
    service.accountInfoService.setActiveAccount({ email: 'stop@example.com' }); // stops a running watch
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('refreshes once and tells listeners when the engine fills the identity in', async () => {
    await writeCredential();
    await writeConfig({ numStartups: 1 }); // a credential without the identity field
    const { accountInfoService } = service;
    const updated = vi.fn();
    accountInfoService.onInfoUpdated(updated);

    await accountInfoService.initOnStartup();
    expect(accountInfoService.getCached().account).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);

    await tick(); // nothing written yet → no refresh
    expect(query).toHaveBeenCalledTimes(1);

    // The first real turn writes the identity.
    await writeConfig({ numStartups: 2, oauthAccount: { emailAddress: 'max@example.com', accountUuid: 'u-1' } });
    await tick();

    await vi.waitFor(() => expect(updated).toHaveBeenCalledTimes(1));
    expect(query).toHaveBeenCalledTimes(2);
    expect(accountInfoService.getCached().account?.email).toBe('max@example.com');

    // Filled → the watch is off: later writes cost nothing.
    await writeConfig({ numStartups: 3, oauthAccount: { emailAddress: 'max@example.com', accountUuid: 'u-1' } });
    await tick();
    expect(query).toHaveBeenCalledTimes(2);
    expect(updated).toHaveBeenCalledTimes(1);
  });

  it('asks nothing without a credential (after a logout)', async () => {
    await writeConfig({ oauthAccount: { emailAddress: 'max@example.com' } });
    const { accountInfoService } = service;
    await accountInfoService.initOnStartup();
    const startupCalls = vi.mocked(query).mock.calls.length;
    accountInfoService.clear();

    await tick();
    await writeConfig({ numStartups: 2, oauthAccount: { emailAddress: 'max@example.com' } });
    await tick();

    expect(query).toHaveBeenCalledTimes(startupCalls);
  });

  it('does not repeat a refresh for the same identity and credential when it still finds no account', async () => {
    await writeCredential();
    await writeConfig({ numStartups: 1 });
    engineAnswersWithIdentity = false; // the engine keeps answering without an email
    const { accountInfoService } = service;
    const updated = vi.fn();
    accountInfoService.onInfoUpdated(updated);
    await accountInfoService.initOnStartup();

    await writeConfig({ numStartups: 2, oauthAccount: { emailAddress: 'max@example.com' } });
    await tick();
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2));

    // The file keeps moving with the same identity (a refresh can rewrite it itself) → no loop.
    await writeConfig({ numStartups: 3, oauthAccount: { emailAddress: 'max@example.com' } });
    await tick();
    await writeConfig({ numStartups: 4, oauthAccount: { emailAddress: 'max@example.com' } });
    await tick();

    expect(query).toHaveBeenCalledTimes(2);
    expect(updated).not.toHaveBeenCalled();
    expect(accountInfoService.getCached().account).toBeNull();
  });

  it('does not watch outside a running server (no startup)', async () => {
    await writeCredential();
    await writeConfig({ oauthAccount: { emailAddress: 'max@example.com' } });
    service.accountInfoService.clear();

    await tick();

    expect(query).not.toHaveBeenCalled();
  });
});
