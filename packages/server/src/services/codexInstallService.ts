/**
 * Managed Codex install — download the pinned Codex release into `~/.hammoc/bin/codex/<version>/`
 * (Story BS-41).
 *
 * The Claude engine runs the CLI its Agent SDK dependency ships, so it is pinned to the version
 * Hammoc was verified against. Codex used to run whatever `codex` the user had on PATH, at any
 * version. This module closes that asymmetry: Hammoc fetches the platform tarball the npm
 * registry publishes for ONE verified version and runs only that copy. It talks to the registry
 * directly — never through npm or another package manager (the restic precedent: a package
 * manager reported success while leaving no command behind).
 *
 * ## Trust model
 *
 * The version is PINNED and each platform tarball's `dist.integrity` (sha512) is a code
 * constant, copied from the registry's package metadata. Transport (HTTPS to the registry) is
 * therefore not the only line of defense: a mismatching digest aborts the install before
 * anything is extracted. Bumping the version means re-collecting every integrity value —
 * never edit one without the other.
 *
 * ## Why not the restic pipeline
 *
 * restic and rclone are one 9–13MB file, read whole into memory. Codex is a tarball of up to
 * {@link MANAGED_CODEX_DOWNLOAD_MB}MB unpacking to a folder tree two to three times that size (the
 * measured figures per version live in tests/integration/codex-upstream-contract.md), so it streams: download → hash → temp file, then
 * temp file → gunzip → tar entries → staging folder → rename. Nothing holds the archive in
 * memory, and a slow line is cut only when bytes stop arriving, never by total duration.
 *
 * ## Boundaries
 *
 * This module knows nothing about invoking codex. The resolver (`codexCliService`) asks
 * {@link getManagedCodexPath} where the executable lives and trusts its existence alone — the
 * executable only appears through the final rename, so a crash mid-install can never leave a
 * half tree at a path the resolver believes in.
 */

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { createGunzip } from 'node:zlib';
import type { CodexInstallFailureReason, CodexInstallState } from '@hammoc/shared';
import { createLogger } from '../utils/logger.js';

const log = createLogger('codexInstallService');

/** Same override every other `~/.hammoc` consumer honours (test isolation, one name). */
const HOME_OVERRIDE_ENV = 'HAMMOC_HOME_OVERRIDE';

/**
 * The pinned release. 0.164.0 is the version the codex-upstream-contract probes last ran against
 * (2026-10-24 re-run, every earlier measurement re-checked). A bump re-runs those probes — the
 * default question mode rides an under-development feature (codex-upstream-contract.md, "Bumping").
 */
export const MANAGED_CODEX_VERSION = '0.164.0';

/**
 * The largest of the pinned version's six platform tarballs, in MB (10^6 bytes), rounded to what
 * every text that states the download size says ("a download of up to about N MB"): the MCP install
 * tool's description is built from it, and the screen copy and manual §1.2 · §2.27 are tested to say
 * the same N. 0.164.0 measured 140.7–172.9MB (codex-upstream-contract.md). Bumping the version means
 * re-measuring the tarballs and updating this with them (codex-upstream-contract.md, "Bumping").
 */
export const MANAGED_CODEX_DOWNLOAD_MB = 170;

/** Where the platform tarballs live. The asset's `file` is appended. */
const REGISTRY_BASE_URL = 'https://registry.npmjs.org/@openai/codex/-';

/**
 * A download that receives no bytes for this long is abandoned. There is deliberately no
 * total-duration cap: a slow line that keeps delivering finishes, however long it takes.
 */
const STALL_TIMEOUT_MS = 60_000;

/** One platform's tarball: registry filename, published integrity, and its vendor triple. */
export interface ManagedCodexAsset {
  file: string;
  /** `sha512-<base64>` — the registry's `dist.integrity` for this tarball. */
  integrity: string;
  /** The folder under `vendor/` holding `bin/codex(.exe)` (the npm launcher's own table). */
  triple: string;
}

/**
 * `platform-arch` → tarball, for every platform the npm package publishes. Integrity values are
 * from `npm view @openai/codex@0.164.0-<platform> dist.integrity`, fetched 2026-10-24.
 */
