/**
 * ISSUE-193: the G2 glasses accessory (Settings › Accessories › G2) — REST shapes of `/api/g2`.
 */

/** Relay connection of the accessory's host side. */
export type G2RelayState = 'connecting' | 'connected' | 'disconnected';

/** GET /api/g2 (and the answer of every change). Never carries a secret. */
export interface G2Status {
  enabled: boolean;
  relay: G2RelayState;
  /** Why the last relay connection ended or failed. */
  relayError?: string;
  relayUrl: string;
  defaultRelayUrl: string;
  /** Glasses connected through the relay right now. */
  clients: number;
  hasSonioxKey: boolean;
  /** Last four characters of the saved key, to recognize it. */
  sonioxKeyHint?: string;
}

/** GET /api/g2/pairing — the pairing QR content (`{v:1,n,u,r,k}`, holds the E2E key). */
export interface G2PairingResponse {
  text: string;
}

/** POST /api/g2/soniox/verify */
export type G2SonioxVerifyResponse = { ok: true } | { ok: false; error: string };
