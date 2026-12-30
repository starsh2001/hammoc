/**
 * G2 glasses accessory API (ISSUE-193) — Settings › Accessories › G2.
 *
 * No store behind this: the section is fetch-on-mount + refetch-after-action, and polls the
 * status while open so the relay state stays current.
 */

import { api } from './client';
import type { G2PairingResponse, G2SonioxVerifyResponse, G2Status } from '@hammoc/shared';

export const g2Api = {
  status: () => api.get<G2Status>('/g2'),

  /** relayUrl null = back to the default relay. */
  update: (body: { enabled?: boolean; relayUrl?: string | null }) => api.put<G2Status>('/g2', body),

  /** Verifies the key with one temporary-key issue; saved only when it works (400 SONIOX_KEY_REJECTED otherwise). */
  saveSonioxKey: (apiKey: string) => api.post<G2Status>('/g2/soniox', { apiKey }),

  verifySonioxKey: () => api.post<G2SonioxVerifyResponse>('/g2/soniox/verify', {}),

  deleteSonioxKey: () => api.delete<G2Status>('/g2/soniox'),

  /** The pairing QR content — holds the E2E key, so it is fetched only when the QR is shown. */
  pairing: () => api.get<G2PairingResponse>('/g2/pairing'),

  resetIdentity: () => api.post<G2Status>('/g2/identity/reset', {}),
};
