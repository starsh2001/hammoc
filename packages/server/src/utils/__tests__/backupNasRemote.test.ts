/**
 * Story BS-23: the NAS remote definition — pure module, measured constants.
 *
 * Two things are pinned: the repository string and env entries agree on ONE remote name,
 * and the obscure encoding is byte-compatible with rclone's (the key is rclone's own; a
 * round-trip through `rclone reveal` was measured on 1.75.1 — here the decode side is
 * replayed in-process so the test needs no binary).
 */

import { describe, it, expect } from 'vitest';
import { createDecipheriv } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { BackupNasDestination } from '@hammoc/shared';
import { generateKeyPairSync } from 'node:crypto';
import {
  NAS_REMOTE_NAME,
  buildNasHostKeyEnv,
  buildNasRemoteEnv,
  buildNasRepositoryPath,
  emptyRcloneConfigPath,
  nasKnownHostsLine,
  nasRepositoryKey,
  normalizeNasHostKey,
  obscureRclonePassword,
} from '../backupNasRemote.js';
import { fingerprintOf } from '../sshHostKeyProbe.js';

const SFTP: BackupNasDestination = {
  kind: 'nas',
  protocol: 'sftp',
  address: 'nas.local',
  port: 2222,
  user: 'backup',
  path: '/volume1/hammoc/',
};

/** rclone's `reveal`, replayed: same public key, IV is the first 16 bytes. */
function reveal(obscured: string): string {
  const raw = Buffer.from(obscured, 'base64url');
  const key = Buffer.from('9c935b48730a554d6bfd7c63c886a92bd390198eb8128afbf4de162b8b95f638', 'hex');
  const decipher = createDecipheriv('aes-256-ctr', key, raw.subarray(0, 16));
  return Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString('utf8');
}

describe('backupNasRemote', () => {
  it('is a pure module — no child_process, no rclone invocation (Hammoc never runs rclone)', () => {
    const source = fs.readFileSync(fileURLToPath(new URL('../backupNasRemote.ts', import.meta.url)), 'utf-8');
    expect(source).not.toMatch(/child_process|spawn\(|execFile/);
  });

  it('repository string and env entries share the one remote name', () => {
    expect(buildNasRepositoryPath(SFTP, 'machine-1')).toBe(`rclone:${NAS_REMOTE_NAME}:/volume1/hammoc/hammoc/machine-1`);
    const keys = Object.keys(buildNasRemoteEnv(SFTP));
    for (const key of keys) expect(key.startsWith(`RCLONE_CONFIG_${NAS_REMOTE_NAME.toUpperCase()}_`)).toBe(true);
  });

  it('keeps a leading slash (absolute vs. login-relative) and tolerates an empty or backslashed path', () => {
    expect(buildNasRepositoryPath({ ...SFTP, path: 'backups' }, 'm')).toBe('rclone:hammocnas:backups/hammoc/m');
    expect(buildNasRepositoryPath({ ...SFTP, path: undefined }, 'm')).toBe('rclone:hammocnas:hammoc/m');
    // `/` alone is the storage root — absolute, never the login folder.
    expect(buildNasRepositoryPath({ ...SFTP, path: '/' }, 'm')).toBe('rclone:hammocnas:/hammoc/m');
    expect(buildNasRepositoryPath({ ...SFTP, path: '\\' }, 'm')).toBe('rclone:hammocnas:/hammoc/m');
    expect(buildNasRepositoryPath({ ...SFTP, path: '//share/' }, 'm')).toBe('rclone:hammocnas:/share/hammoc/m');
    expect(buildNasRepositoryPath({ ...SFTP, path: 'a\\b\\' }, 'm')).toBe('rclone:hammocnas:a/b/hammoc/m');
  });

  it('maps host/port for ftp+sftp and url/vendor for webdav; password only when given', () => {
    expect(buildNasRemoteEnv(SFTP, 'OBSCURED')).toEqual({
      RCLONE_CONFIG_HAMMOCNAS_TYPE: 'sftp',
      RCLONE_CONFIG_HAMMOCNAS_USER: 'backup',
      RCLONE_CONFIG_HAMMOCNAS_HOST: 'nas.local',
      RCLONE_CONFIG_HAMMOCNAS_PORT: '2222',
      RCLONE_CONFIG_HAMMOCNAS_PASS: 'OBSCURED',
    });
    const webdav = buildNasRemoteEnv({ kind: 'nas', protocol: 'webdav', address: 'https://nas.local:5006/dav', user: 'u' });
    expect(webdav).toEqual({
      RCLONE_CONFIG_HAMMOCNAS_TYPE: 'webdav',
      RCLONE_CONFIG_HAMMOCNAS_USER: 'u',
      RCLONE_CONFIG_HAMMOCNAS_URL: 'https://nas.local:5006/dav',
      RCLONE_CONFIG_HAMMOCNAS_VENDOR: 'other',
    });
    expect(buildNasRemoteEnv({ ...SFTP, port: undefined })).not.toHaveProperty('RCLONE_CONFIG_HAMMOCNAS_PORT');
  });

  it('obscure is rclone-compatible: random IV, reversible with rclone\'s key, never the plaintext', () => {
    const plain = 'nas pass!1 한글';
    const a = obscureRclonePassword(plain);
    const b = obscureRclonePassword(plain);
    expect(a).not.toBe(b); // fresh IV each time
    expect(a).not.toContain(plain);
    expect(reveal(a)).toBe(plain);
    expect(reveal(b)).toBe(plain);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/); // unpadded base64url, as rclone emits
  });

  it('empty config path is the bare device name on Windows (\\\\.\\nul is rejected by rclone)', () => {
    expect(emptyRcloneConfigPath('win32')).toBe('NUL');
    expect(emptyRcloneConfigPath('linux')).toBe('/dev/null');
  });
});

