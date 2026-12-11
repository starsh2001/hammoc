/**
 * BS-23 host-key pin — the SFTP host-key probe against a scripted SSH server: it reads the
 * key the server presents for the first host-key algorithm both sides offer, survives banner
 * lines and split packets, and tells "unreachable" from "not an SSH server".
 */
import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import net from 'node:net';
import { fingerprintOf, keyTypeOfAlgorithm, probeSshHostKey } from '../sshHostKeyProbe.js';

const str = (v: Buffer | string) => {
  const b = typeof v === 'string' ? Buffer.from(v) : v;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
};
const packet = (payload: Buffer) => {
  const padding = 8 - ((5 + payload.length) % 8) + 8;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(1 + payload.length + padding);
  return Buffer.concat([len, Buffer.from([padding]), payload, randomBytes(padding)]);
};
const ed25519Blob = () =>
  Buffer.concat([str('ssh-ed25519'), str(generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))]);
const rsaBlob = () => Buffer.concat([str('ssh-rsa'), str(Buffer.from([1, 0, 1])), str(randomBytes(256))]);

interface FakeServer {
  hostKeys: string[];
  blob: Buffer;
  banner?: string;
  /** Deliver the reply one byte at a time. */
  trickle?: boolean;
  /** Seen from the client: the host-key algorithm list of its KEXINIT. */
  clientHostKeyAlgorithms?: string[];
}

const servers: net.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

function listen(handler: (socket: net.Socket) => void): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer(handler);
    servers.push(server);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
}

function fakeSsh(spec: FakeServer): Promise<number> {
  return listen((socket) => {
    const send = (b: Buffer) => {
      if (!spec.trickle) return void socket.write(b);
      for (const byte of b) socket.write(Buffer.from([byte]));
    };
    send(Buffer.from(`${spec.banner ?? ''}SSH-2.0-FakeSSH_1.0\r\n`));
    send(
      packet(
        Buffer.concat([
          Buffer.from([20]),
          randomBytes(16),
          str('curve25519-sha256,diffie-hellman-group14-sha256'),
          str(spec.hostKeys.join(',')),
          str('aes128-ctr'), str('aes128-ctr'), str('hmac-sha2-256'), str('hmac-sha2-256'),
          str('none'), str('none'), str(''), str(''),
          Buffer.from([0]), Buffer.alloc(4),
        ]),
      ),
    );
    let buf = Buffer.alloc(0);
    let versionSeen = false;
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!versionSeen) {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) return;
        versionSeen = true;
        buf = buf.subarray(nl + 1);
      }
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const length = buf.readUInt32BE(0);
        const payload = buf.subarray(5, 4 + length - buf[4]);
        buf = buf.subarray(4 + length);
        if (payload[0] === 20) {
          // KEXINIT: cookie, then kex list, then the host-key list we record.
          let at = 17;
          at += 4 + payload.readUInt32BE(at);
          const len = payload.readUInt32BE(at);
          spec.clientHostKeyAlgorithms = payload.subarray(at + 4, at + 4 + len).toString().split(',');
        } else if (payload[0] === 30) {
          send(packet(Buffer.concat([Buffer.from([31]), str(spec.blob), str(randomBytes(32)), str(randomBytes(64))])));
        }
      }
    });
  });
}

describe('probeSshHostKey', () => {
  it('reads the ed25519 key a server presents, through banner lines and byte-by-byte delivery', async () => {
    const blob = ed25519Blob();
    const spec: FakeServer = { hostKeys: ['rsa-sha2-512', 'ssh-ed25519'], blob, banner: 'Welcome to the NAS\r\nAuthorized use only\r\n', trickle: true };
    const port = await fakeSsh(spec);
    const key = await probeSshHostKey('127.0.0.1', port, 5000);
    expect(key).toEqual({ algorithm: 'ssh-ed25519', key: blob.toString('base64'), fingerprint: fingerprintOf(blob) });
    expect(key.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    // The algorithm pinned later is the one the probe negotiated, by OUR preference order.
    expect(spec.clientHostKeyAlgorithms?.[0]).toBe('ssh-ed25519');
  });

  it('falls back to the server\'s RSA key under rsa-sha2-512 when it has no ed25519/ECDSA key', async () => {
    const blob = rsaBlob();
    const port = await fakeSsh({ hostKeys: ['ssh-rsa', 'rsa-sha2-512'], blob });
    const key = await probeSshHostKey('127.0.0.1', port, 5000);
    expect(key.algorithm).toBe('rsa-sha2-512');
    expect(keyTypeOfAlgorithm(key.algorithm)).toBe('ssh-rsa');
  });

  it('refuses a reply whose key is not of the negotiated type', async () => {
    const port = await fakeSsh({ hostKeys: ['ssh-ed25519'], blob: rsaBlob() });
    await expect(probeSshHostKey('127.0.0.1', port, 5000)).rejects.toMatchObject({ reason: 'unknown' });
  });

  it('tells "nothing listens" (network) from "something that is not SSH answered" (unknown)', async () => {
    const closed = await listen(() => {});
    servers.pop()!.close();
    await expect(probeSshHostKey('127.0.0.1', closed, 5000)).rejects.toMatchObject({ reason: 'network' });
    const http = await listen((socket) => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'));
    await expect(probeSshHostKey('127.0.0.1', http, 5000)).rejects.toMatchObject({ reason: 'unknown' });
  });

  it('gives up after the timeout when the server never answers', async () => {
    const silent = await listen(() => {});
    await expect(probeSshHostKey('127.0.0.1', silent, 200)).rejects.toMatchObject({ reason: 'network' });
  });
});