export const MANAGED_CODEX_ASSETS: Record<string, ManagedCodexAsset> = {
  'win32-x64': {
    file: `codex-${MANAGED_CODEX_VERSION}-win32-x64.tgz`,
    integrity: 'sha512-urWPhwh9YavuoAPIkmVYKBTtd5OtGVL4Ki0Fb28dhK/Mz6Pt4LSy+gbRrZFz5+RXrw9ubvXuXDCcd8beYcWhDg==',
    triple: 'x86_64-pc-windows-msvc',
  },
  'win32-arm64': {
    file: `codex-${MANAGED_CODEX_VERSION}-win32-arm64.tgz`,
    integrity: 'sha512-Zkzt8HNmB/vOnlDo5D7IOlrt5rHaxYQB7iGbNP7bHcXZtrk6gaD7UriwaieGYJpcf8DqAT/0tqzY4xbs8ZwbmQ==',
    triple: 'aarch64-pc-windows-msvc',
  },
  'darwin-x64': {
    file: `codex-${MANAGED_CODEX_VERSION}-darwin-x64.tgz`,
    integrity: 'sha512-lIe+udnguPGzBezkgbkj2Eaz0YqOhNXT7jja136Fj0sXfI+UKNS2icmaK14GcoRAgeVEpDTtC1ftamWBPmD1zg==',
    triple: 'x86_64-apple-darwin',
  },
  'darwin-arm64': {
    file: `codex-${MANAGED_CODEX_VERSION}-darwin-arm64.tgz`,
    integrity: 'sha512-pDizgOUAtq3/k3AbUFHbaU19WpYKCja+oFpNSTLKrDQj4lTUNSDuTPJip4uQVn2/1EipQdpQrGMOQBVuI1znAA==',
    triple: 'aarch64-apple-darwin',
  },
  'linux-x64': {
    file: `codex-${MANAGED_CODEX_VERSION}-linux-x64.tgz`,
    integrity: 'sha512-XLAoaWsGOT2khzl+P4FYDPTkzAr9W0VFXFaVkqlFdkM0soa1gH/4S0wSD57Ek3HHwkirAEGz2/Mwehseh+l5Mg==',
    triple: 'x86_64-unknown-linux-musl',
  },
  'linux-arm64': {
    file: `codex-${MANAGED_CODEX_VERSION}-linux-arm64.tgz`,
    integrity: 'sha512-LL5iTQjyDL4YRX44EWqhIfEQ5uGnmgxkQBJSxjZSeJ8L1Og83pdlzUJW/PRJ76oaVwOVgh6HXwuPEiBNEHU4lg==',
    triple: 'aarch64-unknown-linux-musl',
  },
};

export type CodexInstallResult =
  | { ok: true; binaryPath: string }
  | { ok: false; reason: CodexInstallFailureReason; errorMessage?: string };

/** Injection seams — tests swap the network, the platform and the timing, never the verification. */
export interface CodexInstallDeps {
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Test-only asset override, so a fixture tarball can carry a matching integrity. */
  assets?: Record<string, ManagedCodexAsset>;
  version?: string;
  stallTimeoutMs?: number;
  /** Where the CLI keeps its credentials — the "was using Codex" signal. Default: CODEX_HOME or ~/.codex. */
  codexHome?: () => string;
  /** Whether a process id is running — decides whose transients cleanup may remove. */
  isProcessAlive?: (pid: number) => boolean;
}

/** `process.kill(pid, 0)` probes without signalling; EPERM means alive but not ours. */
function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The owning pid of a per-process transient (`<ver>.download-<pid>.tgz`, `<ver>.staging-<pid>`). */
const TRANSIENT = /\.(?:download|staging)-(\d+)(?:\.tgz)?$/;

/**
 * A running server's mark inside the version folder it runs (`<version>/.in-use-<pid>`), so a
 * server with a different pinned version sharing this home does not delete it under the running
 * one (SR-A v2 #12). A mark whose process is gone is ignored, like a dead transient.
 */
const IN_USE = /^\.in-use-(\d+)$/;

/** `~/.hammoc/bin/codex` — every version folder and transient download lives here. */
export function getManagedCodexRoot(): string {
  const override = process.env[HOME_OVERRIDE_ENV];
  const home = override && override.length > 0 ? override : os.homedir();
  return path.join(home, '.hammoc', 'bin', 'codex');
}

/** The executable inside one unpacked tarball folder (a version folder or its staging twin). */
function executableIn(dir: string, asset: ManagedCodexAsset, platform: NodeJS.Platform): string {
  return path.join(dir, 'vendor', asset.triple, 'bin', platform === 'win32' ? 'codex.exe' : 'codex');
}

