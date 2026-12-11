/**
 * accountInfoService reconciliation tests.
 *
 * What the displayed identity answers is "whose quota is being spent right now", so the owner
 * of the LIVE credential decides it (Story BS-18 AC1) and the ledger / CLI identity cache are
 * only consulted when ownership yields no email. That fallback still matters: the CLI answers
 * the bootstrap identity from its on-disk cache (`oauthAccount` in `~/.claude.json`), which can
 * lag an account switch (verified via SDK probe 2026-07-02), while an external `claude /login`
 * (email unknown to the store) must stay authoritative.
 *
 * The SDK is mocked at the module boundary; accountStorageService methods are spied so no real
 * filesystem is touched — and `os.homedir` is redirected to a temp dir so any path left
 * UNSPIED (the network-free assertion needs one) cannot reach the developer's real store.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import type { AccountsStore, AccountSummary, StoredAccount } from '@hammoc/shared';
import type { OwnerSlot } from '../accountStorageService.js';

const sdkHolder = vi.hoisted(() => ({ account: null as unknown }));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(() => ({
    initializationResult: async () => ({ account: sdkHolder.account }),
    return: async () => undefined,
  })),
}));

function summary(partial: Partial<AccountSummary> & { key: string }): AccountSummary {
  return {
    email: partial.key,
    tier: 'max',
    active: false,
    lastUsedAt: 0,
    ...partial,
  };
}

async function load(opts: {
  bootstrapAccount: unknown;
  summaries: AccountSummary[];
  hasCredential?: boolean;
  /**
   * The owner verdict for the live credential. Defaults to "unknown", which is what every
   * pre-BS-18 case assumed implicitly — the ledger-based fallback then decides, unchanged.
   * Pass `'real'` to leave the lookup unspied so the genuine local-only chain runs against the
   * temp home — which the caller must then SEED (see `seedOwnedCredential`), or the lookup
   * returns at its "no live token" line and never enters the code an unspied case exists to test.
   */
  ownerSlot?: OwnerSlot | null | 'real';
}) {
  vi.resetModules();
  sdkHolder.account = opts.bootstrapAccount;
  const { accountStorageService } = await import('../accountStorageService.js');
  vi.spyOn(accountStorageService, 'listAccounts').mockResolvedValue(opts.summaries);
  vi.spyOn(accountStorageService, 'hasActiveCredential').mockResolvedValue(opts.hasCredential ?? true);
  if (opts.ownerSlot !== 'real') {
    vi.spyOn(accountStorageService, 'getLiveCredentialOwnerSlot').mockResolvedValue(opts.ownerSlot ?? null);
  }
  const reassertSpy = vi
    .spyOn(accountStorageService, 'reassertActiveCliIdentity')
    .mockResolvedValue(undefined);
  const { accountInfoService } = await import('../accountInfoService.js');
  return { accountInfoService, reassertSpy };
}

/**
 * Lay down the two files the real (unspied) ownership chain reads: the live credential at
 * `~/.claude/.credentials.json` and the ledger at `~/.hammoc/accounts.json`, with `ownerKey`
 * holding a byte-identical copy of the live token so the fingerprint step names exactly one slot.
 *
 * Without this an unspied lookup is not "local-only", it is ABSENT: `getLiveCredentialOwnerSlot`
 * returns at its no-token check and the ownership code below it never runs, so a case asserting
 * "nothing reached the network" would pass for an implementation that reaches it constantly.
 */
