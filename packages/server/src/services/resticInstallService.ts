/**
 * Managed restic install — download the pinned release into `~/.hammoc/bin`.
 *
 * Added after Epic 49 shipped, on an owner request born from a real failure: winget's
 * portable install of restic reported success while leaving no `restic` command anywhere
 * (no symlink privileges → package dir on PATH, original versioned filename kept). Package
 * managers can fail like that on every platform, so instead of driving them, Hammoc
 * downloads the official single-file binary itself — the same pattern Playwright uses for
 * browsers — and the resolver prefers it over PATH.
 *
 * ## Trust model
 *
 * The version is PINNED and each platform asset's SHA-256 is a code constant, copied from
 * the release's published SHA256SUMS. Transport (HTTPS to github.com) is therefore not the
 * only line of defense: a mismatching digest aborts the install before anything is written.
 * Bumping the version means re-deriving every checksum — never edit one without the other.
 *
 * ## Boundaries
 *
 * This module knows nothing about restic invocation or backup settings — it downloads,
 * verifies, extracts and writes one file, and answers where that file lives. The resolver
 * (`resticService.resolveResticPath`) consults {@link getManagedResticPath}; the import
 * points that way only, so no cycle can form.
 *
 * ## Second tool (Story BS-23)
 *
 * The network-storage connector (rclone) is installed by the SAME download → verify →
 * extract → temp-then-rename pipeline, parameterized by a {@link ManagedTool} descriptor
 * rather than copied into a second service. restic starts rclone itself for `nas`
 * destinations; Hammoc never executes it directly.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import Bunzip from 'seek-bzip';
import type { BackupBinaryInstallFailureReason } from '@hammoc/shared';
import { createLogger } from '../utils/logger.js';

const log = createLogger('resticInstallService');

/** Same override every other `~/.hammoc` consumer honours (test isolation, one name). */
const HOME_OVERRIDE_ENV = 'HAMMOC_HOME_OVERRIDE';

/**
 * The pinned release. 0.19.1 is the version every Epic 49 spike measured against
 * (`resticService`'s behavioral notes all cite it), so the managed install ships exactly
 * the binary those measurements hold for.
 */
export const MANAGED_RESTIC_VERSION = '0.19.1';

/** Where the release assets live. `{file}` is appended per platform. */
const RELEASE_BASE_URL = `https://github.com/restic/restic/releases/download/v${MANAGED_RESTIC_VERSION}`;

/**
 * Download cap. The assets are 9–13MB; five minutes covers a slow residential uplink with
 * a wide margin, while still bounding a stalled connection well inside Node's request
 * lifetime so the settings screen gets an answer rather than a dropped response.
 */
const DOWNLOAD_TIMEOUT_MS = 300_000;

/** One platform's release asset: filename, published digest, and how it is compressed. */
export interface ManagedResticAsset {
  file: string;
  /** Lowercase hex SHA-256, copied from the release's SHA256SUMS. */
  sha256: string;
  /** Windows ships `.zip` (jszip, existing dep); everything else ships `.bz2` (seek-bzip). */
  format: 'zip' | 'bz2';
}

/**
 * `platform-arch` → asset, for the platforms Hammoc actually runs on. Checksums are from
 * the v0.19.1 SHA256SUMS file, fetched 2026-09-23. No `windows_arm64` — the release does
 * not publish one; that combination answers `unsupported-platform` and the manual
 * guidance remains on screen.
 */
export const MANAGED_RESTIC_ASSETS: Record<string, ManagedResticAsset> = {
  'win32-x64': {
    file: `restic_${MANAGED_RESTIC_VERSION}_windows_amd64.zip`,
    sha256: 'da948ad707ed690426473aaba2046cd61f8f90f6f0e7dab6be0d5796531de67d',
    format: 'zip',
  },
  'linux-x64': {
    file: `restic_${MANAGED_RESTIC_VERSION}_linux_amd64.bz2`,
    sha256: 'f415415624dcc452f2a02b8c33641791a8c6d6d3b65bbb3543fcf9a25151585c',
    format: 'bz2',
  },
  'linux-arm64': {
    file: `restic_${MANAGED_RESTIC_VERSION}_linux_arm64.bz2`,
    sha256: 'a5f64aaab53d51e311fa3829124c5b703f2d14cf187d8640b6be3b2b49376465',
    format: 'bz2',
  },
  'darwin-x64': {
    file: `restic_${MANAGED_RESTIC_VERSION}_darwin_amd64.bz2`,
    sha256: 'c38d579622cf602f665234c5a8c315030b6cf70656028fe6dc29a786b60e5f35',
    format: 'bz2',
  },
  'darwin-arm64': {
    file: `restic_${MANAGED_RESTIC_VERSION}_darwin_arm64.bz2`,
    sha256: '7be0a144ccc377880f294204aa271d76e4b79554b42a751151d425ce6ebac143',
    format: 'bz2',
  },
};