// RU-13.4 v2 #27: the key the "repositories seen here" record uses must tell NAS locations apart.
describe('nasRepositoryKey', () => {
  const FTP: BackupNasDestination = { kind: 'nas', protocol: 'ftp', address: '192.168.0.10', user: 'alice' };

  it('tells apart two NAS behind the same (empty) folder — the repository string cannot', () => {
    const other: BackupNasDestination = { kind: 'nas', protocol: 'sftp', address: '192.168.0.20', port: 2222, user: 'bob' };
    expect(buildNasRepositoryPath(FTP, 'm1')).toBe(buildNasRepositoryPath(other, 'm1'));
    expect(nasRepositoryKey(FTP, 'm1')).not.toBe(nasRepositoryKey(other, 'm1'));
  });

  it('differs when only the protocol, the server, the port or the account differs', () => {
    const base = nasRepositoryKey(FTP, 'm1');
    expect(nasRepositoryKey({ ...FTP, protocol: 'sftp' }, 'm1')).not.toBe(base);
    expect(nasRepositoryKey({ ...FTP, address: '192.168.0.11' }, 'm1')).not.toBe(base);
    expect(nasRepositoryKey({ ...FTP, port: 2121 }, 'm1')).not.toBe(base);
    expect(nasRepositoryKey({ ...FTP, user: 'bob' }, 'm1')).not.toBe(base);
    expect(nasRepositoryKey({ ...FTP, path: 'other' }, 'm1')).not.toBe(base);
    expect(nasRepositoryKey(FTP, 'm2')).not.toBe(base);
  });

  it('gives one place one key — default port, host case and spacing, IPv6 brackets', () => {
    expect(nasRepositoryKey({ ...FTP, port: 21 }, 'm1')).toBe(nasRepositoryKey(FTP, 'm1'));
    expect(nasRepositoryKey({ ...FTP, protocol: 'sftp', port: 22 }, 'm1')).toBe(
      nasRepositoryKey({ ...FTP, protocol: 'sftp' }, 'm1'),
    );
    expect(nasRepositoryKey({ ...FTP, address: ' NAS.Local ' }, 'm1')).toBe(nasRepositoryKey({ ...FTP, address: 'nas.local' }, 'm1'));
    expect(nasRepositoryKey({ ...FTP, address: '[fd00::1]' }, 'm1')).toBe(nasRepositoryKey({ ...FTP, address: 'fd00::1' }, 'm1'));
    expect(nasRepositoryKey({ ...FTP, path: 'backups/' }, 'm1')).toBe(nasRepositoryKey({ ...FTP, path: 'backups' }, 'm1'));
  });

  it('keeps the absolute-vs-login-folder distinction of the folder', () => {
    expect(nasRepositoryKey({ ...FTP, path: '/backups' }, 'm1')).not.toBe(nasRepositoryKey({ ...FTP, path: 'backups' }, 'm1'));
  });

  it('reads a WebDAV URL in its parsed form, keeping the path', () => {
    const dav: BackupNasDestination = { kind: 'nas', protocol: 'webdav', address: 'https://NAS.local:443/dav/', user: 'u' };
    expect(nasRepositoryKey(dav, 'm1')).toBe(nasRepositoryKey({ ...dav, address: 'https://nas.local/dav' }, 'm1'));
    expect(nasRepositoryKey(dav, 'm1')).not.toBe(nasRepositoryKey({ ...dav, address: 'https://nas.local/other' }, 'm1'));
  });

  it('leaves the pinned host key out — a changed key is the identity check, not a new place', () => {
    const sftp: BackupNasDestination = { ...FTP, protocol: 'sftp' };
    expect(nasRepositoryKey({ ...sftp, hostKey: { algorithm: 'ssh-ed25519', key: 'AAAA', fingerprint: 'SHA256:x' } }, 'm1')).toBe(
      nasRepositoryKey(sftp, 'm1'),
    );
  });
});

