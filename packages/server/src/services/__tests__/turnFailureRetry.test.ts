/**
 * RU-01.2.1 v2 #49 (docs/code-review/RU-01.2.1.verify32.v2.md 신규-B, owner answer Q42 ⓐ):
 * the chain drain retries only a failure a resend to the same engine may not meet again.
 */
import { describe, it, expect } from 'vitest';
import { isFailureWorthRetrying } from '../turnFailureRetry.js';
import { SDKErrorCode } from '../../utils/errors.js';

describe('isFailureWorthRetrying', () => {
  it('retries the engine\'s or the service\'s trouble', () => {
    for (const code of ['overloaded', 'server_error', 'unknown', undefined]) {
      expect(isFailureWorthRetrying({ kind: 'api-error', code })).toBe(true);
    }
    for (const code of [SDKErrorCode.NETWORK_ERROR, SDKErrorCode.SERVICE_UNAVAILABLE, SDKErrorCode.UNKNOWN]) {
      expect(isFailureWorthRetrying({ kind: 'thrown', code })).toBe(true);
    }
    expect(isFailureWorthRetrying({ kind: 'engine-terminated' })).toBe(true);
  });

  it('does not retry what a resend meets again', () => {
    for (const code of [
      'model_not_found', 'invalid_request', 'max_output_tokens', 'rate_limit', 'billing_error',
      'authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required', 'cloud_credential_error',
    ]) {
      expect(isFailureWorthRetrying({ kind: 'api-error', code })).toBe(false);
    }
    for (const code of [
      SDKErrorCode.AUTHENTICATION_ERROR, SDKErrorCode.INVALID_REQUEST, SDKErrorCode.CONTEXT_OVERFLOW,
      SDKErrorCode.PERMISSION_DENIED, SDKErrorCode.INVALID_PATH, SDKErrorCode.CODEX_WRITER_LOCKED,
    ]) {
      expect(isFailureWorthRetrying({ kind: 'thrown', code })).toBe(false);
    }
    expect(isFailureWorthRetrying({ kind: 'startup-refused' })).toBe(false);
  });

  it('a thrown rate limit is retried only when it is a transient API error', () => {
    expect(isFailureWorthRetrying({ kind: 'thrown', code: SDKErrorCode.RATE_LIMIT_EXCEEDED })).toBe(false);
    expect(isFailureWorthRetrying({ kind: 'thrown', code: SDKErrorCode.RATE_LIMIT_EXCEEDED, transient: true })).toBe(true);
  });
});
