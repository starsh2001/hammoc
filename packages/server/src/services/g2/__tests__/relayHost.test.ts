/**
 * ISSUE-193: the relay host side, against a fake relay socket — room ownership proof, E2E both
 * ways with the direction AAD, refusal of a client without the key, and no reconnect fight when
 * another host takes the room.
 */
import { createPublicKey, verify } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importE2eKey, newE2eKey, open, seal } from '../e2e.js';
import { mintIdentity } from '../g2Store.js';
import { RelayHost, type RelayPeer } from '../relayHost.js';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  /** The relay sends a message. */
  relay(msg: object) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  /** The relay closes the connection. */
  drop(code: number, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

describe('RelayHost', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function startHost() {
    const id = mintIdentity();
    const peers: RelayPeer[] = [];
    const host = new RelayHost('wss://relay.test/', id, (p) => peers.push(p));
    host.start();
    const ws = FakeWebSocket.instances.at(-1)!;
    return { id, host, ws, peers, key: importE2eKey(id.e2eKey) };
  }

  it('dials the host endpoint of its room and proves ownership by signing the nonce', () => {
    const { id, ws, host } = startHost();
    expect(ws.url).toBe(`wss://relay.test/v1/host?room=${id.room}`);
    ws.relay({ type: 'challenge', nonce: 'n-123' });
    const auth = ws.sent[0] as { type: string; publicKey: string; signature: string };
    expect(auth.type).toBe('auth');
    expect(auth.publicKey).toBe(id.publicKey);
    const pub = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(id.publicKey, 'base64url')]), format: 'der', type: 'spki' });
    expect(verify(null, Buffer.from(`g2-relay-auth:${id.room}:n-123`), pub, Buffer.from(auth.signature, 'base64url'))).toBe(true);

    expect(host.state).toBe('connecting');
    ws.relay({ type: 'ready' });
    expect(host.state).toBe('connected');
  });

  it('carries E2E messages both ways with the h2c / c2h directions', () => {
    const { ws, peers, key } = startHost();
    ws.relay({ type: 'ready' });
    ws.relay({ type: 'open', client: 7 });
    expect(peers).toHaveLength(1);

    const received: string[] = [];
    peers[0].on('message', (text) => received.push(text));
    ws.relay({ type: 'data', client: 7, data: seal(key, 'c2h', '{"type":"list-projects"}') });
    expect(received).toEqual(['{"type":"list-projects"}']);

    peers[0].send('{"type":"notice","message":"hi"}');
    const out = ws.sent.at(-1) as { type: string; client: number; data: string };
    expect(out).toMatchObject({ type: 'data', client: 7 });
    expect(open(key, 'h2c', out.data)).toBe('{"type":"notice","message":"hi"}');
    // The relay cannot reflect a host message back as a client one.
    expect(() => open(key, 'c2h', out.data)).toThrow();
  });

  it('ends a connection whose messages do not open with the room key', () => {
    const { ws, peers, host } = startHost();
    ws.relay({ type: 'open', client: 3 });
    const closed = vi.fn();
    peers[0].on('close', closed);
    ws.relay({ type: 'data', client: 3, data: seal(importE2eKey(newE2eKey()), 'c2h', '{"type":"list-projects"}') });
    expect(closed).toHaveBeenCalledOnce();
    expect(host.peerCount).toBe(0);
  });

  it('a reflected host message (h2c sealed) is refused as a client message', () => {
    const { ws, peers, key } = startHost();
    ws.relay({ type: 'open', client: 4 });
    const received = vi.fn();
    peers[0].on('message', received);
    ws.relay({ type: 'data', client: 4, data: seal(key, 'h2c', '{"type":"list-projects"}') });
    expect(received).not.toHaveBeenCalled();
  });

  it('reconnects with backoff after a drop, ending the open peers', () => {
    const { ws, peers, host } = startHost();
    ws.relay({ type: 'ready' });
    ws.relay({ type: 'open', client: 1 });
    const closed = vi.fn();
    peers[0].on('close', closed);
    ws.drop(1006);
    expect(closed).toHaveBeenCalledOnce();
    expect(host.state).toBe('disconnected');
    expect(host.lastError).toContain('1006');
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    host.stop();
  });

  it('stays off when another host takes the room (4001) instead of fighting over it', () => {
    const { ws, host } = startHost();
    ws.relay({ type: 'ready' });
    ws.drop(4001, 'replaced');
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(host.state).toBe('disconnected');
    expect(host.lastError).toContain('another host');
  });

  it('stop closes the socket and never reconnects', () => {
    const { ws, host } = startHost();
    host.stop();
    expect(ws.closed).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});
