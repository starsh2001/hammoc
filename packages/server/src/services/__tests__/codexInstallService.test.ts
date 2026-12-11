/**
 * Managed Codex install — stream download, sha512 verify, tar extract, rename (Story BS-41).
 *
 * The network is always injected; nothing here touches the npm registry. The real asset table
 * is asserted for SHAPE (sha512 integrity strings, version-consistent filenames, the npm
 * launcher's triples); behavior runs against fixture tarballs built in memory whose integrity
 * matches — the real tarballs are up to MANAGED_CODEX_DOWNLOAD_MB and belong nowhere near a unit test.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import {
  CodexInstallService,
  MANAGED_CODEX_ASSETS,
  MANAGED_CODEX_VERSION,
  getManagedCodexPath,
  getManagedCodexRoot,
  type ManagedCodexAsset,
} from '../codexInstallService.js';

const TRIPLE = 'x86_64-unknown-linux-musl';
const EXE = `package/vendor/${TRIPLE}/bin/codex`;

/** One ustar header + body. Names past 100 bytes go through the `prefix` field like npm's packer. */
function tarEntry(name: string, body: Buffer | string, type = '0', mode = 0o755): Buffer {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const header = Buffer.alloc(512);
  let base = name;
  let prefix = '';
  if (name.length > 100) {
    const cut = name.lastIndexOf('/', 155);
    prefix = name.slice(0, cut);
    base = name.slice(cut + 1);
  }
  header.write(base, 0, 100, 'utf8');
  header.write(mode.toString(8).padStart(7, '0'), 100);
  header.write('0000000', 108);
  header.write('0000000', 116);
  header.write(data.length.toString(8).padStart(11, '0'), 124);
  header.write('00000000000', 136);
  header.write('        ', 148);
  header.write(type, 156);
  header.write('ustar\u000000', 257, 'binary');
  header.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of header) sum += b;
  header.write(`${sum.toString(8).padStart(6, '0')}\u0000 `, 148, 'binary');
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, padding]);
}

function tgz(entries: Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

function integrityOf(buffer: Buffer): string {
  return `sha512-${createHash('sha512').update(buffer).digest('base64')}`;
}

const LONG_NAME = `package/vendor/${TRIPLE}/codex-resources/voice/lib/gstreamer-1.0/libgstaudioresample-with-a-long-name.so`;

function goodTarball(): Buffer {
  return tgz([
    tarEntry('package/package.json', '{"name":"@openai/codex"}', '0', 0o644),
    tarEntry(EXE, 'fake-codex-binary'),
    tarEntry(`package/vendor/${TRIPLE}/codex-resources/bwrap`, 'fake-bwrap'),
    tarEntry(LONG_NAME, 'long'),
  ]);
}

function assetsFor(archive: Buffer): Record<string, ManagedCodexAsset> {
  return { 'linux-x64': { file: 'codex-fixture-linux-x64.tgz', integrity: integrityOf(archive), triple: TRIPLE } };
}

/** A fetch answering `body` as a stream, in `chunkSize` pieces. */
function fetchReturning(body: Buffer, status = 200, chunkSize = 64): typeof fetch {
  return vi.fn(async () => {
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= body.length) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(body.subarray(offset, offset + chunkSize)));
        offset += chunkSize;
      },
    });
    return new Response(status === 200 ? stream : null, {
      status,
      headers: { 'content-length': String(body.length) },
    });
  }) as unknown as typeof fetch;
}

