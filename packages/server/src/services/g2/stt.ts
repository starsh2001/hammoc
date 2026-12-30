/**
 * ISSUE-193: Soniox temporary keys (https://docs.soniox.com/guides/authentication/temporary-api-keys)
 * — ported from the G2 bridge (`bridge/src/stt.ts`).
 *
 * Voice never passes through Hammoc or the relay: the plugin streams straight to Soniox with a
 * single-use key issued here. The permanent key stays in Hammoc's credentials file.
 */

const SONIOX_TEMP_KEY_URL = 'https://api.soniox.com/v1/auth/temporary-api-key';

/** @param clientReferenceId shows up under this name in the Soniox usage log. */
export async function createTempKey(apiKey: string, clientReferenceId = 'g2-hammoc'): Promise<string> {
  const res = await fetch(SONIOX_TEMP_KEY_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      usage_type: 'transcribe_websocket',
      // The stream must open within an hour. A single-use key leaks no more for living longer.
      expires_in_seconds: 3600,
      single_use: true,
      // The longest one utterance may run.
      max_session_duration_seconds: 300,
      client_reference_id: clientReferenceId,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Soniox 임시 키 발급 실패 ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return ((await res.json()) as { api_key: string }).api_key;
}
