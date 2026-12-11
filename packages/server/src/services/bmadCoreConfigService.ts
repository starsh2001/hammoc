/**
 * Story 31.1: BMad core-config editor service (Epic 31).
 *
 * Domain: the single `<projectRoot>/.bmad-core/core-config.yaml` file that
 * drives downstream BMad agents (`/dev` · `/sm` · `/qa`). This file is the
 * SIBLING of `.claude/` (it lives under `.bmad-core/`, outside the harness
 * whitelist), so it gets a dedicated canonical-path resolver
 * (`resolveBmadCoreConfigPath`) exactly like Story 29.1's CLAUDE.md and Story
 * 30.7's `.gitignore`.
 *
 * Separation from `bmadStatusService`: that service SCANS the whole BMad
 * project (epics, stories, QA, documents) and returns a status snapshot;
 * this service does single-file R/W on the config itself. They read the same
 * file but expose different shapes (status snapshot vs raw config + AST ops),
 * so they stay separate.
 *
 * YAML parser single source of truth: `yaml` (eemeli) via
 * `structuredEditor.applyYamlPatch`, which preserves comments, key order,
 * quoting, and blank-line metadata across a patch. `js-yaml@4` (used by
 * `bmadStatusService` for a lossy status read) must NOT be used here — it has
 * no comment-preservation path (see structuredEditor.ts header).
 *
 * Method contract (all throw typed errors from `HARNESS_ERRORS`):
 *   read             — content + mtime + version; missing file → HARNESS_FILE_NOT_FOUND
 *   patchKey         — AST patch preserving comments/order; STALE_WRITE guard
 *   writeRaw         — raw text overwrite (Raw editor); same STALE_WRITE guard
 *   parseUnknownKeys — partition parsed YAML into known/unknown top-level keys
 *
 * STALE_WRITE guard (RU-15.1 v2 #3): the mtime AND, when the caller names it,
 * the content version (utils/contentVersion) of what the caller last read — a
 * write that kept the mtime (coarse-mtime volume) is still refused.
 */

import fs from 'fs/promises';
import { parse as parseYaml } from 'yaml';
import {
  HARNESS_ERRORS,
  BMAD_CORE_CONFIG_KNOWN_TOP_LEVEL_KEYS,
  type HarnessStructuredPatchOp,
  type BmadCoreConfigReadResponse,
  type BmadCoreConfigKnownKeys,
  type BmadCoreConfigParseError,
  type BmadCoreConfigWriteResponse,
} from '@hammoc/shared';
import { resolveBmadCoreConfigPath } from '../utils/harnessPaths.js';
import { applyYamlPatch } from '../utils/structuredEditor.js';
import { fileWatcherService } from './fileWatcherService.js';
import { assertReadVersion, withFileLock } from './harnessService.js';
import { contentVersion, isStaleWrite, readTextGeneration, type ExpectedVersion } from '../utils/contentVersion.js';

function throwMapped(code: string, message: string, extras?: Record<string, unknown>): never {
  const err = new Error(message) as NodeJS.ErrnoException & Record<string, unknown>;
  err.code = code;
  if (extras) Object.assign(err, extras);
  throw err;
}

const KNOWN_TOP_LEVEL = new Set<string>(BMAD_CORE_CONFIG_KNOWN_TOP_LEVEL_KEYS);

export interface BmadCoreConfigReadResult {
  content: string;
  mtime: string;
  /** Content version of `content` (RU-15.1 v2 #3) — same generation as `mtime`. */
  version: string;
}

export interface BmadCoreConfigParsed {
  knownKeys: BmadCoreConfigKnownKeys;
  unknownKeys: Record<string, unknown>;
}

class BmadCoreConfigService {
  /**
   * Read the raw config text + mtime. Missing file →
   * HARNESS_FILE_NOT_FOUND: the BMad-project gate means this service is only
   * ever called for projects that have `.bmad-core/`, so a missing
   * core-config.yaml is an abnormal state, not an empty-state.
   */
  async read(projectSlug: string): Promise<BmadCoreConfigReadResult> {
    const { absolutePath } = await resolveBmadCoreConfigPath(projectSlug);

    let stat;
    try {
      stat = await fs.stat(absolutePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        throwMapped(HARNESS_ERRORS.HARNESS_FILE_NOT_FOUND.code, 'core-config.yaml not found', { absolutePath });
      }
      if (code === 'EACCES') {
        throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied');
      }
      throw error;
    }

    if (!stat.isFile()) {
      throwMapped(HARNESS_ERRORS.HARNESS_NOT_A_FILE.code, 'path is not a file');
    }

    // mtime and text from one handle, so `mtime` + `version` name one
    // generation — the pair the next save sends back as its guard.
    const { mtime, content } = await readTextGeneration(absolutePath);
    return { content, mtime, version: contentVersion(content) };
  }

