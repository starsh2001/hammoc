/**
 * Story BS-17: credentialOwnerService unit tests.
 *
 * The verdict window is where this story's protections are decided, so most of these cases
 * exist because the WRONG implementation is silent — it produces a confident answer, no
 * exception, and every store-level assertion still passes. In particular:
 *
 *  - a chain that returns "the first step that matched" instead of "the strongest evidence"
 *    names the contaminated slot in the exact shape of the real incident;
 *  - a chain that resolves a multi-match by object key order does the same on a store where
 *    two slots hold byte-identical tokens — and no store assertion can tell the two apart;
 *  - a startup check that only consults the network when the local chain is undecided never
 *    consults it at all in that same shape, and its detector silently does nothing.
 *
 * Fixtures are plain store objects: this module touches no filesystem.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { AccountsStore, StoredAccount, ClaudeOAuthCredential } from '@hammoc/shared';
import {
  fingerprint,
  resolveOwnerLocal,
  resolveOwner,
  resolveOwnerByProfile,
  resolveSlotForOwner,
  resetOwnerCache,
} from '../credentialOwnerService.js';

const credentialFor = (token: string): ClaudeOAuthCredential => ({
  claudeAiOauth: { accessToken: token, refreshToken: `${token}-refresh`, subscriptionType: 'max' },
});

function slot(token: string, overrides: Partial<StoredAccount> = {}): StoredAccount {
  return {
    email: null,
    tier: 'max',
    credential: credentialFor(token),
    lastUsedAt: 1,
    ...overrides,
  };
}

function storeOf(accounts: Record<string, StoredAccount>, activeKey: string | null = null): AccountsStore {
  return { activeKey, accounts };
}

/** The profile endpoint's real shape (measured 2026-08-06): identity lives under `account`. */
function profileResponse(uuid: string, email: string): Response {
  return new Response(
    JSON.stringify({
      account: { uuid, email, full_name: 'Test User', has_claude_max: true },
      organization: { uuid: `org-${uuid}`, name: `${email}'s Organization` },
      application: { uuid: 'app', name: 'Claude Code', slug: 'claude-code' },
    }),
    { status: 200 },
  );
}

