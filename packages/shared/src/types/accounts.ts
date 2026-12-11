/**
 * Multi-Account Management types (Story BS-8)
 *
 * Hammoc stores the OAuth credentials produced by each Claude Code login in
 * `~/.hammoc/accounts.json` so a user can keep several Claude accounts and switch
 * between them. Switching overwrites the single-account `~/.claude/.credentials.json`
 * the CLI binary reads (it has no `--profile` flag — see Story BS-8 Dev Notes).
 *
 * The credential token material (`accessToken` / `refreshToken`) lives ONLY in the
 * server-side {@link StoredAccount.credential} block. It is never serialized into an
 * API response or a WebSocket payload — those carry the token-free {@link AccountSummary}.
 */

import type { AccountInfoResponse } from './sdk.js';

/**
 * The `claudeAiOauth` block from `~/.claude/.credentials.json`, captured verbatim.
 * Shape verified against the live file (BS-8 Dev Notes › Credential File Structure):
 * `expiresAt` is epoch milliseconds (a number, not an ISO string / JWT), and
 * `subscriptionType` (the account tier) lives inside this block. `email` does NOT —
 * it only comes from accountInfoService, hence the fallback key (AC1a).
 */
export interface ClaudeOAuthCredential {
  claudeAiOauth: {
    accessToken: string;
    refreshToken?: string;
    /** Epoch milliseconds. Expiry check = `expiresAt < Date.now()`. */
    expiresAt?: number;
    /**
     * Epoch milliseconds at which the REFRESH token itself dies — the hard wall no silent
     * refresh can cross. The token endpoint restates it (`refresh_token_expires_in`) on every
     * grant, and the engine recomputes it on each refresh. Once it passes, the next access-token
     * boundary ends every live turn with "OAuth session expired and could not be refreshed" and
     * only a real login recovers, so this is the value a re-login prompt must be driven from.
     */
    refreshTokenExpiresAt?: number;
    scopes?: string[];
    /** OAuth client the grant belongs to; echoed back on refresh so the chain stays bound to it. */
    clientId?: string;
    /** Account tier, e.g. "max" / "pro" / "team". Read directly here (no SDK needed). */
    subscriptionType?: string;
    rateLimitTier?: string;
    [key: string]: unknown;
  };
}

/**
 * A profile-verified ownership verdict for one credential, persisted on the slot that owns it
 * (Story BS-17 AC2). Only a `/api/oauth/profile` lookup may produce this: a local fingerprint
 * match proves the slot HOLDS a copy of that token, not that it OWNS it — and on an already
 * contaminated store those two are opposites, so recording a local guess here would freeze a
 * misattribution in place (token rotation, the one natural cure, would stop clearing it).
 * `accountUuid` comes only from the profile response, which makes that rule self-enforcing.
 */
export interface VerifiedOwner {
  /** Owner email as reported by the profile endpoint (null when it reports none). */
  email: string | null;
  /** Stable account identifier from the profile response (`account.uuid`). */
  accountUuid: string;
  /** SHA-256 (first 12 hex chars) of the `accessToken` this verdict was made about. */
  fingerprint: string;
  /** Epoch ms of the verification. */
  verifiedAt: number;
}

/**
 * A stored account entry in `~/.hammoc/accounts.json`.
 * The {@link credential} field is server-side only — see the file header.
 */
export interface StoredAccount {
  /** Account email, or null when accountInfoService could not supply one (AC1a). */
  email: string | null;
  /** Subscription tier read from `credential.claudeAiOauth.subscriptionType`. */
  tier: string | null;
  /** The captured `claudeAiOauth` block (tokens — never sent to clients). */
  credential: ClaudeOAuthCredential;
  /** Epoch ms of the last capture / activation of this account. */
  lastUsedAt: number;
  /** True when keyed by the `account:<hash>` fallback and the email needs back-fill (AC1a). */
  needsEmailBackfill?: boolean;
  /**
   * The CLI's cached identity block (`oauthAccount` from `~/.claude.json`), captured verbatim
   * when it verifiably belongs to this account (its `emailAddress` matches {@link email}).
   * The CLI reports "who is logged in" from that on-disk cache — NOT from the credential
   * file — so a switch must write this back alongside the credential, or every identity
   * readout keeps showing the previously logged-in account. Server-side only, like
   * {@link credential}. Absent for accounts captured before this field existed; the switch
   * then drops the stale cache and the CLI re-derives it from the live token.
   */
  identity?: Record<string, unknown>;
  /**
   * The last profile-verified ownership verdict for this slot's credential (BS-17 AC2).
   * Optional: its absence means "never verified", which is what every pre-BS-17 store looks
   * like — downgrade-safe by construction.
   */
  verifiedOwner?: VerifiedOwner;
  /**
   * Set when the integrity check concluded this slot holds a credential it does not own
   * (BS-17 AC14). Switching to a suspect slot is refused server-side; the flag is never
   * cleared by the check itself — a re-login replaces the whole entry, which is the one
   * intended recovery path. Optional for the same downgrade-safety reason as above.
   */
  credentialSuspect?: true;
}

/**
 * On-disk shape of `~/.hammoc/accounts.json`.
 * `activeKey` mirrors which credential is currently written to `~/.claude/.credentials.json`.
 */
