/**
 * Credential Owner Service (Story BS-17)
 *
 * Answers one question: **who actually owns the credential currently on disk?**
 *
 * Every engine process shares a single `~/.claude/.credentials.json`, so the ledger's idea of
 * "the active account" can drift from the token that is really there. Writing a credential back
 * into the slot the ledger *claims* is active is what destroys data: a rotated token from
 * account A lands in account B's slot and B's real token is gone for good. Every write path
 * therefore routes through this module instead of trusting `activeKey`.
 *
 * ## Evidence grades, not booleans
 *
 * A verdict carries the grade of the evidence behind it, because callers are allowed to do
 * different things with different grades:
 *
 *   `fingerprint` — a slot holds a byte-identical copy of the token. This proves POSSESSION,
 *                   not ownership. On a clean store the two coincide (the only slot holding
 *                   token T is T's owner), which is why it is a valid fast path. On an already
 *                   contaminated store they are opposites: the slot holding the live token IS
 *                   the contaminated one.
 *   `record`      — a slot carries a persisted {@link VerifiedOwner} for this fingerprint, i.e.
 *                   the frozen result of an earlier profile verification.
 *   `profile`     — the OAuth profile endpoint answered for this exact token (or a cached copy
 *                   of that same answer — same evidence, same authority).
 *
 * Only `profile` may CREATE a record or decide a login capture's slot key. Promoting a local
 * guess to a record would let a misattribution survive token rotation — the one thing that
 * naturally heals it.
 *
 * ## The chain runs by grade, not by "whichever hits first"
 *
 * Cached profile → record → fingerprint → profile lookup. Asking the fingerprint first looks
 * cheaper but is wrong in exactly the case this story exists for: after the owner's engine has
 * rotated its token, the ONLY slot still holding the live token is the contaminated one, and a
 * first-hit chain then confidently names it the owner — no duplicate, so no multi-match rule
 * saves us. Record and fingerprint both cost zero network and agree on a clean store, so
 * ordering by grade is free.
 *
 * A step that matches MORE than one slot is a failed step, never a coin flip: contamination is
 * by definition the same token in two places, and returning "the first one" would resolve it by
 * object key order. A multi-match on the record step also skips the fingerprint step outright —
 * resolving an ambiguity in strong evidence with weaker evidence reproduces the very error above.
 *
 * Token material never leaves this module: only 12-char fingerprints appear in logs (AC7).
 */

import { createHash } from 'node:crypto';
import type { AccountsStore } from '@hammoc/shared';
import { oauthRequestInit } from '../utils/anthropicOAuth.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('credentialOwnerService');

const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';

/**
 * How long a FAILED lookup is remembered. Success is cached forever (a token's owner cannot
 * change), but a failure is usually a throttle window or a blip and must not become sticky.
 */
const FAILURE_TTL_MS = 60_000;

/** Where a verdict's authority comes from — see the module header. */
export type OwnerSource = 'fingerprint' | 'record' | 'profile';

/** An ownership verdict about one credential. */
export interface Owner {
  /**
   * Owner email. Nullable: a `fingerprint`-grade verdict derived from a fallback-key slot
   * (`account:<hash>`, no email yet) genuinely has none.
   */
  email: string | null;
  /** Stable account id — only ever populated by a `profile` verdict. */
  accountUuid?: string;
  /**
   * The store key this verdict came FROM. Present for local grades (they are derived from a
   * slot, so the slot is already known) and absent for `profile` (which knows an identity, not
   * a slot — {@link resolveSlotForOwner} maps that). Callers must not re-derive it for local
   * grades: a fallback-key slot with no email and no identity cannot be found again.
   */
  slotKey?: string;
  source: OwnerSource;
}

/** Long-lived: fingerprint → profile verdict. A token's owner is immutable. */
const profileCache = new Map<string, Owner>();
/** Short-lived: fingerprint → epoch ms until which a failed lookup stays remembered. */
const failureCache = new Map<string, number>();
/** Concurrent lookups of the same fingerprint share one request. */
const inflight = new Map<string, Promise<Owner | null>>();

/** SHA-256 of the token, first 12 hex chars. The only token-derived value allowed in a log. */
export function fingerprint(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 12);
}