describe('codexInstallService', () => {
  let tmpHome: string;
  let codexHome: string;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-install-home-'));
    codexHome = path.join(tmpHome, '.codex');
    process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  const root = () => path.join(tmpHome, '.hammoc', 'bin', 'codex');

  function service(archive: Buffer, overrides: Partial<ConstructorParameters<typeof CodexInstallService>[0]> = {}) {
    return new CodexInstallService({
      fetchImpl: fetchReturning(archive),
      platform: 'linux',
      arch: 'x64',
      assets: assetsFor(archive),
      codexHome: () => codexHome,
      ...overrides,
    });
  }

  describe('pinned asset table', () => {
    it('covers the six published platforms with sha512 integrity and the launcher triples', () => {
      expect(Object.keys(MANAGED_CODEX_ASSETS).sort()).toEqual(
        ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64'],
      );
      for (const [key, asset] of Object.entries(MANAGED_CODEX_ASSETS)) {
        expect(asset.file).toBe(`codex-${MANAGED_CODEX_VERSION}-${key}.tgz`);
        expect(asset.integrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
      }
      expect(MANAGED_CODEX_ASSETS['win32-x64'].triple).toBe('x86_64-pc-windows-msvc');
      expect(MANAGED_CODEX_ASSETS['linux-arm64'].triple).toBe('aarch64-unknown-linux-musl');
      expect(MANAGED_CODEX_ASSETS['darwin-arm64'].triple).toBe('aarch64-apple-darwin');
    });

    it('places the executable under ~/.hammoc/bin/codex/<version>/vendor/<triple>/bin', () => {
      expect(getManagedCodexRoot()).toBe(root());
      expect(getManagedCodexPath('win32', 'x64')).toBe(
        path.join(root(), MANAGED_CODEX_VERSION, 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
      );
      expect(getManagedCodexPath('linux', 'x64')).toBe(
        path.join(root(), MANAGED_CODEX_VERSION, 'vendor', TRIPLE, 'bin', 'codex'),
      );
      expect(getManagedCodexPath('freebsd', 'x64')).toBeNull();
    });
  });

  describe('install', () => {
    it('downloads from the registry, verifies, and unpacks the tree with package/ stripped', async () => {
      const archive = goodTarball();
      const fetchImpl = fetchReturning(archive);
      const svc = service(archive, { fetchImpl });

      const result = await svc.install();

      const exe = path.join(root(), MANAGED_CODEX_VERSION, 'vendor', TRIPLE, 'bin', 'codex');
      expect(result).toEqual({ ok: true, binaryPath: exe });
      expect(fetchImpl).toHaveBeenCalledWith(
        'https://registry.npmjs.org/@openai/codex/-/codex-fixture-linux-x64.tgz',
        expect.objectContaining({ redirect: 'follow' }),
      );
      expect(await fs.readFile(exe, 'utf8')).toBe('fake-codex-binary');
      // ustar `prefix` names land at their full path
      expect(await fs.readFile(path.join(root(), MANAGED_CODEX_VERSION, LONG_NAME.replace(/^package\//, '')), 'utf8')).toBe('long');
      expect(existsSync(path.join(root(), MANAGED_CODEX_VERSION, 'package.json'))).toBe(true);
      // Only the version folder remains — no download, no staging
      expect(await fs.readdir(root())).toEqual([MANAGED_CODEX_VERSION]);
      expect(svc.installedPath()).toBe(exe);
      expect(svc.getState()).toEqual({ phase: 'idle' });
    });

    it('reports download progress against content-length while streaming', async () => {
      const archive = goodTarball();
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const fetchImpl = vi.fn(async () => {
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(new Uint8Array(archive.subarray(0, 100)));
              return;
            }
            await gate;
            controller.enqueue(new Uint8Array(archive.subarray(100)));
            controller.close();
          },
        });
        return new Response(stream, { headers: { 'content-length': String(archive.length) } });
      }) as unknown as typeof fetch;
      const svc = service(archive, { fetchImpl });

      const done = svc.install();
      expect(svc.getState().phase).toBe('downloading');
      await vi.waitFor(() => expect(svc.getState().receivedBytes).toBe(100));
      expect(svc.getState().totalBytes).toBe(archive.length);
      release();
      expect((await done).ok).toBe(true);
    });

    it('rejects bytes that do not match the pinned integrity and leaves nothing behind', async () => {
      const archive = goodTarball();
      const svc = service(archive, { assets: assetsFor(Buffer.from('other bytes')) });

      const result = await svc.install();

      expect(result).toEqual({ ok: false, reason: 'checksum-mismatch' });
      expect(await fs.readdir(root())).toEqual([]);
      expect(svc.installedPath()).toBeNull();
      expect(svc.getState()).toMatchObject({ phase: 'failed', reason: 'checksum-mismatch' });
    });

    it('answers download-failed on an HTTP error or a network throw', async () => {
      const archive = goodTarball();
      const notFound = await service(archive, { fetchImpl: fetchReturning(archive, 404) }).install();
      expect(notFound).toEqual({ ok: false, reason: 'download-failed', errorMessage: 'HTTP 404' });

      const thrown = await service(archive, {
        fetchImpl: vi.fn(async () => { throw new Error('getaddrinfo ENOTFOUND'); }) as unknown as typeof fetch,
      }).install();
      expect(thrown).toMatchObject({ ok: false, reason: 'download-failed', errorMessage: 'getaddrinfo ENOTFOUND' });
      expect(await fs.readdir(root())).toEqual([]);
    });

    it('abandons a download whose bytes stop arriving, and only then', async () => {
      const archive = goodTarball();
      const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(archive.subarray(0, 10)));
            init.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
          },
        });
        return new Response(stream);
      }) as unknown as typeof fetch;
      const svc = service(archive, { fetchImpl, stallTimeoutMs: 50 });

      const result = await svc.install();

      expect(result).toMatchObject({ ok: false, reason: 'download-failed' });
      expect((result as { errorMessage: string }).errorMessage).toMatch(/no data/);
      expect(await fs.readdir(root())).toEqual([]);
    });

    it('keeps going on a slow line that delivers within the stall window every time', async () => {
      const archive = goodTarball();
      const fetchImpl = vi.fn(async () => {
        let offset = 0;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (offset >= archive.length) return controller.close();
            await new Promise((r) => setTimeout(r, 5));
            controller.enqueue(new Uint8Array(archive.subarray(offset, offset + 256)));
            offset += 256;
          },
        });
        return new Response(stream);
      }) as unknown as typeof fetch;
      // Total time well past the stall window; each gap well inside it.
      const result = await service(archive, { fetchImpl, stallTimeoutMs: 40 }).install();
      expect(result.ok).toBe(true);
    });

    it('refuses an entry escaping the destination and cleans the staging folder', async () => {
      const archive = tgz([tarEntry(EXE, 'x'), tarEntry('package/../../evil', 'x')]);
      const svc = service(archive);

      const result = await svc.install();

      expect(result).toMatchObject({ ok: false, reason: 'write-failed' });
      expect((result as { errorMessage: string }).errorMessage).toMatch(/outside the destination/);
      expect(await fs.readdir(root())).toEqual([]);
      expect(existsSync(path.join(tmpHome, '.hammoc', 'bin', 'evil'))).toBe(false);
    });

    it('treats a tarball without the expected executable as a table bug (write-failed, nothing kept)', async () => {
      const archive = tgz([tarEntry('package/package.json', '{}')]);
      const result = await service(archive).install();
      expect(result).toMatchObject({ ok: false, reason: 'write-failed' });
      expect(await fs.readdir(root())).toEqual([]);
    });

    it('refuses link entries rather than following them', async () => {
      const archive = tgz([tarEntry(EXE, 'x'), tarEntry(`package/vendor/${TRIPLE}/link`, '', '2')]);
      const result = await service(archive).install();
      expect(result).toMatchObject({ ok: false, reason: 'write-failed' });
      expect(await fs.readdir(root())).toEqual([]);
    });

    it('joins an install already in flight instead of downloading twice', async () => {
      const archive = goodTarball();
      const fetchImpl = fetchReturning(archive);
      const svc = service(archive, { fetchImpl });

      const [a, b] = await Promise.all([svc.install(), svc.install()]);

      expect(a).toEqual(b);
      expect(a.ok).toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('does not re-download (or touch) a pinned copy that is already installed', async () => {
      const archive = goodTarball();
      await service(archive).install();
      const fetchImpl = fetchReturning(archive);

      const result = await service(archive, { fetchImpl }).install();

      expect(result.ok).toBe(true);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('answers unsupported-platform for a platform without a published tarball', async () => {
      const archive = goodTarball();
      const fetchImpl = fetchReturning(archive);
      const svc = service(archive, { fetchImpl, platform: 'freebsd' });

      expect(svc.isSupported()).toBe(false);
      expect(await svc.install()).toMatchObject({ ok: false, reason: 'unsupported-platform' });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(svc.getState()).toMatchObject({ phase: 'failed', reason: 'unsupported-platform' });
    });
  });

  describe('cleanup', () => {
    it('removes older versions and leftover transients, never the pinned folder', async () => {
      const archive = goodTarball();
      await fs.mkdir(path.join(root(), '0.150.0', 'vendor'), { recursive: true });
      await fs.mkdir(path.join(root(), `${MANAGED_CODEX_VERSION}.staging-999`), { recursive: true });
      await fs.writeFile(path.join(root(), `${MANAGED_CODEX_VERSION}.download-999.tgz`), 'partial');

      const svc = service(archive, { isProcessAlive: () => false }); // pid 999 crashed
      await svc.install(); // a successful install runs the cleanup

      expect(await fs.readdir(root())).toEqual([MANAGED_CODEX_VERSION]);
      await svc.cleanup();
      expect(svc.installedPath()).not.toBeNull();
    });

    // SR-A v2 #12: another server sharing this home runs an older pinned version — its folder
    // carries that server's in-use mark and must survive this server's boot cleanup.
    it("keeps an older version folder a running peer server marked as in use", async () => {
      const archive = goodTarball();
      const peer = 434343;
      const dead = 454545;
      await fs.mkdir(path.join(root(), '0.150.0', 'vendor'), { recursive: true });
      await fs.writeFile(path.join(root(), '0.150.0', `.in-use-${peer}`), '');
      await fs.mkdir(path.join(root(), '0.140.0', 'vendor'), { recursive: true });
      await fs.writeFile(path.join(root(), '0.140.0', `.in-use-${dead}`), ''); // that server is gone

      const svc = service(archive, { isProcessAlive: (pid) => pid === peer });
      await svc.install();

      expect((await fs.readdir(root())).sort()).toEqual(['0.150.0', MANAGED_CODEX_VERSION].sort());
      // This server marked its own folder, so a peer's cleanup spares it in turn.
      expect(await fs.readdir(path.join(root(), MANAGED_CODEX_VERSION))).toContain(`.in-use-${process.pid}`);
    });

    it("keeps a running peer server's in-progress transients (RU-08 v2 #4)", async () => {
      const archive = goodTarball();
      const peer = 424242;
      const peerStaging = `${MANAGED_CODEX_VERSION}.staging-${peer}`;
      const peerDownload = `${MANAGED_CODEX_VERSION}.download-${peer}.tgz`;
      await fs.mkdir(path.join(root(), peerStaging), { recursive: true });
      await fs.writeFile(path.join(root(), peerDownload), 'half');

      await service(archive, { isProcessAlive: (pid) => pid === peer }).install();

      expect((await fs.readdir(root())).sort()).toEqual([MANAGED_CODEX_VERSION, peerDownload, peerStaging].sort());
    });
  });

  describe('concurrent install from another server (RU-08 v2 #4)', () => {
    it('never deletes a copy a peer published while this one downloaded', async () => {
      const archive = goodTarball();
      const peerExe = path.join(root(), MANAGED_CODEX_VERSION, 'vendor', TRIPLE, 'bin', 'codex');
      const peerFile = path.join(root(), MANAGED_CODEX_VERSION, 'peer-running.lock');
      const inner = fetchReturning(archive);
      const fetchImpl = vi.fn(async (...args: Parameters<typeof fetch>) => {
        // The peer finishes its install (and starts running it) mid-download.
        await fs.mkdir(path.dirname(peerExe), { recursive: true });
        await fs.writeFile(peerExe, 'peer-binary');
        await fs.writeFile(peerFile, 'in use');
        return inner(...args);
      }) as unknown as typeof fetch;

      const result = await service(archive, { fetchImpl }).install();

      expect(result).toEqual({ ok: true, binaryPath: peerExe });
      expect(await fs.readFile(peerExe, 'utf8')).toBe('peer-binary');
      expect(existsSync(peerFile)).toBe(true);
      expect(await fs.readdir(root())).toEqual([MANAGED_CODEX_VERSION]); // own staging discarded
    });
  });

  describe('prepareOnBoot', () => {
    it('installs in the background for a user with an older managed copy', async () => {
      const archive = goodTarball();
      await fs.mkdir(path.join(root(), '0.150.0'), { recursive: true });
      const fetchImpl = fetchReturning(archive);
      const svc = service(archive, { fetchImpl });

      await svc.prepareOnBoot();

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(svc.installedPath()).not.toBeNull();
      expect(await fs.readdir(root())).toEqual([MANAGED_CODEX_VERSION]);
    });

    it('installs for a user signed in to the CLI (auth.json present)', async () => {
      const archive = goodTarball();
      await fs.mkdir(codexHome, { recursive: true });
      await fs.writeFile(path.join(codexHome, 'auth.json'), '{}');
      const fetchImpl = fetchReturning(archive);

      await service(archive, { fetchImpl }).prepareOnBoot();

      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('does nothing for a user who never used Codex', async () => {
      const archive = goodTarball();
      const fetchImpl = fetchReturning(archive);

      await service(archive, { fetchImpl }).prepareOnBoot();

      expect(fetchImpl).not.toHaveBeenCalled();
      expect(existsSync(root())).toBe(false);
    });

    it('only cleans up when the pinned copy is already present', async () => {
      const archive = goodTarball();
      await service(archive).install();
      await fs.mkdir(path.join(root(), '0.150.0'), { recursive: true });
      const fetchImpl = fetchReturning(archive);

      await service(archive, { fetchImpl }).prepareOnBoot();

      expect(fetchImpl).not.toHaveBeenCalled();
      expect(await fs.readdir(root())).toEqual([MANAGED_CODEX_VERSION]);
    });

    it('does not retry a failed boot install — the failure stays visible for [Install]', async () => {
      const archive = goodTarball();
      await fs.mkdir(path.join(root(), '0.150.0'), { recursive: true });
      const fetchImpl = fetchReturning(archive, 503);
      const svc = service(archive, { fetchImpl });

      await svc.prepareOnBoot();

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(svc.getState()).toMatchObject({ phase: 'failed', reason: 'download-failed' });
      // The old folder stays (nothing replaced it) and is never run in its place.
      expect(await fs.readdir(root())).toEqual(['0.150.0']);
      expect(svc.installedPath()).toBeNull();
    });
  });
});