/**
 * The pinned copy's executable — `~/.hammoc/bin/codex/<version>/vendor/<triple>/bin/codex(.exe)` —
 * or null when this platform has no published tarball. Says nothing about whether it exists.
 */
export function getManagedCodexPath(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const asset = MANAGED_CODEX_ASSETS[`${platform}-${arch}`];
  return asset ? executableIn(path.join(getManagedCodexRoot(), MANAGED_CODEX_VERSION), asset, platform) : null;
}

/** A version folder name (`0.159.3`, `0.163.0-alpha.5`) — never a transient `.staging`/`.download`. */
const VERSION_DIR = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

class CodexInstallService {
  private readonly fetchImpl: typeof fetch;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly assets: Record<string, ManagedCodexAsset>;
  private readonly version: string;
  private readonly stallTimeoutMs: number;
  private readonly codexHome: () => string;
  private readonly isProcessAlive: (pid: number) => boolean;

  private state: CodexInstallState = { phase: 'idle' };

  /**
   * At most one install at a time. A second click, or a click during the boot-time install,
   * JOINS the running one — both want the same folder, and two writers into it must not happen.
   */
  private inFlight: Promise<CodexInstallResult> | null = null;

  constructor(deps: CodexInstallDeps = {}) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.platform = deps.platform ?? process.platform;
    this.arch = deps.arch ?? process.arch;
    this.assets = deps.assets ?? MANAGED_CODEX_ASSETS;
    this.version = deps.version ?? MANAGED_CODEX_VERSION;
    this.stallTimeoutMs = deps.stallTimeoutMs ?? STALL_TIMEOUT_MS;
    this.codexHome = deps.codexHome ?? (() => process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
    this.isProcessAlive = deps.isProcessAlive ?? defaultIsProcessAlive;
  }

  private get asset(): ManagedCodexAsset | undefined {
    return this.assets[`${this.platform}-${this.arch}`];
  }

  isSupported(): boolean {
    return this.asset !== undefined;
  }

  /** The pinned executable if it is installed, else null. */
  installedPath(): string | null {
    const asset = this.asset;
    if (!asset) return null;
    const target = executableIn(path.join(getManagedCodexRoot(), this.version), asset, this.platform);
    return existsSync(target) ? target : null;
  }

  getState(): CodexInstallState {
    return { ...this.state };
  }

  /** Download, verify, extract, rename. Every failure is a value — this never throws. */
  install(): Promise<CodexInstallResult> {
    if (!this.inFlight) {
      // Visible before the first await, so a status read right after the click already
      // says "installing" rather than the previous idle/failed.
      if (this.asset) this.state = { phase: 'downloading', receivedBytes: 0 };
      this.inFlight = this.run()
        .catch((err: unknown): CodexInstallResult => ({
          ok: false,
          reason: 'write-failed',
          errorMessage: err instanceof Error ? err.message : String(err),
        }))
        .then(async (result) => {
          if (result.ok) await this.markInUse();
          this.state = result.ok
            ? { phase: 'idle' }
            : { phase: 'failed', reason: result.reason, errorMessage: result.errorMessage };
          return result;
        })
        .finally(() => {
          this.inFlight = null;
        });
    }
    return this.inFlight;
  }

  /**
   * Boot-time preparation (AC15–18), fire-and-forget from the server start. With the pinned
   * copy present only stale entries are removed; without it, a user who was already using
   * Codex — an older managed copy on disk, or a CLI credential file — gets the pinned version
   * downloaded in the background. Anyone else sees the [Install] button on first use. A failed
   * install is logged and exposed through the status, never retried here.
   */
  async prepareOnBoot(): Promise<void> {
    if (!this.asset) return;
    if (this.installedPath()) {
      await this.markInUse();
      await this.cleanup();
      return;
    }
    if (!(await this.wasUsingCodex())) return;
    log.info(`pinned codex ${this.version} missing for an existing Codex user — installing in the background`);
    const result = await this.install();
    if (!result.ok) {
      log.warn(`boot-time codex install failed: ${result.reason}${result.errorMessage ? ` (${result.errorMessage})` : ''}`);
    }
  }