  /**
   * Story 61.10: the editor's read — content + mtime + the known/unknown key partition. A
   * file that cannot be read as a config is NOT an error here: the raw content is still returned
   * with empty partitions and a `parseError` naming why, so the panel opens in Raw mode to repair
   * the file instead of showing an empty form (RU-10.2.2 v2 #26). Shared by
   * GET /api/harness/bmad-config/:projectSlug and the Hammoc MCP core-config read tool.
   */
  async readView(projectSlug: string): Promise<BmadCoreConfigReadResponse> {
    const { content, mtime, version } = await this.read(projectSlug);
    let knownKeys: BmadCoreConfigReadResponse['knownKeys'] = {};
    let unknownKeys: BmadCoreConfigReadResponse['unknownKeys'] = {};
    let parseError: BmadCoreConfigParseError | undefined;
    try {
      const partition = this.parseUnknownKeys(content);
      knownKeys = partition.knownKeys;
      unknownKeys = partition.unknownKeys;
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { line?: number };
      if (err.code !== HARNESS_ERRORS.HARNESS_PARSE_ERROR.code) throw error;
      parseError = { message: err.message, ...(err.line !== undefined ? { line: err.line } : {}) };
    }
    return { content, mtime, version, knownKeys, unknownKeys, ...(parseError ? { parseError } : {}) };
  }

