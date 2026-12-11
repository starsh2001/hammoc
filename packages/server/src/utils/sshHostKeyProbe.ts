/**
 * SFTP host-key probe (trust on first use for `nas` destinations): read the public host key
 * an SSH server presents, so the owner can confirm it once and the connector can refuse any
 * other server afterwards.
 *
 * Only the opening of an SSH-2 handshake is spoken (RFC 4253 §4.2, §7, §8; RFC 5656; RFC
 * 8731): version exchange → KEXINIT both ways → our key-exchange init → the server's reply,
 * whose first field IS the host key. Nothing is encrypted, nothing is authenticated, and the
 * socket closes right after — no credential ever goes out. The reply's signature is not
 * checked: on first contact it proves nothing an impostor could not also prove with its own
 * key, which is exactly why the owner confirms the fingerprint instead.
 *
 * Node's own crypto only — Hammoc never runs the connector itself (BS-23 hard constraint 1),
 * and a whole SSH library for one handshake prefix is not worth its dependency tree.
 */

import { createDiffieHellmanGroup, createECDH, createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import net from 'node:net';
import type { BackupNasHostKey } from '@hammoc/shared';

const PROBE_TIMEOUT_MS = 10_000;
const CLIENT_VERSION = 'SSH-2.0-Hammoc_HostKeyProbe';
/** RFC 4253 §6.1: implementations must accept 35000-byte packets; nothing in a KEX is larger. */
const MAX_PACKET = 35_000;
/** Pre-version banner lines a server may send (RFC 4253 §4.2) — bounded. */
const MAX_BANNER_BYTES = 16 * 1024;

const MSG_DISCONNECT = 1;
const MSG_IGNORE = 2;
const MSG_DEBUG = 4;
const MSG_KEXINIT = 20;
const MSG_KEX_INIT = 30; // KEXDH_INIT / KEX_ECDH_INIT
const MSG_KEX_REPLY = 31; // KEXDH_REPLY / KEX_ECDH_REPLY

/** Host-key algorithms in preference order — the first one the server also offers is the one
 * the probe receives AND the one the connector is pinned to (`host_key_algorithms`), so both
 * sides of the pin always talk about the same key. */
export const PROBE_HOST_KEY_ALGORITHMS = [
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'rsa-sha2-512',
  'rsa-sha2-256',
  'ssh-rsa',
] as const;

/** The key type a host-key algorithm's blob carries. */
export function keyTypeOfAlgorithm(algorithm: string): string | null {
  if (algorithm === 'rsa-sha2-512' || algorithm === 'rsa-sha2-256' || algorithm === 'ssh-rsa') return 'ssh-rsa';
  return (PROBE_HOST_KEY_ALGORITHMS as readonly string[]).includes(algorithm) ? algorithm : null;
}

const KEX_ALGORITHMS = [
  'curve25519-sha256',
  'curve25519-sha256@libssh.org',
  'ecdh-sha2-nistp256',
  'diffie-hellman-group14-sha256',
  'diffie-hellman-group14-sha1',
];
// Never used — the probe stops before keys are derived — but a server with nothing in common
// here ends the handshake before it ever presents its key.
const CIPHERS = ['chacha20-poly1305@openssh.com', 'aes128-gcm@openssh.com', 'aes256-gcm@openssh.com', 'aes128-ctr', 'aes192-ctr', 'aes256-ctr', 'aes128-cbc', 'aes256-cbc'];
const MACS = ['hmac-sha2-256-etm@openssh.com', 'hmac-sha2-256', 'hmac-sha2-512', 'hmac-sha1'];

export class SshProbeError extends Error {
  constructor(
    readonly reason: 'network' | 'unknown',
    message: string,
  ) {
    super(message);
  }
}

// ── wire encoding ──

function uint32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

function sshString(value: Buffer | string): Buffer {
  const data = typeof value === 'string' ? Buffer.from(value) : value;
  return Buffer.concat([uint32(data.length), data]);
}

function nameList(names: string[]): Buffer {
  return sshString(names.join(','));
}

function mpint(value: Buffer): Buffer {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start++;
  const trimmed = value.subarray(start);
  return sshString(trimmed[0] & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed);
}

/** An unencrypted binary packet (RFC 4253 §6): block size 8, at least 4 bytes of padding. */
function packet(payload: Buffer): Buffer {
  let padding = 8 - ((5 + payload.length) % 8);
  if (padding < 4) padding += 8;
  return Buffer.concat([uint32(1 + payload.length + padding), Buffer.from([padding]), payload, randomBytes(padding)]);
}

class Reader {
  private at = 0;
  constructor(private readonly buf: Buffer) {}
  byte(): number {
    if (this.at + 1 > this.buf.length) throw new SshProbeError('unknown', 'truncated SSH message');
    return this.buf[this.at++];
  }
  string(): Buffer {
    if (this.at + 4 > this.buf.length) throw new SshProbeError('unknown', 'truncated SSH message');
    const len = this.buf.readUInt32BE(this.at);
    this.at += 4;
    if (this.at + len > this.buf.length) throw new SshProbeError('unknown', 'truncated SSH message');
    const out = this.buf.subarray(this.at, this.at + len);
    this.at += len;
    return out;
  }
  skip(n: number): void {
    this.at += n;
  }
}

/** The key type named inside a public-key blob (its first field), or null. */
export function keyTypeOfBlob(blob: Buffer): string | null {
  try {
    return new Reader(blob).string().toString('latin1');
  } catch {
    return null;
  }
}

export function fingerprintOf(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

/** Our key-exchange public value for `kex`, encoded as the KEX init message wants it. */
function kexInitPayload(kex: string): Buffer {
  if (kex.startsWith('curve25519')) {
    const { publicKey } = generateKeyPairSync('x25519');
    const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    return Buffer.concat([Buffer.from([MSG_KEX_INIT]), sshString(raw)]);
  }
  if (kex === 'ecdh-sha2-nistp256') {
    const ecdh = createECDH('prime256v1');
    return Buffer.concat([Buffer.from([MSG_KEX_INIT]), sshString(ecdh.generateKeys())]);
  }
  const dh = createDiffieHellmanGroup('modp14');
  return Buffer.concat([Buffer.from([MSG_KEX_INIT]), mpint(dh.generateKeys())]);
}

/**
 * Connect to `address:port`, read the host key the server presents for the first algorithm
 * of {@link PROBE_HOST_KEY_ALGORITHMS} it supports, and close. Rejects with
 * {@link SshProbeError} — `network` for anything that never reached an SSH server.
 */
export function probeSshHostKey(
  address: string,
  port = 22,
  timeoutMs = PROBE_TIMEOUT_MS,
  /** Asked for first when the server offers it — the algorithm already pinned, so a server
   * that merely ADDED a key type is still recognized as the same server. */
  preferAlgorithm?: string,
): Promise<BackupNasHostKey> {
  const offered: string[] = [...PROBE_HOST_KEY_ALGORITHMS];
  if (preferAlgorithm && offered.includes(preferAlgorithm)) {
    offered.splice(offered.indexOf(preferAlgorithm), 1);
    offered.unshift(preferAlgorithm);
  }
  return new Promise((resolve, reject) => {
    // `[fd00::1]` (the form rclone needs) is a bare address to Node.
    const socket = net.connect({ host: address.replace(/^\[(.*)\]$/, '$1'), port });
    let buf = Buffer.alloc(0);
    let phase: 'version' | 'kexinit' | 'reply' = 'version';
    let algorithm = '';
    let settled = false;
    // Something answered: a close or garbage from here on is "not an SSH server", not "unreachable".
    let answered = false;

    const finish = (err: SshProbeError | null, key?: BackupNasHostKey) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(key!);
    };
    const timer = setTimeout(() => finish(new SshProbeError('network', `no SSH answer from ${address}:${port} within ${timeoutMs} ms`)), timeoutMs);

    socket.on('connect', () => {
      socket.write(`${CLIENT_VERSION}\r\n`);
      socket.write(
        packet(
          Buffer.concat([
            Buffer.from([MSG_KEXINIT]),
            randomBytes(16),
            nameList(KEX_ALGORITHMS),
            nameList(offered),
            nameList(CIPHERS),
            nameList(CIPHERS),
            nameList(MACS),
            nameList(MACS),
            nameList(['none']),
            nameList(['none']),
            nameList([]),
            nameList([]),
            Buffer.from([0]),
            uint32(0),
          ]),
        ),
      );
    });
    socket.on('error', (err: NodeJS.ErrnoException) =>
      finish(new SshProbeError('network', err.message || err.code || `cannot connect to ${address}:${port}`)),
    );
    socket.on('close', () =>
      finish(
        answered
          ? new SshProbeError('unknown', 'the server closed the connection before presenting an SSH host key — is this an SSH (SFTP) port?')
          : new SshProbeError('network', `${address}:${port} closed the connection without answering`),
      ),
    );

    const onMessage = (payload: Buffer) => {
      const type = payload[0];
      if (type === MSG_IGNORE || type === MSG_DEBUG) return;
      if (type === MSG_DISCONNECT) {
        const r = new Reader(payload.subarray(1));
        r.skip(4);
        throw new SshProbeError('unknown', `the server ended the handshake: ${r.string().toString('utf8')}`);
      }
      if (phase === 'kexinit') {
        if (type !== MSG_KEXINIT) throw new SshProbeError('unknown', `unexpected SSH message ${type} before KEXINIT`);
        const r = new Reader(payload.subarray(1));
        r.skip(16);
        const serverKex = r.string().toString('latin1').split(',');
        const serverHostKey = r.string().toString('latin1').split(',');
        const kex = KEX_ALGORITHMS.find((k) => serverKex.includes(k));
        algorithm = offered.find((a) => serverHostKey.includes(a)) ?? '';
        if (!kex) throw new SshProbeError('unknown', `no common key exchange (server offers ${serverKex.join(', ')})`);
        if (!algorithm) throw new SshProbeError('unknown', `no supported host key type (server offers ${serverHostKey.join(', ')})`);
        socket.write(packet(kexInitPayload(kex)));
        phase = 'reply';
        return;
      }
      if (type !== MSG_KEX_REPLY) throw new SshProbeError('unknown', `unexpected SSH message ${type} instead of the key exchange reply`);
      const blob = Buffer.from(new Reader(payload.subarray(1)).string());
      if (keyTypeOfBlob(blob) !== keyTypeOfAlgorithm(algorithm)) {
        throw new SshProbeError('unknown', `the server presented a ${keyTypeOfBlob(blob) ?? 'malformed'} key for ${algorithm}`);
      }
      finish(null, { algorithm, key: blob.toString('base64'), fingerprint: fingerprintOf(blob) });
    };

    socket.on('data', (chunk: Buffer) => {
      if (settled) return;
      answered = true;
      buf = Buffer.concat([buf, chunk]);
      try {
        if (phase === 'version') {
          // Banner lines may precede the version line; only an `SSH-` line ends the phase.
          for (;;) {
            const nl = buf.indexOf(0x0a);
            if (nl < 0) {
              if (buf.length > MAX_BANNER_BYTES) throw new SshProbeError('unknown', 'no SSH version line — is this an SSH (SFTP) server?');
              return;
            }
            const line = buf.subarray(0, nl).toString('latin1').replace(/\r$/, '');
            buf = buf.subarray(nl + 1);
            if (line.startsWith('SSH-')) {
              if (!line.startsWith('SSH-2.0-') && !line.startsWith('SSH-1.99-')) {
                throw new SshProbeError('unknown', `unsupported SSH protocol version: ${line}`);
              }
              phase = 'kexinit';
              break;
            }
          }
        }
        while (!settled && buf.length >= 5) {
          const length = buf.readUInt32BE(0);
          if (length < 5 || length > MAX_PACKET) throw new SshProbeError('unknown', 'malformed SSH packet — is this an SSH (SFTP) server?');
          if (buf.length < 4 + length) return;
          const padding = buf[4];
          const payload = buf.subarray(5, 4 + length - padding);
          buf = buf.subarray(4 + length);
          if (payload.length > 0) onMessage(payload);
        }
      } catch (err) {
        finish(err instanceof SshProbeError ? err : new SshProbeError('unknown', err instanceof Error ? err.message : String(err)));
      }
    });
  });
}