/** `v` when it is a non-empty string, else null — guards the `undefined === undefined` trap. */
function nonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * Drop the profile verdict cache and any in-flight lookups.
 *
 * TEST DETERMINISM ONLY — never call this from a production path. A token's owner cannot
 * change, so there is nothing to invalidate, and re-opening the lookup breaks the 429 budget.
 * It exists because this module is process-global: a verdict cached by one test case would
 * otherwise short-circuit the next one's chain (the cache is the FIRST step), turning
 * "the profile was called exactly once" assertions into execution-order lotteries.
 */
export function resetOwnerCache(): void {
  profileCache.clear();
  failureCache.clear();
  inflight.clear();
}

/** Slots whose stored `accessToken` fingerprints to `fp`. */
function slotsHoldingFingerprint(store: AccountsStore, fp: string): string[] {
  const hits: string[] = [];
  for (const [key, account] of Object.entries(store.accounts)) {
    const token = nonEmptyString(account.credential?.claudeAiOauth?.accessToken);
    if (token && fingerprint(token) === fp) hits.push(key);
  }
  return hits;
}

/** Slots carrying a persisted ownership record for `fp`. */
function slotsRecording(store: AccountsStore, fp: string): string[] {
  const hits: string[] = [];
  for (const [key, account] of Object.entries(store.accounts)) {
    if (account.verifiedOwner?.fingerprint === fp) hits.push(key);
  }
  return hits;
}

/**
 * Local-only entry (AC3). Runs the three zero-network steps in grade order and NEVER initiates
 * a request under any input. Returns null when no step reaches exactly one slot.
 */
export function resolveOwnerLocal(store: AccountsStore, token: string): Owner | null {
  const fp = fingerprint(token);

  // (d) A profile verdict already made about this exact token — same evidence as a fresh
  //     lookup, so it outranks everything below and is asked first.
  const cached = profileCache.get(fp);
  if (cached) return cached;

  // (b) A persisted verdict. Strong evidence, and it is what survives a token rotation.
  const recorded = slotsRecording(store, fp);
  if (recorded.length > 1) {
    // One fingerprint has one owner, so two slots claiming it is itself a contamination signal.
    // Falling through to the fingerprint step here would pick "the slot holding the token",
    // which in a contaminated store is the contaminated slot — the exact inversion this
    // ordering exists to prevent. Stop instead.
    log.warn(`ambiguous ownership records for fp=${fp}: ${recorded.length} slots claim it`);
    return null;
  }
  if (recorded.length === 1) {
    const slotKey = recorded[0];
    const record = store.accounts[slotKey].verifiedOwner!;
    return { email: record.email, accountUuid: record.accountUuid, slotKey, source: 'record' };
  }

  // (a) Byte-identical possession. Approximate, but on a clean store it is the right answer and
  //     it costs nothing — and by now the two stronger steps have provably failed.
  const holders = slotsHoldingFingerprint(store, fp);
  if (holders.length !== 1) return null;
  const slotKey = holders[0];
  return { email: store.accounts[slotKey].email, slotKey, source: 'fingerprint' };
}