describe('host-key pin (BS-23, SFTP trust on first use)', () => {
  const str = (b: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  const blob = Buffer.concat([
    str(Buffer.from('ssh-ed25519')),
    str(generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)),
  ]);
  const hostKey = { algorithm: 'ssh-ed25519', key: blob.toString('base64'), fingerprint: fingerprintOf(blob) };

  it('writes the known_hosts host ALWAYS as [host]:port — the one form rclone parses for names, IPv4 and IPv6', () => {
    const key = hostKey.key;
    expect(nasKnownHostsLine({ ...SFTP, hostKey })).toBe(`[nas.local]:2222 ssh-ed25519 ${key}\n`);
    expect(nasKnownHostsLine({ ...SFTP, port: undefined, hostKey })).toBe(`[nas.local]:22 ssh-ed25519 ${key}\n`);
    // A bare `[fd00::5]` (knownhosts.Normalize's port-22 form) makes rclone reject the whole
    // file ("couldn't parse known_hosts_file" — measured on 1.75.1); typed with or without
    // brackets, the address lands in the one parseable form.
    expect(nasKnownHostsLine({ ...SFTP, port: 22, address: 'fd00::5', hostKey })).toBe(`[fd00::5]:22 ssh-ed25519 ${key}\n`);
    expect(nasKnownHostsLine({ ...SFTP, port: undefined, address: '[fd00::5]', hostKey })).toBe(`[fd00::5]:22 ssh-ed25519 ${key}\n`);
    // No confirmed key, or not SFTP: an empty pin — which refuses every server.
    expect(nasKnownHostsLine(SFTP)).toBe('');
    expect(nasKnownHostsLine({ ...SFTP, protocol: 'ftp', hostKey })).toBe('');
  });

  it('brackets a bare IPv6 SFTP host for rclone (whose dial refuses "too many colons")', () => {
    expect(buildNasRemoteEnv({ ...SFTP, address: 'fd00::5' }).RCLONE_CONFIG_HAMMOCNAS_HOST).toBe('[fd00::5]');
    expect(buildNasRemoteEnv({ ...SFTP, address: '[fd00::5]' }).RCLONE_CONFIG_HAMMOCNAS_HOST).toBe('[fd00::5]');
    expect(buildNasRemoteEnv({ ...SFTP, address: 'nas.local' }).RCLONE_CONFIG_HAMMOCNAS_HOST).toBe('nas.local');
  });

  it('pins SFTP to the known_hosts file and the confirmed algorithm; other protocols get nothing', () => {
    expect(buildNasHostKeyEnv({ ...SFTP, hostKey }, '/k')).toEqual({
      RCLONE_CONFIG_HAMMOCNAS_KNOWN_HOSTS_FILE: '/k',
      RCLONE_CONFIG_HAMMOCNAS_HOST_KEY_ALGORITHMS: 'ssh-ed25519',
    });
    // Unconfirmed SFTP still names the (empty) file — never "accept any key".
    expect(buildNasHostKeyEnv(SFTP, '/empty')).toEqual({ RCLONE_CONFIG_HAMMOCNAS_KNOWN_HOSTS_FILE: '/empty' });
    expect(buildNasHostKeyEnv({ ...SFTP, protocol: 'webdav' }, '/k')).toEqual({});
  });

  it('accepts a submitted key only when its blob carries the algorithm\'s key type, and re-derives the fingerprint', () => {
    expect(normalizeNasHostKey({ algorithm: 'ssh-ed25519', key: hostKey.key })).toEqual(hostKey);
    expect(normalizeNasHostKey({ algorithm: 'rsa-sha2-512', key: hostKey.key })).toBeNull();
    expect(normalizeNasHostKey({ algorithm: 'ssh-dss', key: hostKey.key })).toBeNull();
    expect(normalizeNasHostKey({ algorithm: 'ssh-ed25519', key: 'not base64!' })).toBeNull();
  });
});
