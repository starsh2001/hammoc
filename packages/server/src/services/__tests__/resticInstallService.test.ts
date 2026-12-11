/**
 * Managed restic install — download, verify, extract, write.
 *
 * The network is always injected; nothing here touches github.com. The real asset table is
 * asserted for SHAPE (release-published 64-hex digests, version-consistent filenames), and
 * behavior runs against injected fixture assets whose digests match fixture bytes — the
 * real archives are 10MB and belong nowhere near a unit test.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import {
  ResticInstallService,
  MANAGED_RESTIC_ASSETS,
  MANAGED_RESTIC_VERSION,
  MANAGED_RCLONE_ASSETS,
  MANAGED_RCLONE_VERSION,
  RCLONE_TOOL,
  getManagedResticPath,
  getManagedRclonePath,
  type ManagedResticAsset,
} from '../resticInstallService.js';

const BINARY_CONTENT = 'fake-restic-binary';

/** `printf 'fake-restic-binary' | bzip2 -c | base64` — a real bzip2 stream, tiny. */
const BZ2_FIXTURE = Buffer.from(
  'QlpoOTFBWSZTWTU2h+4AAAQRgAACOykcICAAMQDQAQJpmk8pyuisGpE3k+Q+LuSKcKEgam0P3A==',
  'base64',
);

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function fetchReturning(body: Buffer, status = 200): typeof fetch {
  return vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
  })) as unknown as typeof fetch;
}

async function zipFixture(entryName: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(entryName, BINARY_CONTENT);
  return zip.generateAsync({ type: 'nodebuffer' });
}