/** One profile lookup, de-duplicated per fingerprint and cached by outcome. */
function fetchProfileOwner(token: string): Promise<Owner | null> {
  const fp = fingerprint(token);

  const joined = inflight.get(fp);
  if (joined) return joined;

  const failedUntil = failureCache.get(fp);
  if (failedUntil !== undefined && Date.now() < failedUntil) return Promise.resolve(null);

  const request = (async (): Promise<Owner | null> => {
    try {
      const response = await fetch(PROFILE_URL, oauthRequestInit(token));
      if (!response.ok) {
        log.warn(`profile lookup for fp=${fp} failed with status ${response.status}`);
        return null;
      }
      const body = await response.json() as {
        account?: { uuid?: unknown; email?: unknown };
        // Tolerate a flat shape too: the endpoint answers nested (`account.uuid` /
        // `account.email`, measured 2026-08-06) but a flat variant costs two lines to accept
        // and turns a silent misparse into a non-event.
        accountUuid?: unknown;
        email?: unknown;
      };
      const accountUuid = nonEmptyString(body?.account?.uuid) ?? nonEmptyString(body?.accountUuid);
      const email = nonEmptyString(body?.account?.email) ?? nonEmptyString(body?.email);
      if (!accountUuid && !email) {
        log.warn(`profile lookup for fp=${fp} returned no usable identity`);
        return null;
      }
      const owner: Owner = { email, ...(accountUuid ? { accountUuid } : {}), source: 'profile' };
      profileCache.set(fp, owner);
      failureCache.delete(fp);
      return owner;
    } catch (err) {
      log.warn(`profile lookup for fp=${fp} failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  })();

  const tracked = request
    .then((owner) => {
      if (!owner) failureCache.set(fp, Date.now() + FAILURE_TTL_MS);
      return owner;
    })
    .finally(() => {
      if (inflight.get(fp) === tracked) inflight.delete(fp);
    });
  inflight.set(fp, tracked);
  return tracked;
}

/**
 * Network-permitted entry (AC3): local first, one profile lookup only when local is undecided.
 * Reserved for the switch path (including the pre-login re-snapshot) and the login capture —
 * the two places that WRITE a credential into a slot — plus the in-app login's completion check
 * on the token that capture then saves (RU-06.1 v2 #16 — same token, so the verdict cached here
 * serves the capture without a second request). Callers on read paths must use
 * {@link resolveOwnerLocal}; the split is enforced by these being different functions rather
 * than by an option, so a read path cannot acquire network access by passing a flag.
 */
export async function resolveOwner(store: AccountsStore, token: string): Promise<Owner | null> {
  return resolveOwnerLocal(store, token) ?? await fetchProfileOwner(token);
}

/**
 * Startup-verification entry (AC3) — skips the local chain and forces one profile lookup.
 *
 * This is deliberately NOT "local with a network fallback". In the failure mode this story
 * targets, the local chain SUCCEEDS and is wrong: the only slot holding the live token is the
 * contaminated one, so a local-first check would compare that slot against itself and its
 * "is the holder the owner?" test would be false forever — the whole detector silently does
 * nothing. Reserved for the startup integrity check (once per process); calling it anywhere
 * else breaks the request budget.
 *
 * Returns null when the lookup fails. Shrinking back to a local verdict is the caller's call,
 * not this function's — folding a fallback in here would hide the very property (skips local)
 * that justifies its existence.
 */
export async function resolveOwnerByProfile(token: string): Promise<Owner | null> {
  return fetchProfileOwner(token);
}

/**
 * Map a `profile`-grade verdict onto a store key: `verifiedOwner.accountUuid` → the CLI
 * identity cache's `accountUuid` → the email key → null.
 *
 * FOR `profile` VERDICTS ONLY. Local grades already carry their {@link Owner.slotKey}; running
 * them through here would throw away a slot that was just matched byte-for-byte and cannot be
 * found again (a legacy fallback-key slot has neither an email nor an identity block), which
 * silently disables that account's `activeKey` correction.
 *
 * The chain deliberately has no fingerprint step. "The slot holding this token" is exactly the
 * contaminated slot on a contaminated store, so adding one would inverse both the marking rule
 * and the `activeKey` priority. That includes a fingerprint step wearing a key lookup's
 * clothes: the fallback key is `account:` + the first 8 chars of the same hash, so building it
 * from a fingerprint is a fingerprint lookup by another name (and a stale one — the key is
 * derived from the token the slot was CREATED with, which a rotation has since replaced).
 *
 * Returning null means "this owner is not in the store" — a real state (an external
 * `claude /login`), and the caller must then mark and correct nothing rather than guess.
 */
export function resolveSlotForOwner(store: AccountsStore, owner: Owner): string | null {
  const uuid = nonEmptyString(owner.accountUuid);
  if (uuid) {
    for (const [key, account] of Object.entries(store.accounts)) {
      if (nonEmptyString(account.verifiedOwner?.accountUuid) === uuid) return key;
    }
    for (const [key, account] of Object.entries(store.accounts)) {
      // `identity` is an opaque record, so both sides have to be proven non-empty strings
      // first — otherwise every identity-less slot matches on `undefined === undefined`.
      if (nonEmptyString(account.identity?.accountUuid) === uuid) return key;
    }
  }
  const email = nonEmptyString(owner.email);
  if (email && store.accounts[email]) return email;
  return null;
}
