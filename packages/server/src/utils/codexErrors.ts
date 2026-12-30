/**
 * Codex error envelope parser (Epic 41, Story 41.3 Task 5.5).
 *
 * Reuses the existing SDKError taxonomy (utils/errors.ts) so downstream error
 * emission and i18n stay uniform across providers — no parallel hierarchy.
 *
 * The Codex envelope is DOUBLE-ENCODED (41.1 [observed], codex-upstream-contract.md
 * "Error event envelope"): the `error.message` field is itself a JSON string
 * `{"detail":"…"}` wrapping the upstream HTTP body. Parse twice; fall back
 * gracefully when the inner parse fails. `willRetry:false` marks a terminal
 * error; auth-flavored details map to AUTHENTICATION_ERROR (AC4's mid-session
 * auth-expiry ⇒ domain-error path).
 */

import {
  SDKError,
  SDKErrorCode,
  RateLimitError,
  AuthenticationError,
  NetworkError,
  AbortedError,
} from './errors.js';

/** Shape of the `error` object inside a Codex `error` notification or JSON-RPC error. */
export interface CodexErrorEnvelope {
  /** Human-readable text — often itself a JSON string `{"detail":"…"}` (double-encoded). */
  message?: string;
  /** Coarse upstream discriminator (e.g. "other"). Vocabulary is open-ended. */
  codexErrorInfo?: unknown;
  additionalDetails?: unknown;
}

/** The upstream HTTP body's fields beyond its sentence — what the request named
 *  as wrong (`param`) and how (`code`), as in OpenAI's error body
 *  `{"error":{"message","type","param","code"}}`. */
export interface CodexUpstreamErrorFields {
  param?: string;
  code?: string;
  type?: string;
}

/**
 * Decode legacy `{"detail":"…"}` and current `{"error":{"message":"…"}}` HTTP bodies.
 * `text` is the original string when the inner parse fails or has no readable
 * message. [observed] 0.164.0 hands the model API's HTTP 400 body over verbatim
 * as the `error` notification's message, so the body's other fields arrive too
 * (RU-08 v2 #52).
 */
export function decodeCodexErrorBody(message: string): { text: string; upstream: CodexUpstreamErrorFields } {
  const trimmed = message.trim();
  if (!trimmed.startsWith('{')) return { text: message, upstream: {} };
  try {
    const inner = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof inner.detail === 'string' && inner.detail.length > 0) return { text: inner.detail, upstream: {} };
    const error = inner.error;
    if (error && typeof error === 'object') {
      const body = error as Record<string, unknown>;
      const upstream: CodexUpstreamErrorFields = {};
      for (const key of ['param', 'code', 'type'] as const) {
        if (typeof body[key] === 'string' && (body[key] as string).length > 0) upstream[key] = body[key] as string;
      }
      if (typeof body.message === 'string' && body.message.length > 0) return { text: body.message, upstream };
      return { text: message, upstream };
    }
    return { text: message, upstream: {} };
  } catch {
    return { text: message, upstream: {} };
  }
}

/** The readable sentence of a Codex error message — see {@link decodeCodexErrorBody}. */
export function decodeCodexErrorMessage(message: string): string {
  return decodeCodexErrorBody(message).text;
}

/**
 * An upstream request rejection (INVALID_REQUEST) that keeps the HTTP body's
 * fields, so the model-rejection check can tell which part of the request was
 * refused. The shown message stays the body's sentence alone.
 */
export class CodexInvalidRequestError extends SDKError {
  readonly upstream: CodexUpstreamErrorFields;

  constructor(message: string, upstream: CodexUpstreamErrorFields, originalError?: Error) {
    super(message, SDKErrorCode.INVALID_REQUEST, { originalError });
    this.upstream = upstream;
  }
}

/**
 * Model-rejection detector for the error-emission seam (websocket).
 * True for the account-level model rejection parseCodexError classifies as
 * INVALID_REQUEST (observed: "The 'gpt-5.3-codex' model is not supported when
 * using Codex with a ChatGPT account.") — the one failure a user can fix
 * themselves by picking a supported model, so the emitter appends a
 * localized how-to-fix hint to the error card.
 *
 * Only when the model is what was refused (RU-08 v2 #52): a rejected value of
 * another request field names the model too ("Unsupported value: 'minimal' is
 * not supported with the 'gpt-6-luna' model. Supported values are: …" —
 * `param: "reasoning.effort"`, `code: "unsupported_value"`), and picking
 * another model does not fix it. The body's `param` decides when present; a
 * value rejection without it is told by its sentence shape, since the account
 * rejection (`{"detail":…}`) carries no fields.
 */
export function isCodexModelRejection(error: SDKError): boolean {
  if (error.code !== SDKErrorCode.INVALID_REQUEST) return false;
  const upstream = error instanceof CodexInvalidRequestError ? error.upstream : {};
  if (upstream.param) return upstream.param === 'model';
  if (upstream.code === 'unsupported_value') return false;
  const message = error.message;
  if (/^\s*unsupported value\b/i.test(message) || /\bsupported values are\b/i.test(message)) return false;
  return /model/i.test(message) && /not supported|unsupported/i.test(message);
}