describe('credentialOwnerService', () => {
  beforeEach(() => {
    // The verdict cache is module-global and success entries never expire, so a verdict warmed
    // by an earlier case would answer the next one from the FIRST link of the chain — turning
    // every "the profile was called exactly once" assertion into an execution-order lottery.
    resetOwnerCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetOwnerCache();
  });

  it('fingerprints deterministically and distinguishably', () => {
    expect(fingerprint('token-a')).toBe(fingerprint('token-a'));
    expect(fingerprint('token-a')).not.toBe(fingerprint('token-b'));
    expect(fingerprint('token-a')).toMatch(/^[0-9a-f]{12}$/);
  });

  it('never initiates a request from the local-only entry (AC3)', async () => {
    // The 429 budget is enforced by API SHAPE, not by discipline: the read paths physically
    // cannot reach the network because they call a different function.
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const store = storeOf({
      'a@example.com': slot('tok-a', { email: 'a@example.com' }),
      'b@example.com': slot('tok-b', { email: 'b@example.com' }),
    });

    expect(resolveOwnerLocal(store, 'tok-a')?.slotKey).toBe('a@example.com');
    expect(resolveOwnerLocal(store, 'unknown-token')).toBeNull();   // undecided — still no request
    expect(resolveOwnerLocal(storeOf({}), 'tok-a')).toBeNull();     // empty store — still no request
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('labels each verdict with the grade of the evidence behind it', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(profileResponse('uuid-p', 'p@example.com'));
    const store = storeOf({
      'holder@example.com': slot('tok-held', { email: 'holder@example.com' }),
      'recorded@example.com': slot('tok-other', {
        email: 'recorded@example.com',
        verifiedOwner: {
          email: 'recorded@example.com',
          accountUuid: 'uuid-r',
          fingerprint: fingerprint('tok-recorded'),
          verifiedAt: 1,
        },
      }),
    });

    expect(resolveOwnerLocal(store, 'tok-held')).toMatchObject({
      source: 'fingerprint',
      slotKey: 'holder@example.com',
    });
    expect(resolveOwnerLocal(store, 'tok-recorded')).toMatchObject({
      source: 'record',
      slotKey: 'recorded@example.com',
      accountUuid: 'uuid-r',
    });

    const viaProfile = await resolveOwner(store, 'tok-unknown');
    expect(viaProfile).toMatchObject({ source: 'profile', accountUuid: 'uuid-p', email: 'p@example.com' });
    // A profile verdict knows an identity, not a slot — mapping is a separate step.
    expect(viaProfile?.slotKey).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('merges concurrent lookups of the same fingerprint into one request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(profileResponse('uuid-p', 'p@example.com'));
    const store = storeOf({});

    const [first, second] = await Promise.all([
      resolveOwner(store, 'tok-x'),
      resolveOwner(store, 'tok-x'),
    ]);

    expect(first).toMatchObject({ accountUuid: 'uuid-p' });
    expect(second).toMatchObject({ accountUuid: 'uuid-p' });
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('remembers a success permanently but a failure only briefly', async () => {
    vi.useFakeTimers();
    try {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockImplementation(() => Promise.resolve(new Response('nope', { status: 429 })));
      const store = storeOf({});

      expect(await resolveOwner(store, 'tok-y')).toBeNull();
      expect(await resolveOwner(store, 'tok-y')).toBeNull();
      // The second call was answered from the failure memo — a throttle window must not be
      // re-provoked once per caller.
      expect(fetchSpy).toHaveBeenCalledOnce();

      // …but it is short-lived: once it lapses the lookup is retried, unlike a success (which
      // is kept forever, because a token's owner cannot change).
      vi.setSystemTime(Date.now() + 61_000);
      fetchSpy.mockImplementation(() => Promise.resolve(profileResponse('uuid-y', 'y@example.com')));
      expect(await resolveOwner(store, 'tok-y')).toMatchObject({ accountUuid: 'uuid-y' });
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // The success now short-circuits every later read, with no expiry to wait out.
      expect(await resolveOwner(store, 'tok-y')).toMatchObject({ accountUuid: 'uuid-y' });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('multiple matches are a failed step, never a coin flip', () => {
    const contaminated = (extra: Partial<StoredAccount> = {}) => storeOf({
      'owner@example.com': slot('tok-shared', { email: 'owner@example.com', ...extra }),
      'victim@example.com': slot('tok-shared', { email: 'victim@example.com' }),
    });

    it('returns null when two slots hold the same token and nothing says who owns it', () => {
      // Both slots match byte-for-byte, so "the first hit" would be decided by object key
      // order. No store-level assertion could catch that: the two credentials are identical,
      // so writing to either produces the same bytes.
      expect(resolveOwnerLocal(contaminated(), 'tok-shared')).toBeNull();
    });

    it('resolves to the slot carrying the record when exactly one does', () => {
      // An implementation that treats "more than one fingerprint match" as an unconditional
      // null — instead of trying the stronger evidence first — fails here.
      const store = contaminated({
        verifiedOwner: {
          email: 'owner@example.com',
          accountUuid: 'uuid-owner',
          fingerprint: fingerprint('tok-shared'),
          verifiedAt: 1,
        },
      });
      expect(resolveOwnerLocal(store, 'tok-shared')).toMatchObject({
        source: 'record',
        slotKey: 'owner@example.com',
      });
    });

    it('stops instead of falling through to the fingerprint when two records claim one token', () => {
      // Weak evidence must not disambiguate strong evidence: the fingerprint step would pick
      // "the slot holding the token", which on a contaminated store is the contaminated slot.
      const fp = fingerprint('tok-shared');
      const store = storeOf({
        'one@example.com': slot('tok-shared', {
          email: 'one@example.com',
          verifiedOwner: { email: 'one@example.com', accountUuid: 'uuid-1', fingerprint: fp, verifiedAt: 1 },
        }),
        'two@example.com': slot('tok-other', {
          email: 'two@example.com',
          verifiedOwner: { email: 'two@example.com', accountUuid: 'uuid-2', fingerprint: fp, verifiedAt: 1 },
        }),
      });
      expect(resolveOwnerLocal(store, 'tok-shared')).toBeNull();
    });
  });

  describe('the real-incident shape: a single fingerprint match on the WRONG slot', () => {
    // Live token T. Slot B holds T and is the contaminated one; slot A is the true owner but
    // its engine already rotated, so A holds a different token and only its RECORD still points
    // at T. There is no duplicate here — the multi-match rule never fires — so this fixture is
    // the only thing that can observe the chain's ordering.
    const incidentStore = (ownerExtras: Partial<StoredAccount> = {}) => storeOf({
      'a@example.com': slot('tok-rotated', { email: 'a@example.com', ...ownerExtras }),
      'b@example.com': slot('tok-live', { email: 'b@example.com' }),
    }, 'b@example.com');

    const withRecord = () => incidentStore({
      verifiedOwner: {
        email: 'a@example.com',
        accountUuid: 'uuid-a',
        fingerprint: fingerprint('tok-live'),
        verifiedAt: 1,
      },
    });

    it('lets the record win over the fingerprint', () => {
      const verdict = resolveOwnerLocal(withRecord(), 'tok-live');
      expect(verdict).toMatchObject({ source: 'record', slotKey: 'a@example.com' });
      // A chain that asks the fingerprint first answers `b@example.com` / 'fingerprint' here —
      // confidently, with no duplicate and no error.
    });

    it('lets a cached profile verdict win over the fingerprint too', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValue(profileResponse('uuid-a', 'a@example.com'));
      const store = incidentStore(); // no record — the cache is the only strong evidence

      await resolveOwnerByProfile('tok-live');   // warms the verdict cache
      const verdict = resolveOwnerLocal(store, 'tok-live');

      expect(verdict).toMatchObject({ source: 'profile', accountUuid: 'uuid-a' });
      expect(fetchSpy).toHaveBeenCalledOnce(); // the second read was free
      // Consulting the cache AFTER the fingerprint step answers `b@example.com` instead, and
      // the verdict the startup check paid for is never read again.
    });

    it('forces a profile lookup from the startup entry even though the local chain succeeds', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValue(profileResponse('uuid-a', 'a@example.com'));
      const store = incidentStore(); // no record, no cache

      // Local evidence is *available* here — and wrong. A "local first, network as fallback"
      // implementation never sends the request, so the startup detector compares the slot it
      // just picked against itself and can never find a discrepancy.
      expect(resolveOwnerLocal(store, 'tok-live')).toMatchObject({ source: 'fingerprint', slotKey: 'b@example.com' });

      const verdict = await resolveOwnerByProfile('tok-live');
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(verdict).toMatchObject({ source: 'profile', accountUuid: 'uuid-a' });
    });
  });

  describe('mapping a profile verdict onto a slot', () => {
    it('finds a fallback-key slot by accountUuid when the email key cannot', () => {
      // Synthetic state (today's code only attaches an identity to slots that already have an
      // email), kept as the guard for the defensive branch: an email-key-only lookup returns
      // null here and the caller then concludes "this owner is not in the store" — switching
      // that account's protections off entirely, silently.
      const store = storeOf({
        'account:deadbeef': slot('tok-f', { email: null, identity: { accountUuid: 'uuid-f', emailAddress: 'f@example.com' } }),
        'other@example.com': slot('tok-o', { email: 'other@example.com' }),
      });
      expect(resolveSlotForOwner(store, { email: 'f@example.com', accountUuid: 'uuid-f', source: 'profile' }))
        .toBe('account:deadbeef');
    });

    it('returns null for a legacy fallback slot — while the local verdict still names it', () => {
      // This is what a real fallback slot looks like: no email, no identity, no record. It
      // cannot be mapped from an identity, and that is the correct answer (guessing by
      // fingerprint would promote a contaminated slot). The point of the pair below is that
      // losing the mapping must NOT lose the slot: the local verdict knows it directly.
      const store = storeOf({
        'account:beefbeef': slot('tok-p'),
        'q@example.com': slot('tok-q', { email: 'q@example.com' }),
      }, 'q@example.com');

      expect(resolveSlotForOwner(store, { email: 'p@example.com', accountUuid: 'uuid-p', source: 'profile' }))
        .toBeNull();
      expect(resolveOwnerLocal(store, 'tok-p')).toMatchObject({
        source: 'fingerprint',
        slotKey: 'account:beefbeef',
      });
    });

    it('does not treat two identity-less slots as a match on undefined', () => {
      // `identity` is an opaque record, so `identity.accountUuid` is `unknown` on both sides and
      // `undefined === undefined` would match every slot that has no identity at all.
      const store = storeOf({
        'x@example.com': slot('tok-x', { email: 'x@example.com' }),
        'y@example.com': slot('tok-y', { email: 'y@example.com' }),
      });
      expect(resolveSlotForOwner(store, { email: 'z@example.com', source: 'profile' })).toBeNull();
    });
  });
});