describe('resticInstallService', () => {
  let tmpHome: string;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'restic-install-home-'));
    process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  describe('asset table', () => {
    it('every entry carries a release-shaped digest and a version-consistent filename', () => {
      for (const [key, asset] of Object.entries(MANAGED_RESTIC_ASSETS)) {
        expect(asset.sha256, key).toMatch(/^[0-9a-f]{64}$/);
        expect(asset.file, key).toContain(MANAGED_RESTIC_VERSION);
        // Format must agree with the filename — a zip fed to the bz2 decoder fails at runtime.
        expect(asset.file.endsWith(asset.format === 'zip' ? '.zip' : '.bz2'), key).toBe(true);
      }
      // The platforms Hammoc documents. Growing this set means adding a digest from SHA256SUMS.
      expect(Object.keys(MANAGED_RESTIC_ASSETS).sort()).toEqual([
        'darwin-arm64',
        'darwin-x64',
        'linux-arm64',
        'linux-x64',
        'win32-x64',
      ]);
    });
  });

  describe('refusals', () => {
    it('answers unsupported-platform without touching the network', async () => {
      const fetchSpy = fetchReturning(Buffer.alloc(0));
      const service = new ResticInstallService({
        fetchImpl: fetchSpy,
        platform: 'win32',
        arch: 'arm64', // the release publishes no windows_arm64
      });
      const result = await service.install();
      expect(result).toEqual({
        ok: false,
        reason: 'unsupported-platform',
        errorMessage: 'win32/arm64',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('maps an HTTP error to download-failed', async () => {
      const service = new ResticInstallService({
        fetchImpl: fetchReturning(Buffer.alloc(0), 503),
        platform: 'win32',
        arch: 'x64',
      });
      const result = await service.install();
      expect(result).toEqual({ ok: false, reason: 'download-failed', errorMessage: 'HTTP 503' });
    });

    it('maps a network exception to download-failed', async () => {
      const service = new ResticInstallService({
        fetchImpl: vi.fn(async () => {
          throw new Error('getaddrinfo ENOTFOUND github.com');
        }) as unknown as typeof fetch,
        platform: 'win32',
        arch: 'x64',
      });
      const result = await service.install();
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('download-failed');
        expect(result.errorMessage).toContain('ENOTFOUND');
      }
    });

    it('refuses bytes whose digest does not match the pinned checksum, writing nothing', async () => {
      const service = new ResticInstallService({
        fetchImpl: fetchReturning(Buffer.from('not the release')),
        platform: 'win32',
        arch: 'x64',
      });
      const result = await service.install();
      expect(result).toEqual({ ok: false, reason: 'checksum-mismatch' });
      await expect(fs.access(getManagedResticPath('win32'))).rejects.toThrow();
    });
  });

  describe('install', () => {
    it('extracts the windows zip and lands restic.exe under ~/.hammoc/bin', async () => {
      const archive = await zipFixture(`restic_${MANAGED_RESTIC_VERSION}_windows_amd64.exe`);
      const assets: Record<string, ManagedResticAsset> = {
        'win32-x64': { file: 'fixture.zip', sha256: sha256(archive), format: 'zip' },
      };
      const service = new ResticInstallService({
        fetchImpl: fetchReturning(archive),
        platform: 'win32',
        arch: 'x64',
        assets,
      });

      const result = await service.install();
      const expected = path.join(tmpHome, '.hammoc', 'bin', 'restic.exe');
      expect(result).toEqual({ ok: true, binaryPath: expected });
      expect(await fs.readFile(expected, 'utf-8')).toBe(BINARY_CONTENT);
      // No half-written temp file left beside the real one.
      expect(await fs.readdir(path.dirname(expected))).toEqual(['restic.exe']);
    });

    it('decompresses the bz2 single-file asset for non-Windows platforms', async () => {
      const assets: Record<string, ManagedResticAsset> = {
        'linux-x64': { file: 'fixture.bz2', sha256: sha256(BZ2_FIXTURE), format: 'bz2' },
      };
      const service = new ResticInstallService({
        fetchImpl: fetchReturning(BZ2_FIXTURE),
        platform: 'linux',
        arch: 'x64',
        assets,
      });

      const result = await service.install();
      const expected = path.join(tmpHome, '.hammoc', 'bin', 'restic');
      expect(result).toEqual({ ok: true, binaryPath: expected });
      expect(await fs.readFile(expected, 'utf-8')).toBe(BINARY_CONTENT);
      if (process.platform !== 'win32') {
        // Executable bit — meaningless on an NTFS test host, load-bearing everywhere else.
        const mode = (await fs.stat(expected)).mode;
        expect(mode & 0o111).not.toBe(0);
      }
    });

    it('replaces an existing managed binary in place', async () => {
      const target = getManagedResticPath('win32');
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, 'old-binary');

      const archive = await zipFixture('restic.exe');
      const assets: Record<string, ManagedResticAsset> = {
        'win32-x64': { file: 'fixture.zip', sha256: sha256(archive), format: 'zip' },
      };
      const service = new ResticInstallService({
        fetchImpl: fetchReturning(archive),
        platform: 'win32',
        arch: 'x64',
        assets,
      });

      expect((await service.install()).ok).toBe(true);
      expect(await fs.readFile(target, 'utf-8')).toBe(BINARY_CONTENT);
    });

    it('a second install() during the download JOINS it — one fetch, one shared result', async () => {
      const archive = await zipFixture('restic.exe');
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fetchSpy = vi.fn(async () => {
        await gate;
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () =>
            archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength),
        };
      }) as unknown as typeof fetch;
      const assets: Record<string, ManagedResticAsset> = {
        'win32-x64': { file: 'fixture.zip', sha256: sha256(archive), format: 'zip' },
      };
      const service = new ResticInstallService({
        fetchImpl: fetchSpy,
        platform: 'win32',
        arch: 'x64',
        assets,
      });

      const first = service.install();
      const second = service.install();
      release();
      const [a, b] = await Promise.all([first, second]);
      expect(a).toEqual(b);
      expect(a.ok).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // After settling, the latch is open again — a retry is a NEW download, not a stale join.
      const again = await service.install();
      expect(again.ok).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('network-storage connector (rclone, Story BS-23)', () => {
    it('asset table: five platforms, all zip, release-shaped digests, version-consistent names', () => {
      expect(Object.keys(MANAGED_RCLONE_ASSETS).sort()).toEqual(Object.keys(MANAGED_RESTIC_ASSETS).sort());
      for (const [key, asset] of Object.entries(MANAGED_RCLONE_ASSETS)) {
        expect(asset.sha256, key).toMatch(/^[0-9a-f]{64}$/);
        expect(asset.file, key).toContain(MANAGED_RCLONE_VERSION);
        expect(asset.format, key).toBe('zip');
      }
    });

    it('extracts the executable from the versioned folder inside the rclone zip', async () => {
      // The real archive layout: `rclone-v1.75.1-linux-amd64/{rclone,README.txt,rclone.1,…}`.
      const zip = new JSZip();
      zip.file(`rclone-v${MANAGED_RCLONE_VERSION}-linux-amd64/README.txt`, 'docs');
      zip.file(`rclone-v${MANAGED_RCLONE_VERSION}-linux-amd64/rclone.1`, 'man page');
      zip.file(`rclone-v${MANAGED_RCLONE_VERSION}-linux-amd64/rclone`, BINARY_CONTENT);
      const archive = await zip.generateAsync({ type: 'nodebuffer' });
      const service = new ResticInstallService({
        fetchImpl: fetchReturning(archive),
        platform: 'linux',
        arch: 'x64',
        tool: RCLONE_TOOL,
        assets: { 'linux-x64': { file: 'fixture.zip', sha256: sha256(archive), format: 'zip' } },
      });

      const result = await service.install();
      const expected = path.join(tmpHome, '.hammoc', 'bin', 'rclone');
      expect(result).toEqual({ ok: true, binaryPath: expected });
      expect(await fs.readFile(expected, 'utf-8')).toBe(BINARY_CONTENT);
      // restic's managed file is untouched — the two tools share the folder, not the file.
      await expect(fs.access(getManagedResticPath('linux'))).rejects.toThrow();
    });

    it('on Windows picks rclone.exe, not a doc file that happens to sort first', async () => {
      const zip = new JSZip();
      zip.file(`rclone-v${MANAGED_RCLONE_VERSION}-windows-amd64/README.html`, 'docs');
      zip.file(`rclone-v${MANAGED_RCLONE_VERSION}-windows-amd64/rclone.exe`, BINARY_CONTENT);
      const archive = await zip.generateAsync({ type: 'nodebuffer' });
      const service = new ResticInstallService({
        fetchImpl: fetchReturning(archive),
        platform: 'win32',
        arch: 'x64',
        tool: RCLONE_TOOL,
        assets: { 'win32-x64': { file: 'fixture.zip', sha256: sha256(archive), format: 'zip' } },
      });
      expect(await service.install()).toEqual({ ok: true, binaryPath: getManagedRclonePath('win32') });
      expect(await fs.readFile(getManagedRclonePath('win32'), 'utf-8')).toBe(BINARY_CONTENT);
    });
  });

  describe('getManagedResticPath', () => {
    it('honours the home override and the platform executable suffix', () => {
      expect(getManagedResticPath('win32')).toBe(
        path.join(tmpHome, '.hammoc', 'bin', 'restic.exe'),
      );
      expect(getManagedResticPath('linux')).toBe(path.join(tmpHome, '.hammoc', 'bin', 'restic'));
    });
  });
});
