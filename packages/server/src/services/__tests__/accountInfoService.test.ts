/**
 * accountInfoService reconciliation tests.
 *
 * The CLI answers the bootstrap identity from its on-disk cache (`oauthAccount` in
 * `~/.claude.json`), which can lag an account switch (verified via SDK probe 2026-07-02).
 * `refresh()` therefore reconciles the bootstrap result against the multi-account store:
 * stale signatures are overridden with the active store identity (+ self-heal re-assert),
 * while an external `claude /login` (email unknown to the store) stays authoritative.
 *
 * The SDK is mocked at the module boundary; accountStorageService methods are spied so no
 * real filesystem is touched.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { AccountSummary } from '@hammoc/shared';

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
}) {
  vi.resetModules();
  sdkHolder.account = opts.bootstrapAccount;
  const { accountStorageService } = await import('../accountStorageService.js');
  vi.spyOn(accountStorageService, 'listAccounts').mockResolvedValue(opts.summaries);
  vi.spyOn(accountStorageService, 'hasActiveCredential').mockResolvedValue(opts.hasCredential ?? true);
  const reassertSpy = vi
    .spyOn(accountStorageService, 'reassertActiveCliIdentity')
    .mockResolvedValue(undefined);
  const { accountInfoService } = await import('../accountInfoService.js');
  return { accountInfoService, reassertSpy };
}

describe('accountInfoService.refresh reconciliation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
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
});