  private async wasUsingCodex(): Promise<boolean> {
    try {
      const entries = await fs.readdir(getManagedCodexRoot(), { withFileTypes: true });
      if (entries.some((e) => e.isDirectory() && VERSION_DIR.test(e.name))) return true;
    } catch {
      /* no managed root yet */
    }
    return existsSync(path.join(this.codexHome(), 'auth.json'));
  }

  /**
   * Remove everything under the managed root except the pinned version folder: older version
   * folders, and transients a crash left behind. The pinned folder is never touched, and
   * neither is a transient whose owning process is still running — another server sharing
   * this home mid-install (RU-08 v2 #4), nor an older version folder another running server
   * marked as its own (SR-A v2 #12 — on Linux/macOS it vanished under that server's next turn,
   * on Windows the exe lock left a half-deleted tree). Failures (a Windows file lock) are logged
   * and retried on the next boot.
   */
  async cleanup(): Promise<void> {
    const root = getManagedCodexRoot();
    let names: string[];
    try {
      names = await fs.readdir(root);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === this.version) continue;
      const owner = name.match(TRANSIENT);
      if (owner && Number(owner[1]) !== process.pid && this.isProcessAlive(Number(owner[1]))) continue;
      if (VERSION_DIR.test(name) && (await this.inUseByAnotherServer(path.join(root, name)))) continue;
      try {
        await fs.rm(path.join(root, name), { recursive: true, force: true });
        log.info(`removed stale managed codex entry: ${name}`);
      } catch (err) {
        log.warn(`could not remove stale managed codex entry ${name} (retried next boot):`, err instanceof Error ? err.message : String(err));
      }
    }
  }

  /** Mark the pinned folder as run by this server (see IN_USE), dropping dead servers' marks. Best-effort. */
  private async markInUse(): Promise<void> {
    const dir = path.join(getManagedCodexRoot(), this.version);
    try {
      await fs.writeFile(path.join(dir, `.in-use-${process.pid}`), '');
      for (const name of await fs.readdir(dir)) {
        const pid = Number(name.match(IN_USE)?.[1]);
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !this.isProcessAlive(pid)) {
          await fs.rm(path.join(dir, name), { force: true });
        }
      }
    } catch (err) {
      log.warn('could not mark the managed codex folder as in use:', err instanceof Error ? err.message : String(err));
    }
  }

  /** Whether another live server marked this version folder as the one it runs. */
  private async inUseByAnotherServer(dir: string): Promise<boolean> {
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      return false;
    }
    return names.some((name) => {
      const pid = Number(name.match(IN_USE)?.[1]);
      return Number.isInteger(pid) && pid > 0 && pid !== process.pid && this.isProcessAlive(pid);
    });
  }

  private async run(): Promise<CodexInstallResult> {
    const asset = this.asset;
    if (!asset) {
      return { ok: false, reason: 'unsupported-platform', errorMessage: `${this.platform}/${this.arch}` };
    }

    const root = getManagedCodexRoot();
    const target = path.join(root, this.version);
    const targetExe = executableIn(target, asset, this.platform);
    // Per-process names: two servers sharing one home must not write into the same file.
    const download = path.join(root, `${this.version}.download-${process.pid}.tgz`);
    const staging = path.join(root, `${this.version}.staging-${process.pid}`);
    // Already there (a joined boot install, another process): never delete a copy that may be running.
    if (existsSync(targetExe)) return { ok: true, binaryPath: targetExe };
    const discard = async () => {
      await fs.rm(download, { force: true }).catch(() => {});
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    };

    try {
      await fs.mkdir(root, { recursive: true });
    } catch (err) {
      return { ok: false, reason: 'write-failed', errorMessage: errorText(err) };
    }

    const url = `${REGISTRY_BASE_URL}/${asset.file}`;
    log.info(`downloading managed codex: ${url}`);
    const downloaded = await this.download(url, download);
    if (!downloaded.ok) {
      await discard();
      return downloaded;
    }

    this.state = { ...this.state, phase: 'verifying' };
    if (downloaded.integrity !== asset.integrity) {
      // Its own reason, never folded into download-failed: these are not the registry's bytes,
      // and the screen tells the user not to retry blindly through the same network path.
      log.warn(`managed codex integrity mismatch: expected ${asset.integrity}, got ${downloaded.integrity}`);
      await discard();
      return { ok: false, reason: 'checksum-mismatch' };
    }

    this.state = { ...this.state, phase: 'extracting' };
    try {
      await fs.rm(staging, { recursive: true, force: true });
      await fs.mkdir(staging, { recursive: true });
      await extractTarGz(download, staging, this.platform);
      if (!existsSync(executableIn(staging, asset, this.platform))) {
        // The integrity proved these are the registry's bytes, so a missing executable is a
        // wrong triple in the asset table.
        throw new Error(`tarball has no vendor/${asset.triple}/bin executable`);
      }
      await fs.rm(download, { force: true });
      // Publish without ever deleting a complete copy: another server sharing this home may
      // have published while we downloaded, and it may already be running (RU-08 v2 #4). A
      // folder without the executable is a dead leftover nothing can run — that one goes.
      if (existsSync(targetExe)) {
        await discard();
        return { ok: true, binaryPath: targetExe };
      }
      if (existsSync(target)) await fs.rm(target, { recursive: true, force: true });
      await fs.rename(staging, target);
    } catch (err) {
      await discard();
      // Another process sharing this home may have published between the check and the
      // rename (the rename onto its folder fails) — its copy is complete, never touched here.
      if (existsSync(targetExe)) return { ok: true, binaryPath: targetExe };
      return { ok: false, reason: 'write-failed', errorMessage: errorText(err) };
    }

    log.info(`managed codex ${this.version} installed at ${target}`);
    await this.cleanup();
    return { ok: true, binaryPath: targetExe };
  }

  /** Stream the tarball to `dest`, hashing as it goes. The sha512 comes back as an integrity string. */
  private async download(
    url: string,
    dest: string,
  ): Promise<{ ok: true; integrity: string } | { ok: false; reason: CodexInstallFailureReason; errorMessage?: string }> {
    const controller = new AbortController();
    let stall: NodeJS.Timeout | undefined;
    const arm = () => {
      clearTimeout(stall);
      stall = setTimeout(
        () => controller.abort(new Error(`no data for ${Math.round(this.stallTimeoutMs / 1000)}s`)),
        this.stallTimeoutMs,
      );
    };

    arm();
    let response: Response;
    try {
      response = await this.fetchImpl(url, { signal: controller.signal, redirect: 'follow' });
    } catch (err) {
      clearTimeout(stall);
      return { ok: false, reason: 'download-failed', errorMessage: errorText(controller.signal.reason ?? err) };
    }
    if (!response.ok || !response.body) {
      clearTimeout(stall);
      return { ok: false, reason: 'download-failed', errorMessage: `HTTP ${response.status}` };
    }

    const total = Number(response.headers.get('content-length'));
    const hash = createHash('sha512');
    let received = 0;
    this.state = { phase: 'downloading', receivedBytes: 0, ...(total > 0 && { totalBytes: total }) };
    const tap = new Transform({
      transform: (chunk: Buffer, _enc, done) => {
        arm();
        hash.update(chunk);
        received += chunk.length;
        this.state = { ...this.state, receivedBytes: received };
        done(null, chunk);
      },
    });

    try {
      await pipeline(
        Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
        tap,
        createWriteStream(dest),
        { signal: controller.signal },
      );
    } catch (err) {
      // A local write error is the disk's fault; anything else (stall abort, reset) the network's.
      const code = (err as NodeJS.ErrnoException).code;
      const local = typeof code === 'string' && /^E(NOSPC|ACCES|PERM|ROFS|DQUOT|IO|NOENT)$/.test(code);
      return {
        ok: false,
        reason: local ? 'write-failed' : 'download-failed',
        errorMessage: errorText(controller.signal.aborted ? controller.signal.reason : err),
      };
    } finally {
      clearTimeout(stall);
    }
    return { ok: true, integrity: `sha512-${hash.digest('base64')}` };
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Minimal streaming tar reader over gunzip — just what the registry's npm tarballs use: ustar
 * regular files (with the `prefix` field for names past 100 bytes) and directories. pax `path`
 * records and GNU long names are honoured so a future pack format change still lands files at
 * the right place; links and devices are refused, never followed. The `package/` prefix every
 * npm tarball carries is stripped, and any entry escaping the destination is rejected — the
 * integrity check already vouched for the bytes, but the extractor does not rely on it.
 */
export async function extractTarGz(archive: string, destDir: string, platform: NodeJS.Platform): Promise<void> {
  const root = path.resolve(destDir);
  await pipeline(createReadStream(archive), createGunzip(), async (source: AsyncIterable<Buffer>) => {
    const reader = new ChunkReader(source[Symbol.asyncIterator]());
    let nextName: string | undefined;
    for (;;) {
      const header = await reader.exactly(512);
      if (!header || header.every((b) => b === 0)) return;
      if (header[124] & 0x80) throw new Error('tar entry size in base-256 form is not supported');
      const size = parseOctal(header, 124, 12);
      const type = String.fromCharCode(header[156] || 48);
      const padding = (512 - (size % 512)) % 512;

      if (type === 'x' || type === 'L') {
        const body = (await reader.exactly(size)) ?? fail('truncated tar header');
        if (type === 'L') nextName = cString(body, 0, body.length);
        else nextName = paxPath(body) ?? nextName;
        await reader.skip(padding);
        continue;
      }
      if (type === 'g') {
        await reader.skip(size + padding);
        continue;
      }

      const prefix = cString(header, 345, 155);
      const name = nextName ?? (prefix ? `${prefix}/${cString(header, 0, 100)}` : cString(header, 0, 100));
      nextName = undefined;
      const target = entryTarget(root, name);

      if (type === '5') {
        if (target) await fs.mkdir(target, { recursive: true });
        await reader.skip(size + padding);
        continue;
      }
      if (type !== '0' && type !== '7') throw new Error(`unsupported tar entry type '${type}' for ${name}`);
      if (!target) {
        await reader.skip(size + padding);
        continue;
      }

      await fs.mkdir(path.dirname(target), { recursive: true });
      // Executable bits matter off Windows: the tarball marks every binary 0755.
      const mode = platform === 'win32' ? undefined : parseOctal(header, 100, 8) & 0o777 || 0o644;
      await pipeline(Readable.from(reader.take(size)), createWriteStream(target, { mode }));
      await reader.skip(padding);
    }
  });
}

/** Destination path for an entry, or null for the bare `package/` root itself. Throws on escape. */
function entryTarget(root: string, name: string): string | null {
  const rel = name.replace(/\\/g, '/').replace(/^package(\/|$)/, '');
  if (!rel || rel === '.' || rel === './') return null;
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split('/').includes('..')) {
    throw new Error(`refusing tar entry outside the destination: ${name}`);
  }
  const target = path.resolve(root, rel);
  if (!target.startsWith(root + path.sep)) throw new Error(`refusing tar entry outside the destination: ${name}`);
  return target;
}