/** `thread <id> already has an active writer` (rollout writer_lock.rs, 0.164.0). */
const WRITER_LOCK_PATTERN = /\bthread\s+[`'"]?([A-Za-z0-9][A-Za-z0-9._-]*?)[`'"]?\s+already has an active writer\b/i;

/**
 * RU-08 v2 #19 — the thread a writer-lock refusal names, or null when the text
 * is not one. Upstream keeps one writer per thread across every program sharing
 * the Codex home (codex-upstream-contract.md "Thread writer lock") and offers no
 * way to ask the holder to let go, so this is not an engine failure: the fix is
 * ending the holder on this machine. parseCodexError gives it its own code
 * (CODEX_WRITER_LOCKED — kept out of the engine fallback and the generic card);
 * the websocket layer reads the thread from the message and adds the holder.
 */
export function codexWriterLockThreadId(message: string): string | null {
  return WRITER_LOCK_PATTERN.exec(message)?.[1] ?? null;
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** The engine's own error kinds (`codexErrorInfo`, schema 0.177.4) Hammoc classifies by. */
const CODEX_LIMIT_KINDS = new Set([
  'usageLimitExceeded',
  'rateLimitExceeded',
  'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
]);

type CodexErrorKind = 'auth' | 'limit' | 'network' | 'model';

/**
 * What the engine itself says the error is. `codexErrorInfo` is either a kind name
 * (`usageLimitExceeded`, `unauthorized`, `modelNotFound`, …) or a transport variant
 * carrying the upstream HTTP status (`{httpConnectionFailed | responseStreamConnectionFailed
 * | responseStreamDisconnected | responseTooManyFailedAttempts: {httpStatusCode}}`). The
 * readable message does not always say it — a retrying 429 reads "Reconnecting… 1/5",
 * its status only here [observed 0.177.4] — so this decides before the text does.
 * Undefined = the engine named nothing Hammoc classifies by; the text decides.
 */
function codexErrorKind(info: unknown): CodexErrorKind | undefined {
  if (typeof info === 'string') {
    if (CODEX_LIMIT_KINDS.has(info)) return 'limit';
    if (info === 'unauthorized') return 'auth';
    if (info === 'modelNotFound') return 'model';
    return undefined;
  }
  if (!info || typeof info !== 'object') return undefined;
  for (const variant of Object.values(info as Record<string, unknown>)) {
    const status = variant && typeof variant === 'object' ? (variant as { httpStatusCode?: unknown }).httpStatusCode : undefined;
    if (typeof status !== 'number') continue;
    if (status === 429) return 'limit';
    if (status === 401 || status === 403) return 'auth';
    if (status >= 500) return 'network';
  }
  return undefined;
}

/**
 * Map a Codex error envelope onto the shared SDKError taxonomy.
 *
 * @param envelope - the `error` object from an `error` notification
 *                   (`params.error`) or a JSON-RPC error response
 * @param _options.willRetry - the notification's `willRetry` flag; `false` = terminal.
 *                             Kept on the signature for call-site clarity — the
 *                             caller decides surfacing; classification here is
 *                             retry-agnostic.
 */
export function parseCodexError(
  envelope: unknown,
  _options?: { willRetry?: boolean }
): SDKError {
  const env: CodexErrorEnvelope =
    envelope && typeof envelope === 'object' ? (envelope as CodexErrorEnvelope) : {};
  const rawMessage =
    typeof env.message === 'string' && env.message.length > 0
      ? env.message
      : envelope instanceof Error
        ? envelope.message
        : typeof envelope === 'string'
          ? envelope
          : 'Unknown Codex error';

  const { text: detail, upstream } = decodeCodexErrorBody(rawMessage);
  const writerLockText = [detail, rawMessage].find((text) => codexWriterLockThreadId(text) !== null);
  if (writerLockText) {
    return new SDKError(writerLockText, SDKErrorCode.CODEX_WRITER_LOCKED, {
      originalError: envelope instanceof Error ? envelope : undefined,
    });
  }
  // Keep status/type clues from the HTTP body for classification while showing
  // only its human-readable message to the user. Request ids (UUIDs) are cut
  // out first and HTTP status codes only count as whole numbers — a generic
  // server error's "request ID …-4291-…" is not a 429 (RU-08 v2 #10).
  const haystack = `${detail} ${rawMessage} ${typeof env.codexErrorInfo === 'string' ? env.codexErrorInfo : ''}`
    .toLowerCase()
    .replace(UUID_PATTERN, ' ');
  const hasStatus = (code: number) => new RegExp(`(?<![\\w.-])${code}(?![\\w.-])`).test(haystack);
  const original = envelope instanceof Error ? envelope : undefined;
  const kind = codexErrorKind(env.codexErrorInfo);
  const retryAfter = () => {
    // Only a number right after "retry" is a delay ("retry after 30", "retry
    // in 20s") — not the first digit anywhere later in the text.
    const retryMatch = haystack.match(/\bretry(?:[- ]after)?\D{0,12}?(\d+)/i);
    return retryMatch ? parseInt(retryMatch[1], 10) : 60;
  };

  // The engine's own classification first — see codexErrorKind.
  if (kind === 'auth') return new AuthenticationError(original, detail);
  if (kind === 'limit') return new RateLimitError(retryAfter(), original, detail);
  if (kind === 'network') return new NetworkError(original, detail);
  if (kind === 'model') return new CodexInvalidRequestError(detail, { ...upstream, param: 'model' }, original);

  // Auth-flavored → AUTHENTICATION_ERROR (mid-session auth expiry, AC4)
  if (
    haystack.includes('unauthorized') ||
    haystack.includes('authentication') ||
    haystack.includes('not logged in') ||
    haystack.includes('login') ||
    hasStatus(401) ||
    haystack.includes('token expired') ||
    haystack.includes('re-authenticate') ||
    haystack.includes('forbidden')
  ) {
    return new AuthenticationError(original, detail);
  }

  // Rate limit / quota
  if (
    haystack.includes('rate limit') ||
    haystack.includes('too many requests') ||
    hasStatus(429) ||
    haystack.includes('usage limit') ||
    haystack.includes('quota')
  ) {
    return new RateLimitError(retryAfter(), original, detail);
  }

  // Network / connectivity
  if (
    haystack.includes('network') ||
    haystack.includes('econnrefused') ||
    haystack.includes('etimedout') ||
    haystack.includes('enotfound') ||
    haystack.includes('connection') ||
    haystack.includes('stream disconnected') ||
    hasStatus(502) ||
    hasStatus(503)
  ) {
    return new NetworkError(original, detail);
  }

  // Abort / interrupt
  if (haystack.includes('abort') || haystack.includes('interrupt')) {
    return new AbortedError(original, detail);
  }

  // Model rejection and similar upstream 4xx-style rejections (observed:
  // "The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account.")
  if (haystack.includes('not supported') || haystack.includes('invalid') || haystack.includes('unsupported')) {
    return new CodexInvalidRequestError(detail, upstream, original);
  }

  return new SDKError(detail, SDKErrorCode.UNKNOWN, { originalError: original });
}

/** A command still running when its turn ended (RU-08 v2 #42). The client
 *  recognises this exact sentence to show it translated — keep the two in step
 *  (`ENGINE_FAILURE_REASON_KEYS` in the client's toolUtils). */
export const CODEX_STILL_RUNNING_AT_TURN_END = 'Still running when the turn ended, so it was stopped.';

/**
 * Why a Codex tool item failed when it produced no text of its own — built from
 * the facts the item carries, so a card names a cause instead of falling back
 * to "unknown error". One rule for the live engine and the rollout restore, so
 * a card reads the same while the turn runs and after a reload (RU-08 v2 #33 ·
 * #38). Reads both spellings: live items are camelCase (`commandExecution`,
 * `exitCode`), rollout items snake/Pascal (`CommandExecution`, `exit_code`).
 *
 * A command killed before it exited has no real exit code: a steer leaves none,
 * and [observed] 0.164.0 records a command cut off by Stop as `failed` with
 * `exit_code: -1` and empty output, after the turn's `turn_aborted`. Both read
 * as interrupted. A command that exited non-zero silently has only its code
 * ("Exit code: 1" — the rollout's own wording). Engine text stays English,
 * like the rollout text a reloaded card shows.
 *
 * A command that outlived its wait (`yield_time_ms` — its call came back
 * "Process running with session ID …" and the model went on) is not cut off by
 * anyone: the engine stops what still runs when the turn ends, and [observed]
 * 0.164.0 records it in the same shape (`failed`, `exit_code: -1`, empty
 * output). `yielded` carries that fact, so the card says the command was still
 * running at the turn's end rather than that someone interrupted it (RU-08 v2
 * #42).
 */
export function codexToolFailureReason(
  item: { type?: unknown; status?: unknown; exitCode?: unknown; exit_code?: unknown },
  facts: { yielded?: boolean } = {},
): string {
  if (item.status === 'declined') return 'Declined — the call did not run.';
  if (item.type === 'commandExecution' || item.type === 'CommandExecution') {
    const exitCode = item.exitCode ?? item.exit_code;
    if (typeof exitCode === 'number' && exitCode !== -1) return `Exit code: ${exitCode}`;
    return facts.yielded
      ? CODEX_STILL_RUNNING_AT_TURN_END
      : 'Ended without output or an exit code — the command was interrupted.';
  }
  return 'The tool failed without reporting a reason.';
}
