/**
 * Shared request contract for the Anthropic OAuth surface (Story BS-17).
 *
 * Every `api.anthropic.com/api/oauth/*` endpoint we call answers to the same three headers
 * and the same read timeout. Extracted from rateLimitProbeService so the credential-owner
 * lookup can reuse it verbatim instead of re-deriving a second, drifting copy — a mismatch
 * there would show up as an opaque 4xx on one surface only.
 *
 * Consumers: subscription usage, prepaid credits (rateLimitProbeService) and the account
 * profile lookup (credentialOwnerService).
 *
 * These endpoints throttle small bursts hard (measured 2026-07-03: ~5 rapid calls → 429 with
 * retry-after=300s), so callers must ration requests themselves — the timeout here only bounds
 * a single call.
 */

/** Read timeout for one OAuth-surface request. */
export const OAUTH_REQUEST_TIMEOUT_MS = 5000;

/** GET + bearer token + the OAuth beta header, bounded by {@link OAUTH_REQUEST_TIMEOUT_MS}. */
export function oauthRequestInit(token: string): RequestInit {
  return {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': 'hammoc/1.0',
    },
    signal: AbortSignal.timeout(OAUTH_REQUEST_TIMEOUT_MS),
  };
}