async function seedOwnedCredential(home: string, opts: {
  token: string;
  ownerKey: string;
  /** The slot the ledger calls active — a DIFFERENT slot, holding a different token (the drift). */
  ledgerActiveKey: string;
}): Promise<void> {
  await fs.mkdir(path.join(home, '.claude'), { recursive: true });
  await fs.writeFile(
    path.join(home, '.claude', '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: opts.token } }),
    'utf-8',
  );

  const stored = (email: string, accessToken: string): StoredAccount => ({
    email,
    tier: 'max',
    credential: { claudeAiOauth: { accessToken } },
    lastUsedAt: 0,
  });
  const store: AccountsStore = {
    activeKey: opts.ledgerActiveKey,
    accounts: {
      [opts.ownerKey]: stored(opts.ownerKey, opts.token),
      [opts.ledgerActiveKey]: stored(opts.ledgerActiveKey, `${opts.token}-not-the-live-one`),
    },
  };
  await fs.mkdir(path.join(home, '.hammoc'), { recursive: true });
  await fs.writeFile(path.join(home, '.hammoc', 'accounts.json'), JSON.stringify(store), 'utf-8');
}

describe('accountInfoService.refresh reconciliation', () => {
  let tmpHome: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'acct-info-home-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('passes the bootstrap through when it matches the active store account', async () => {
    const { accountInfoService, reassertSpy } = await load({
      bootstrapAccount: { email: 'active@example.com', subscriptionType: 'Claude Max', apiProvider: 'firstParty' },
      summaries: [summary({ key: 'active@example.com', active: true })],
    });

    const account = await accountInfoService.refresh();
    expect(account?.email).toBe('active@example.com');
    expect(account?.subscriptionType).toBe('Claude Max');
    expect(reassertSpy).not.toHaveBeenCalled();
  });

  it('overrides a bootstrap identity that belongs to a DIFFERENT stored account (stale cache)', async () => {
    const { accountInfoService, reassertSpy } = await load({
      bootstrapAccount: { email: 'previous@example.com', subscriptionType: 'Claude Max', apiProvider: 'firstParty' },
      summaries: [
        summary({ key: 'previous@example.com', active: false }),
        summary({ key: 'active@example.com', active: true }),
      ],
    });

    const account = await accountInfoService.refresh();
    expect(account?.email).toBe('active@example.com');
    // subscriptionType is credential-derived (already the active account's) — kept as-is.
    expect(account?.subscriptionType).toBe('Claude Max');
    expect(reassertSpy).toHaveBeenCalled();
    // The reconciled identity is what lands in the cache consumed by GET /api/account.
    expect(accountInfoService.getCached().account?.email).toBe('active@example.com');
  });

  it('trusts the bootstrap for an email unknown to the store (external claude /login)', async () => {
    const { accountInfoService, reassertSpy } = await load({
      bootstrapAccount: { email: 'external@example.com', subscriptionType: 'Claude Pro', apiProvider: 'firstParty' },
      summaries: [summary({ key: 'active@example.com', active: true })],
    });

    const account = await accountInfoService.refresh();
    expect(account?.email).toBe('external@example.com');
    expect(reassertSpy).not.toHaveBeenCalled();
  });

  it('substitutes the active store identity for an email-less stub while a credential exists', async () => {
    // Bootstrap stubs without an email are normalized to null by bootstrapFetch; with an active
    // credential on disk this means "identity cache dropped/regenerating", not "logged out".
    const { accountInfoService } = await load({
      bootstrapAccount: { subscriptionType: 'Claude Max', apiProvider: 'firstParty' },
      summaries: [summary({ key: 'active@example.com', active: true, tier: 'max' })],
      hasCredential: true,
    });

    const account = await accountInfoService.refresh();
    expect(account?.email).toBe('active@example.com');
    expect(account?.subscriptionType).toBe('max'); // store tier fallback (stub was normalized away)
    expect(account?.apiProvider).toBe('firstParty');
  });

  it('stays null for an email-less stub with NO credential file (genuinely logged out)', async () => {
    const { accountInfoService } = await load({
      bootstrapAccount: { tokenSource: 'none', apiProvider: 'firstParty' },
      summaries: [summary({ key: 'active@example.com', active: true })],
      hasCredential: false,
    });

    const account = await accountInfoService.refresh();
    expect(account).toBeNull();
  });

  it('passes the bootstrap through when the store has no active account', async () => {
    const { accountInfoService } = await load({
      bootstrapAccount: { email: 'solo@example.com', subscriptionType: 'Claude Max', apiProvider: 'firstParty' },
      summaries: [],
    });

    const account = await accountInfoService.refresh();
    expect(account?.email).toBe('solo@example.com');
  });

  // ── Story BS-18: reality first, bookkeeping second ──

  it('shows the OWNER of the live credential, over both the bootstrap and the ledger (AC1/AC6)', async () => {
    // The ledger calls b@ active and the CLI cache still says c@, but the credential on disk
    // belongs to a@ — which is whose quota the usage bars are reading. The card must name a@,
    // or one screen would attribute usage to two different accounts at once.
    const { accountInfoService, reassertSpy } = await load({
      bootstrapAccount: { email: 'c@example.com', subscriptionType: 'Claude Max', apiProvider: 'firstParty' },
      summaries: [
        summary({ key: 'a@example.com', active: false, tier: 'pro' }),
        summary({ key: 'b@example.com', active: true, tier: 'max' }),
      ],
      ownerSlot: { key: 'a@example.com', email: 'a@example.com', source: 'record' },
    });

    const account = await accountInfoService.refresh();
    expect(account?.email).toBe('a@example.com');
    // The CLI identity cache is re-asserted so the next bootstrap stops contradicting this.
    expect(reassertSpy).toHaveBeenCalled();
    expect(accountInfoService.getCached().account?.email).toBe('a@example.com');
  });

  it('leaves an already-correct bootstrap untouched when it matches the owner', async () => {
    const { accountInfoService, reassertSpy } = await load({
      bootstrapAccount: { email: 'a@example.com', subscriptionType: 'Claude Max', apiProvider: 'firstParty' },
      summaries: [summary({ key: 'a@example.com', active: true })],
      ownerSlot: { key: 'a@example.com', email: 'a@example.com', source: 'fingerprint' },
    });

    const account = await accountInfoService.refresh();
    expect(account?.email).toBe('a@example.com');
    expect(account?.subscriptionType).toBe('Claude Max');
    expect(reassertSpy).not.toHaveBeenCalled();
  });

  it('falls back to the stale-cache rules when the owner verdict carries NO email (AC1/AC4)', async () => {
    // A slot created before any email resolved is keyed `account:<hash>` and genuinely has
    // none — and it is exactly the slot the fingerprint verdict identifies. "Ownership was
    // established" therefore does not imply "an email was obtained", and an implementation that
    // conflates the two blanks the card in the one case the verdict succeeds.
    const { accountInfoService } = await load({
      bootstrapAccount: { email: 'previous@example.com', subscriptionType: 'Claude Max', apiProvider: 'firstParty' },
      summaries: [
        summary({ key: 'previous@example.com', active: false }),
        summary({ key: 'active@example.com', active: true }),
      ],
      ownerSlot: { key: 'account:deadbeef', email: null, source: 'fingerprint' },
    });

    const account = await accountInfoService.refresh();
    // The pre-BS-18 rule decides — the card is neither blank...
    expect(account?.email).toBe('active@example.com');
    // ...nor filled with the store key. This value is not merely displayed: it is the input to
    // the ledger's email back-fill, which would stamp `account:<hash>` in as an email.
    expect(account?.email).not.toContain('account:');
  });

  it('initiates NO network call on the display path, however often it is refreshed (AC2)', async () => {
    // This path sits behind a user-triggered refresh button, and the OAuth surface answers a
    // small burst with a 429 plus a 300s stand-down — a lookup here would make ownership
    // permanently unresolvable, which kills the AC1 inversion AND freezes the drift detector at
    // `pending` forever. The owner lookup is left UNSPIED so the real local-only chain runs, and
    // the temp home is SEEDED so that chain actually reaches its verdict: an empty home stops
    // the lookup at its no-token check, which would leave this assertion guarding nothing.
    await seedOwnedCredential(tmpHome, {
      token: 'live-token-owned-by-a',
      ownerKey: 'a@example.com',
      ledgerActiveKey: 'b@example.com',
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { accountInfoService } = await load({
      // Deliberately three different answers: the bootstrap says c@, the ledger says b@, and only
      // the ownership chain can say a@. That is what makes the second assertion below able to
      // tell "ran and stayed local" from "never ran at all".
      bootstrapAccount: { email: 'c@example.com', subscriptionType: 'Claude Max', apiProvider: 'firstParty' },
      summaries: [
        summary({ key: 'a@example.com', active: false }),
        summary({ key: 'b@example.com', active: true }),
      ],
      ownerSlot: 'real',
    });

    await accountInfoService.refresh();
    await accountInfoService.refresh();
    const account = await accountInfoService.refresh();

    expect(fetchSpy).not.toHaveBeenCalled();
    // The lookup did produce a verdict — otherwise the fallback rules would leave the bootstrap's
    // c@ standing. Asserting this alongside the fetch count is what stops the case from going
    // hollow again if the fixture ever drifts: an unreachable lookup makes no network call either.
    expect(account?.email).toBe('a@example.com');
  });
});

describe('accountInfoService.refresh plan', () => {
  let tmpHome: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'acct-info-home-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  // Seen 2026-10-31: the engine reports a `max` credential's plan as "Claude Ultra", whose name
  // carries no "max", so Fable counted as credit-billed and left a Max plan's model list.
  it('is the plan the live credential records, not the name the engine reports it under', async () => {
    await fs.mkdir(path.join(tmpHome, '.claude'), { recursive: true });
    await fs.writeFile(
      path.join(tmpHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'live-token', subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' } }),
      'utf-8',
    );
    const { accountInfoService } = await load({
      bootstrapAccount: { email: 'active@example.com', subscriptionType: 'Claude Ultra', apiProvider: 'firstParty' },
      summaries: [summary({ key: 'active@example.com', active: true })],
    });

    const account = await accountInfoService.refresh();

    expect(account?.subscriptionType).toBe('max');
    expect(accountInfoService.getCached().account?.subscriptionType).toBe('max');
    const { isCreditOnlyModel } = await import('@hammoc/shared');
    expect(isCreditOnlyModel('claude-fable-5-2', account?.subscriptionType)).toBe(false);
  });

  it('keeps the engine\'s value when the credential records no plan', async () => {
    await fs.mkdir(path.join(tmpHome, '.claude'), { recursive: true });
    await fs.writeFile(path.join(tmpHome, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'live-token' } }), 'utf-8');
    const { accountInfoService } = await load({
      bootstrapAccount: { email: 'active@example.com', subscriptionType: 'Claude Max', apiProvider: 'firstParty' },
      summaries: [summary({ key: 'active@example.com', active: true })],
    });

    expect((await accountInfoService.refresh())?.subscriptionType).toBe('Claude Max');
  });

  // RU-06.1 v2 verify11 new-1: the credential's code says only `team` / `enterprise`; whether the
  // seat is Premium (Fable on the plan) is in the identity cache's `seatTier` alone.
  describe('team / enterprise seat', () => {
    const writeLive = async (token: string, code: string) => {
      await fs.mkdir(path.join(tmpHome, '.claude'), { recursive: true });
      await fs.writeFile(
        path.join(tmpHome, '.claude', '.credentials.json'),
        JSON.stringify({ claudeAiOauth: { accessToken: token, subscriptionType: code } }),
        'utf-8',
      );
    };
    const writeCliIdentity = (identity: Record<string, unknown>) =>
      fs.writeFile(path.join(tmpHome, '.claude.json'), JSON.stringify({ oauthAccount: identity }), 'utf-8');
    const bootstrap = { email: 'seat@example.com', subscriptionType: 'Claude Team', apiProvider: 'firstParty' };
    const summaries = [summary({ key: 'seat@example.com', active: true, tier: 'team' })];

    it('is Premium — Fable on the plan — when the account\'s identity cache records a premium seat', async () => {
      await writeLive('live-token', 'team');
      await writeCliIdentity({ emailAddress: 'seat@example.com', seatTier: 'team_tier_1' });
      const { accountInfoService } = await load({ bootstrapAccount: bootstrap, summaries });

      const account = await accountInfoService.refresh();

      expect(account?.subscriptionType).toBe('team premium');
      const { isCreditOnlyModel } = await import('@hammoc/shared');
      expect(isCreditOnlyModel('claude-fable-5-2', account?.subscriptionType)).toBe(false);
    });

    it('stays credit-billed for a standard seat or when no seat is known', async () => {
      await writeLive('live-token', 'team');
      await writeCliIdentity({ emailAddress: 'seat@example.com', seatTier: 'team_standard' });
      let loaded = await load({ bootstrapAccount: bootstrap, summaries });
      expect((await loaded.accountInfoService.refresh())?.subscriptionType).toBe('team standard');

      await fs.rm(path.join(tmpHome, '.claude.json'));
      loaded = await load({ bootstrapAccount: bootstrap, summaries });
      expect((await loaded.accountInfoService.refresh())?.subscriptionType).toBe('team');
    });

    it('ignores a cache that is another account\'s, and takes the seat captured into the owning slot', async () => {
      await writeLive('live-token', 'team');
      // A CLI child that outlived a switch wrote the previous account's (premium) identity back.
      await writeCliIdentity({ emailAddress: 'previous@example.com', seatTier: 'team_tier_1' });
      let loaded = await load({ bootstrapAccount: bootstrap, summaries });
      expect((await loaded.accountInfoService.refresh())?.subscriptionType).toBe('team');

      const store: AccountsStore = {
        activeKey: 'seat@example.com',
        accounts: {
          'seat@example.com': {
            email: 'seat@example.com',
            tier: 'team',
            credential: { claudeAiOauth: { accessToken: 'live-token', subscriptionType: 'team' } },
            lastUsedAt: 0,
            identity: { emailAddress: 'seat@example.com', organizationUuid: 'org-a', seatTier: 'team_tier_1' },
          },
        },
      };
      await fs.mkdir(path.join(tmpHome, '.hammoc'), { recursive: true });
      await fs.writeFile(path.join(tmpHome, '.hammoc', 'accounts.json'), JSON.stringify(store), 'utf-8');
      // Same email, another organization: still not this credential's identity.
      await writeCliIdentity({ emailAddress: 'seat@example.com', organizationUuid: 'org-b', seatTier: 'team_standard' });
      loaded = await load({ bootstrapAccount: bootstrap, summaries });
      expect((await loaded.accountInfoService.refresh())?.subscriptionType).toBe('team premium');
    });
  });
});