export interface AccountsStore {
  /** Store key (email or `account:<hash>` fallback) of the active account, or null. */
  activeKey: string | null;
  /** Stored accounts keyed by email or the `account:<hash>` fallback. */
  accounts: Record<string, StoredAccount>;
}

/**
 * Token-free public view of a stored account for API + WebSocket payloads (AC14, AC15).
 * Exposes only the store key, email, tier, and bookkeeping flags — never tokens.
 */
export interface AccountSummary {
  /** Store key: the account email, or the `account:<hash>` fallback (AC1a). */
  key: string;
  email: string | null;
  tier: string | null;
  /** True when this is the currently active account. */
  active: boolean;
  lastUsedAt: number;
  needsEmailBackfill?: boolean;
  /**
   * True when the integrity check marked this slot as holding a credential it does not own
   * (BS-17 AC15). This is the ONLY channel the contamination signal reaches a client on —
   * still token-free, like every other field here.
   */
  credentialSuspect?: true;
}

/**
 * The ledger's active slot disagrees with the slot that actually OWNS the credential on
 * disk, AND the integrity check could not persist its correction (Story BS-18 AC5/AC13).
 *
 * Both sides carry a store KEY as well as an email because an owner email can legitimately
 * be null: a slot created before any email resolved is keyed `account:<hash>`, and that is
 * exactly the slot the fingerprint verdict exists for — rendering the email alone would
 * leave the banner blank in the one case the verdict succeeds. Token-free like every other
 * client-facing account payload; fingerprints stay in the server log.
 */
export interface AccountDriftEvent {
  /** Store key of the slot that owns the live credential. */
  actualKey: string;
  /** That slot's email, or null (a fallback-key slot genuinely has none). */
  actualEmail: string | null;
  /** The ledger's active key as it stood BEFORE the correction was applied. */
  ledgerKey: string | null;
  /** That slot's email as it stood before the correction, or null. */
  ledgerEmail: string | null;
}

/** GET /api/accounts response — token-free account list + active marker. */
export interface AccountListResponse {
  accounts: AccountSummary[];
  activeKey: string | null;
  /**
   * Unpersisted ledger drift, when the last integrity check concluded there is some
   * (BS-18 AC13d). Optional on the wire, AUTHORITATIVE in meaning: every list read carries
   * the current conclusion, so its ABSENCE means "no drift" and must clear a shown banner.
   * Absent for an older server, which downgrades to today's behaviour (no banner).
   */
  drift?: AccountDriftEvent;
}

/** POST /api/accounts/switch request — `key` is the store key (email or fallback). */
export interface AccountSwitchRequest {
  key: string;
  /**
   * The user has seen how many resident engines this switch tears down and accepted it
   * (BS-18 AC9/AC10). Without it the server refuses with `409 ACCOUNT_ENGINES_ALIVE` and NO
   * side effects, so the confirmation cannot be skipped by an older client — a refusal is
   * the safe direction, a silent drift is not.
   */
  confirmEngineTeardown?: boolean;
}

/** POST /api/accounts/switch response. */
export interface AccountSwitchResponse {
  success: boolean;
  activeKey: string | null;
  /**
   * True when the switched-to credential is already past `expiresAt` (AC12). The switch
   * still completes; the client should offer the BS-7 re-login flow for this account.
   * Phase 1 performs NO custom OAuth refresh call (BS-8 Dev Notes › Token Refresh).
   */
  reauthRequired: boolean;
  accounts: AccountSummary[];
  /** Refreshed account info for the now-active credential (null when the bootstrap fetch fails). */
  accountInfo?: AccountInfoResponse | null;
  /**
   * Resident engines the post-switch recycle could NOT reclaim because a turn was in flight
   * (BS-18 AC11). Those keep the PREVIOUS account's token in memory, which is where drift is
   * born — so the count is reported instead of only logged. Counted at recycle time, so it
   * can legitimately differ from the number the confirmation modal predicted.
   */
  busyEngines?: number;
}

/**
 * Which way an in-app Claude login failed (`auth:error.reason`): the client picks its translated
 * guidance from this rather than showing the server's English diagnostic.
 */
export type ClaudeLoginErrorReason =
  | 'start-failed'   // the login PTY could not be spawned
  | 'exited-early'   // the CLI exited before the login completed
  | 'timeout'        // no completion within the session's time limit
  | 'input-failed'   // writing the method / code / `/login` to the PTY failed
  | 'trust-prompt'   // the folder trust question could not be answered
  | 'login-rejected' // the CLI printed a failure line (e.g. "OAuth error: …")
  | 'unexpected-screen' // an engine-driven step never reached its expected screen (e.g. the first-run theme picker)
  | 'empty-code';    // the submitted auth code was empty after cleaning

/** Which way an in-app Codex login failed (`codex-auth:error.reason`). */
export type CodexLoginErrorReason =
  | 'binary-missing' // no Codex CLI binary on the server
  | 'start-failed'   // spawning `codex login` failed
  | 'exited'         // `codex login` exited non-zero
  | 'timeout';       // no completion within the session's time limit

/** WebSocket `account:switched` payload — token-free (AC15). */
export interface AccountSwitchedEvent {
  key: string;
  email: string | null;
  tier: string | null;
}

/** WebSocket `account:removed` payload — token-free. */
export interface AccountRemovedEvent {
  key: string;
}