/**
 * The pinned connector release. 1.75.1 is the version BS-23's round-trip measurements ran
 * against (FTP · SFTP · WebDAV through restic 0.19.1).
 */
export const MANAGED_RCLONE_VERSION = '1.75.1';

/**
 * rclone ships a zip on every platform, holding a versioned folder with the executable and
 * its docs. Checksums are from the v1.75.1 SHA256SUMS file, fetched 2026-10-01.
 */
export const MANAGED_RCLONE_ASSETS: Record<string, ManagedResticAsset> = {
  'win32-x64': {
    file: `rclone-v${MANAGED_RCLONE_VERSION}-windows-amd64.zip`,
    sha256: '200eb602c126d82aa38b51e0f6b9ae837473ff99b51278d3f6f837574c494d6e',
    format: 'zip',
  },
  'linux-x64': {
    file: `rclone-v${MANAGED_RCLONE_VERSION}-linux-amd64.zip`,
    sha256: '982b5aa772841168f8e380f139e9e787b2a105403e32b94da8676a0e1c0a13ab',
    format: 'zip',
  },
  'linux-arm64': {
    file: `rclone-v${MANAGED_RCLONE_VERSION}-linux-arm64.zip`,
    sha256: '03f2504174034b6d004152ed7369251c9a9ec1f7e0836eda420f5c7a5ec0dff9',
    format: 'zip',
  },
  'darwin-x64': {
    file: `rclone-v${MANAGED_RCLONE_VERSION}-osx-amd64.zip`,
    sha256: '29253d0288b8fbbac46baad6e5f6add6cb01d462c79f10805bbd4631c4cdf82c',
    format: 'zip',
  },
  'darwin-arm64': {
    file: `rclone-v${MANAGED_RCLONE_VERSION}-osx-arm64.zip`,
    sha256: 'c61d7a371c62bcbbe882c3423aa4b8bf63485c248dd0f692997b8f0c3f6d0c6f',
    format: 'zip',
  },
};

/** Everything that differs between the two managed downloads. */
export interface ManagedTool {
  /** Executable base name — also the file name under `~/.hammoc/bin`. */
  name: 'restic' | 'rclone';
  version: string;
  /** Where the release assets live. The asset's `file` is appended. */
  baseUrl: string;
  assets: Record<string, ManagedResticAsset>;
}

const RESTIC_TOOL: ManagedTool = {
  name: 'restic',
  version: MANAGED_RESTIC_VERSION,
  baseUrl: RELEASE_BASE_URL,
  assets: MANAGED_RESTIC_ASSETS,
};

export const RCLONE_TOOL: ManagedTool = {
  name: 'rclone',
  version: MANAGED_RCLONE_VERSION,
  baseUrl: `https://downloads.rclone.org/v${MANAGED_RCLONE_VERSION}`,
  assets: MANAGED_RCLONE_ASSETS,
};

export type ResticInstallResult =
  | { ok: true; binaryPath: string }
  | { ok: false; reason: BackupBinaryInstallFailureReason; errorMessage?: string };

/** Injection seams — tests swap the network and the platform, never the verification. */
export interface ResticInstallDeps {
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Test-only asset override, so a fixture archive can carry a matching digest. */
  assets?: Record<string, ManagedResticAsset>;
  /** Which tool this instance installs. Absent = restic. */
  tool?: ManagedTool;
}

/**
 * `~/.hammoc/bin/restic(.exe)` — where the managed binary lives.
 *
 * Exported standalone (not a method) because the RESOLVER needs it on every resolution and
 * must not construct the service to get it.
 */
export function getManagedResticPath(platform: NodeJS.Platform = process.platform): string {
  return getManagedBinaryPath('restic', platform);
}

/** `~/.hammoc/bin/rclone(.exe)` — the connector sits next to restic (Story BS-23). */
export function getManagedRclonePath(platform: NodeJS.Platform = process.platform): string {
  return getManagedBinaryPath('rclone', platform);
}

