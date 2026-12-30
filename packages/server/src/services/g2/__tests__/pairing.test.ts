/**
 * ISSUE-193: the pairing QR the settings screen shows is the format the plugin v0.2.0 reads
 * (`{v:1,n,u,r,k}`, parsed by the plugin's own parsePairing — the same file copied here).
 */
import { describe, expect, it } from 'vitest';
import { mintIdentity, DEFAULT_RELAY_URL } from '../g2Store.js';
import { encodePairing, parsePairing } from '../pairing.js';

describe('pairing QR', () => {
  it('round-trips through the plugin parser with the host identity', () => {
    const id = mintIdentity();
    const text = encodePairing({ name: 'my-pc', url: DEFAULT_RELAY_URL, room: id.room, key: id.e2eKey });
    expect(JSON.parse(text)).toEqual({ v: 1, n: 'my-pc', u: DEFAULT_RELAY_URL, r: id.room, k: id.e2eKey });
    expect(parsePairing(text)).toEqual({ name: 'my-pc', url: DEFAULT_RELAY_URL, room: id.room, key: id.e2eKey });
  });

  it('the plugin refuses a non-wss relay', () => {
    const id = mintIdentity();
    expect(parsePairing(encodePairing({ name: 'pc', url: 'ws://relay', room: id.room, key: id.e2eKey }))).toBeNull();
  });
});
