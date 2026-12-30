/**
 * ISSUE-193: joins the relay as the room's host — ported from the G2 bridge
 * (`bridge/src/relayHost.ts`, relay protocol in the G2 repo's `relay/src/server.ts`).
 *
 * Both ends dial OUT to the relay, which only pairs them by room id: nothing on this machine is
 * opened to the internet. The host proves it owns the room by signing the relay's nonce with the
 * Ed25519 key the room id is derived from. Every plugin connection the relay opens becomes a
 * {@link RelayPeer} with the small WebSocket surface the message handler uses.
 *
 * Messages are end-to-end encrypted (e2e.ts, direction AAD h2c / c2h): the relay sees ciphertext
 * only, and a client without the E2E key — handed over only by the pairing QR — cannot produce a
 * message this side can open, so it is dropped.
 */
import { EventEmitter } from 'node:events';
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { createLogger } from '../../utils/logger.js';
import { importE2eKey, open, seal } from './e2e.js';
import type { RelayIdentity } from './g2Store.js';

const log = createLogger('g2');

/** Relay close codes (4000s are app-defined, relay/src/server.ts). */
const CLOSE_REPLACED = 4001;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;

export type RelayState = 'connecting' | 'connected' | 'disconnected';

/** One plugin connection through the relay — the WebSocket subset the handler uses. */
export class RelayPeer extends EventEmitter<{ message: [data: string]; close: [] }> {
  readonly OPEN = 1;
  readyState = 1;
  constructor(private readonly out: (text: string) => void) {
    super();
  }
  send(text: string): void {
    if (this.readyState === this.OPEN) this.out(text);
  }
  end(): void {
    if (this.readyState !== this.OPEN) return;
    this.readyState = 3;
    this.emit('close');
  }
}

interface RelayMessage {
  type?: string;
  nonce?: string;
  client?: number;
  data?: string;
}

export class RelayHost extends EventEmitter<{ state: [state: RelayState] }> {
  private ws: WebSocket | null = null;
  private readonly peers = new Map<number, RelayPeer>();
  private readonly key: Uint8Array;
  private readonly privateKey: KeyObject;
  private retryMs = RETRY_MIN_MS;
  private retryTimer: NodeJS.Timeout | null = null;
  private stopped = true;
  state: RelayState = 'disconnected';
  /** Why the last connection ended or failed ('' while connected). */
  lastError = '';

  constructor(
    private readonly relayUrl: string,
    private readonly id: RelayIdentity,
    private readonly onPeer: (peer: RelayPeer) => void,
  ) {
    super();
    this.key = importE2eKey(id.e2eKey);
    this.privateKey = createPrivateKey({ key: Buffer.from(id.privateKey, 'base64url'), format: 'der', type: 'pkcs8' });
  }

  get peerCount(): number {
    return this.peers.size;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const ws = this.ws;
    this.ws = null;
    this.endPeers();
    if (ws) {
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      try {
        ws.close(1000, 'host stopped');
      } catch {
        // already closing
      }
    }
    this.lastError = '';
    this.setState('disconnected');
  }

  private connect(): void {
    if (this.stopped) return;
    this.setState('connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${this.relayUrl.replace(/\/+$/, '')}/v1/host?room=${this.id.room}`);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    const toRelay = (msg: object) => {
      if (this.ws === ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    };

    ws.onmessage = (event) => {
      let msg: RelayMessage;
      try {
        msg = JSON.parse(String(event.data)) as RelayMessage;
      } catch {
        return;
      }
      this.handle(msg, toRelay);
    };
    ws.onerror = () => {
      // The close event follows with the code; the error event itself carries no detail.
    };
    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.endPeers();
      if (event.code === CLOSE_REPLACED) {
        // Another host signed in to this room — only a holder of this identity's private key
        // can. Reconnecting would just evict it in turn, forever; stay off until restarted.
        this.lastError = 'replaced by another host for this room';
        log.warn('relay: another host took over this room; not reconnecting');
        this.stopped = true;
        this.setState('disconnected');
        return;
      }
      this.lastError = `closed (code ${event.code}${event.reason ? `: ${event.reason}` : ''})`;
      this.scheduleRetry();
    };
  }

  private handle(msg: RelayMessage, toRelay: (msg: object) => void): void {
    switch (msg.type) {
      case 'challenge': {
        const signature = sign(null, Buffer.from(`g2-relay-auth:${this.id.room}:${msg.nonce}`), this.privateKey).toString('base64url');
        toRelay({ type: 'auth', publicKey: this.id.publicKey, signature });
        break;
      }
      case 'ready':
        this.retryMs = RETRY_MIN_MS;
        this.lastError = '';
        log.info(`relay: connected as host (${this.id.room.slice(0, 11)}…)`);
        this.setState('connected');
        break;
      case 'open': {
        const client = msg.client;
        if (typeof client !== 'number') return;
        const peer = new RelayPeer((text) => toRelay({ type: 'data', client, data: seal(this.key, 'h2c', text) }));
        this.peers.set(client, peer);
        this.onPeer(peer);
        break;
      }
      case 'data': {
        const client = msg.client;
        const peer = typeof client === 'number' ? this.peers.get(client) : undefined;
        if (!peer || typeof msg.data !== 'string') return;
        let text: string;
        try {
          text = open(this.key, 'c2h', msg.data);
        } catch {
          // A connection with another key. Nothing it sends is accepted.
          log.warn(`relay: client ${client}: message does not open with this room's key — ignoring the connection`);
          peer.end();
          this.peers.delete(client as number);
          return;
        }
        peer.emit('message', text);
        break;
      }
      case 'close':
        if (typeof msg.client === 'number') {
          this.peers.get(msg.client)?.end();
          this.peers.delete(msg.client);
        }
        break;
    }
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    this.setState('disconnected');
    log.warn(`relay: ${this.lastError || 'disconnected'} — reconnecting in ${this.retryMs / 1000}s`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, this.retryMs);
    this.retryTimer.unref?.();
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
  }

  private endPeers(): void {
    for (const peer of this.peers.values()) peer.end();
    this.peers.clear();
  }

  private setState(state: RelayState): void {
    if (this.state === state) return;
    this.state = state;
    this.emit('state', state);
  }
}