function getManagedBinaryPath(name: ManagedTool['name'], platform: NodeJS.Platform): string {
  const override = process.env[HOME_OVERRIDE_ENV];
  const home = override && override.length > 0 ? override : os.homedir();
  return path.join(home, '.hammoc', 'bin', platform === 'win32' ? `${name}.exe` : name);
}

class ResticInstallService {
  private readonly fetchImpl: typeof fetch;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly assets: Record<string, ManagedResticAsset>;
  private readonly tool: ManagedTool;

  /**
   * At most one download at a time. A second click while one is running JOINS it rather
   * than being refused — both callers want the same file, and two concurrent writes to the
   * same target path are the only thing that must not happen.
   */
  private inFlight: Promise<ResticInstallResult> | null = null;

  constructor(deps: ResticInstallDeps = {}) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.platform = deps.platform ?? process.platform;
    this.arch = deps.arch ?? process.arch;
    this.tool = deps.tool ?? RESTIC_TOOL;
    this.assets = deps.assets ?? this.tool.assets;
  }

  /** Download, verify, extract, write. Every failure is a value — this never throws. */
  install(): Promise<ResticInstallResult> {
    if (!this.inFlight) {
      this.inFlight = this.run().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  private async run(): Promise<ResticInstallResult> {
    const asset = this.assets[`${this.platform}-${this.arch}`];
    if (!asset) {
      return { ok: false, reason: 'unsupported-platform', errorMessage: `${this.platform}/${this.arch}` };
    }

    const url = `${this.tool.baseUrl}/${asset.file}`;
    log.info(`downloading managed ${this.tool.name}: ${url}`);

    let archive: Buffer;
    try {
      const response = await this.fetchImpl(url, {
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        redirect: 'follow',
      });
      if (!response.ok) {
        return { ok: false, reason: 'download-failed', errorMessage: `HTTP ${response.status}` };
      }
      archive = Buffer.from(await response.arrayBuffer());
    } catch (err) {
      return {
        ok: false,
        reason: 'download-failed',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }

    const digest = createHash('sha256').update(archive).digest('hex');
    if (digest !== asset.sha256) {
      // Deliberately NOT retried here and worded as its own reason: a digest that does not
      // match the published SHA256SUMS means the bytes are not the release's bytes.
      log.warn(`managed ${this.tool.name} checksum mismatch: expected ${asset.sha256}, got ${digest}`);
      return { ok: false, reason: 'checksum-mismatch' };
    }

    let binary: Buffer;
    try {
      binary =
        asset.format === 'zip'
          ? await extractZip(archive, this.tool.name)
          : Buffer.from(Bunzip.decode(archive));
    } catch (err) {
      // The digest already proved these are the release's bytes, so a failure here is a
      // wrong constant in the asset table, not a network problem.
      return {
        ok: false,
        reason: 'write-failed',
        errorMessage: `extract: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const target = getManagedBinaryPath(this.tool.name, this.platform);
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      // Temp-then-rename so a crash mid-write can never leave a half binary at the path the
      // resolver trusts by existence alone.
      const temp = `${target}.download`;
      await fs.writeFile(temp, binary);
      if (this.platform !== 'win32') await fs.chmod(temp, 0o755);
      await fs.rename(temp, target);
    } catch (err) {
      return {
        ok: false,
        reason: 'write-failed',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }

    log.info(`managed ${this.tool.name} ${this.tool.version} installed at ${target}`);
    return { ok: true, binaryPath: target };
  }
}

/**
 * Pull the executable out of a release zip. restic's windows zip holds exactly one entry, a
 * versioned `.exe`; rclone's holds a versioned folder with the executable among docs on every
 * platform, named plainly (`rclone`, `rclone.exe`). No match is a table bug.
 */
async function extractZip(archive: Buffer, name: ManagedTool['name']): Promise<Buffer> {
  const zip = await JSZip.loadAsync(archive);
  const files = Object.values(zip.files).filter((f) => !f.dir);
  const baseOf = (f: JSZip.JSZipObject) => f.name.split('/').pop()?.toLowerCase() ?? '';
  const entry =
    files.find((f) => baseOf(f) === name || baseOf(f) === `${name}.exe`) ??
    files.find((f) => baseOf(f).endsWith('.exe'));
  if (!entry) throw new Error('archive contains no executable');
  return entry.async('nodebuffer');
}

export const resticInstallService = new ResticInstallService();
/** The network-storage connector's installer — same pipeline, different descriptor. */
export const rcloneInstallService = new ResticInstallService({ tool: RCLONE_TOOL });
export { ResticInstallService };