  /**
   * Partition a parsed config into the 10 known top-level keys vs everything
   * else. Known nested groups (`qa`/`prd`/`architecture`/`brownfieldEpic`)
   * pass through whole; their leaves are the 18-key matrix the form renders.
   * Unknown top-level keys are surfaced read-only (AC4). Input that is not a config —
   * unparseable, or a top level that is not a mapping — → HARNESS_PARSE_ERROR (with `line` when
   * the parser names one) so the client can fall back to raw editing.
   */
  parseUnknownKeys(content: string): BmadCoreConfigParsed {
    let parsed: unknown;
    try {
      parsed = parseYaml(content);
    } catch (cause) {
      // The parser's message carries a multi-line code frame after its first line ("…column 1:").
      const message = ((cause as Error)?.message ?? String(cause)).split('\n')[0].replace(/:$/, '');
      const line = (cause as { linePos?: Array<{ line: number }> }).linePos?.[0]?.line;
      throwMapped(
        HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
        `failed to parse core-config.yaml: ${message}`,
        line !== undefined ? { line } : undefined,
      );
    }

    const knownKeys: Record<string, unknown> = {};
    const unknownKeys: Record<string, unknown> = {};

    // An empty / comment-only file parses to null — a config with no keys yet.
    if (parsed == null) return { knownKeys: knownKeys as BmadCoreConfigKnownKeys, unknownKeys };
    // Anything else must be a `key: value` mapping. A list, or a bare scalar (e.g. a
    // `devStoryLocation docs/stories` line missing its colon), parses but holds no config keys —
    // reading it as "no keys" would show an empty form over a broken file (RU-10.2.2 v2 #26).
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
      throwMapped(
        HARNESS_ERRORS.HARNESS_PARSE_ERROR.code,
        `core-config.yaml is not a key: value mapping (its top level is ${Array.isArray(parsed) ? 'a list' : 'a single value'})`,
      );
    }

    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (KNOWN_TOP_LEVEL.has(key)) {
        knownKeys[key] = value;
      } else {
        unknownKeys[key] = value;
      }
    }

    return { knownKeys: knownKeys as BmadCoreConfigKnownKeys, unknownKeys };
  }

  /**
   * Apply AST-level patches to the config, preserving comments/order/quoting
   * for every untouched node — including unknown keys (AC4.b). Running through
   * a read → patch → write round trip means an external mutation that slipped
   * in between read and write surfaces as STALE_WRITE.
   *
   * `expectedMtime` semantics mirror `harnessService.patchStructured`: when the
   * client supplies it, that value is the guard; otherwise the freshly-read
   * mtime guards against a concurrent write during our own round trip.
   *
   * `expectedVersion` (RU-15.1 v2 #3): a caller's version that differs from the
   * text just read is refused before patching, and the write is guarded by the
   * version of the text the patch was built on — a write landing between this
   * read and the write is refused even when it kept the mtime.
   */
  async patchKey(
    projectSlug: string,
    ops: HarnessStructuredPatchOp[],
    expectedMtime?: string,
    expectedVersion?: string,
  ): Promise<BmadCoreConfigWriteResponse> {
    const { absolutePath } = await resolveBmadCoreConfigPath(projectSlug);
    const current = await this.read(projectSlug);
    assertReadVersion(current, expectedVersion);
    // A file that is not a config is refused as HARNESS_PARSE_ERROR (422 — "fix it in Raw"), not
    // left to the patcher, which fails on a list / scalar top level with an uncoded error (500).
    this.parseUnknownKeys(current.content);

    const patched = applyYamlPatch(current.content, ops);
    const guardMtime = expectedMtime ?? current.mtime;
    return this.writeInternal(absolutePath, patched, { expectedMtime: guardMtime, expectedVersion: current.version });
  }

  /**
   * Raw-mode overwrite: write the supplied text verbatim, bypassing the AST
   * patch (the user intentionally took control of the whole file). The
   * STALE_WRITE guard still applies so a raw save cannot silently clobber an
   * external edit (AC5.b).
   */
  async writeRaw(
    projectSlug: string,
    content: string,
    expectedMtime?: string,
    expectedVersion?: string,
  ): Promise<BmadCoreConfigWriteResponse> {
    const { absolutePath } = await resolveBmadCoreConfigPath(projectSlug);
    return this.writeInternal(absolutePath, content, {
      ...(expectedMtime !== undefined ? { expectedMtime } : {}),
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
  }

  /**
   * Shared write tail: STALE_WRITE guard + writeFile + self-write echo
   * suppression. Mirrors `harnessService.write` / `claudeMdService.write`.
   * The parent `.bmad-core/` directory is guaranteed to exist (BMad-project
   * gate), so there is no auto-mkdir path here.
   */
  private async writeInternal(
    absolutePath: string,
    content: string,
    expected: ExpectedVersion,
  ): Promise<BmadCoreConfigWriteResponse> {
    // RU-10.2.2 v2 #3: the mtime check and the write it guards run as one unit.
    return withFileLock(absolutePath, () => this.writeLocked(absolutePath, content, expected));
  }

  private async writeLocked(
    absolutePath: string,
    content: string,
    expected: ExpectedVersion,
  ): Promise<BmadCoreConfigWriteResponse> {
    if (expected.expectedMtime !== undefined || expected.expectedVersion !== undefined) {
      try {
        // mtime and text of one generation; the version also catches a write
        // that kept the mtime (coarse-mtime volume — RU-15.1 v2 #3).
        const existing = await readTextGeneration(absolutePath);
        if (isStaleWrite(existing, expected)) {
          throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file changed on disk', {
            currentMtime: existing.mtime,
            currentVersion: contentVersion(existing.content),
          });
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          throwMapped(HARNESS_ERRORS.HARNESS_STALE_WRITE.code, 'file missing on disk', { currentMtime: '' });
        }
        if (code === HARNESS_ERRORS.HARNESS_STALE_WRITE.code) throw error;
        if (code === 'EACCES') {
          throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied');
        }
        // Any other stat failure: fall through and let writeFile surface it.
      }
    }

    try {
      await fs.writeFile(absolutePath, content, 'utf-8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EACCES') {
        throwMapped(HARNESS_ERRORS.HARNESS_FORBIDDEN.code, 'permission denied');
      }
      throwMapped(HARNESS_ERRORS.HARNESS_WRITE_ERROR.code, 'failed to write file');
    }

    const stat = await fs.stat(absolutePath);
    // Share the harness self-write suppression map so the `.bmad-core/`
    // watcher (Task A.4) swallows our own-write echo on the same path.
    fileWatcherService.noteLocalWrite(absolutePath);

    return { mtime: stat.mtime.toISOString(), version: contentVersion(content) };
  }
}

export const bmadCoreConfigService = new BmadCoreConfigService();
