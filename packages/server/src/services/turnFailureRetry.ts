/**
 * Whether a failed turn is worth sending again, right away, to the same engine
 * (RU-01.2.1 v2 #49 — owner answer Q42 ⓐ, Story 65.7).
 *
 * The chain drain retries a failed item (G-02-02). Each attempt reaches the
 * conversation — the engine writes the user message and its error answer into the
 * transcript — so a resend that can only meet the same failure (an unknown model,
 * an invalid request, an authentication or account problem, a usage limit) piles up
 * copies of the message and the error that the next turn's model reads too. Only a
 * transient failure is retried; any other is kept as a failed item on its first
 * failure, sendable again from the queue panel once a person fixed its cause.
 *
 * The same failure kinds as the engine fallback's (classifyEngineFailure), asked a
 * different question: there "could the other engine answer instead", here "could
 * this engine answer if asked again now". A failure this file does not know keeps
 * the retry it always had.
 */

import type { EngineFailure } from './engineFallbackService.js';
import { SDKErrorCode } from '../utils/errors.js';

/** Claude SDK error-result codes (`SDKAssistantMessageError`) a resend meets again. */
const FINAL_API_CODES: ReadonlySet<string> = new Set([
  'rate_limit',
  'authentication_failed',
  'oauth_org_not_allowed',
  'account_on_hold',
  'verification_required',
  'billing_error',
  'cloud_credential_error',
  'model_not_found',
  'invalid_request',
  'max_output_tokens',
]);

/** Thrown error codes a resend meets again (a usage limit is judged by its notice — below). */
const FINAL_THROWN_CODES: ReadonlySet<string> = new Set([
  SDKErrorCode.AUTHENTICATION_ERROR,
  SDKErrorCode.INVALID_REQUEST,
  SDKErrorCode.CONTEXT_OVERFLOW,
  SDKErrorCode.PERMISSION_DENIED,
  SDKErrorCode.INVALID_PATH,
  SDKErrorCode.CODEX_WRITER_LOCKED,
]);

export function isFailureWorthRetrying(failure: EngineFailure): boolean {
  switch (failure.kind) {
    case 'api-error':
      // No code / 'unknown' / 'overloaded' / 'server_error': the engine's or the service's trouble.
      return failure.code === undefined || !FINAL_API_CODES.has(failure.code);
    case 'thrown':
      // The CLI scrape codes a transient "API Error: …" (529 family) as a rate limit too.
      if (failure.code === SDKErrorCode.RATE_LIMIT_EXCEEDED) return failure.transient === true;
      return !FINAL_THROWN_CODES.has(failure.code);
    case 'engine-terminated':
      // The engine died without answering — a new engine may.
      return true;
    case 'startup-refused':
      // The same refusal on every start (RU-01.2.1 v2 #45).
      return false;
  }
}