function cString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

function parseOctal(buf: Buffer, offset: number, length: number): number {
  const text = cString(buf, offset, length).trim();
  return text ? parseInt(text, 8) : 0;
}

/** `<len> path=<value>\n` records — only the path matters here. */
function paxPath(body: Buffer): string | undefined {
  let found: string | undefined;
  let pos = 0;
  while (pos < body.length) {
    const space = body.indexOf(0x20, pos);
    if (space === -1) break;
    const len = parseInt(body.subarray(pos, space).toString('ascii'), 10);
    if (!len) break;
    const record = body.subarray(space + 1, pos + len - 1).toString('utf8');
    if (record.startsWith('path=')) found = record.slice(5);
    pos += len;
  }
  return found;
}

function fail(message: string): never {
  throw new Error(message);
}

/** Pulls exact byte counts out of a chunked stream without buffering file bodies. */
class ChunkReader {
  private buf: Buffer = Buffer.alloc(0);
  constructor(private readonly it: AsyncIterator<Buffer>) {}

  private async fill(): Promise<boolean> {
    const next = await this.it.next();
    if (next.done) return false;
    this.buf = this.buf.length ? Buffer.concat([this.buf, next.value]) : next.value;
    return true;
  }

  async exactly(n: number): Promise<Buffer | null> {
    while (this.buf.length < n) {
      if (!(await this.fill())) return null;
    }
    const out = Buffer.from(this.buf.subarray(0, n));
    this.buf = this.buf.subarray(n);
    return out;
  }

  async *take(n: number): AsyncGenerator<Buffer> {
    let left = n;
    while (left > 0) {
      if (!this.buf.length && !(await this.fill())) throw new Error('truncated tar entry');
      const piece = this.buf.subarray(0, Math.min(left, this.buf.length));
      this.buf = this.buf.subarray(piece.length);
      left -= piece.length;
      yield piece;
    }
  }

  async skip(n: number): Promise<void> {
    for await (const piece of this.take(n)) void piece;
  }
}

export const codexInstallService = new CodexInstallService();
export { CodexInstallService };
