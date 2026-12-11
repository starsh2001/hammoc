/**
 * Story 30.5 (Task A): Harness Export/Import bundle service — server-side
 * single source of truth that backs the 4 REST endpoints
 * (`/api/harness/bundle/export`, `.../import/preview`, `.../import/apply`,
 * `.../plugin-deps`).
 *
 * Two public methods:
 *   - `export({ projectSlug, includes, secretsPolicy, acknowledgedSecretInclusion? })`
 *     produces a single `{ zipBuffer, manifest, filename }` triple. The ZIP
 *     contains `manifest.json` at the root plus the 5 R/W domain artefacts +
 *     CLAUDE.md + BMad core-config (when opted in). Each text payload is
 *     filtered through the chosen secrets policy via the helpers absorbed from
 *     Task 2 (`applyPolicyToValue` / `applyPolicyToText`). For the
 *     `included-explicit` policy the filename is force-suffixed with
 *     `-WITH-SECRETS` and the caller must supply
 *     `acknowledgedSecretInclusion: true` or the call throws AC2.d-2.
 *
 *   - `import({ projectSlug, zipBuffer, dryRun, itemActions? })` parses the ZIP,
 *     runs Zod validation of `manifest.json`, computes a per-item preview
 *     (`new`/`overwrite`/`same`/`conflict`) by comparing each bundle item to
 *     the current project state, and — when `dryRun === false` — applies the
 *     selected `itemActions` inside a single in-memory transaction. Pre-state
 *     snapshots are captured up-front so a mid-flight failure can be reversed
 *     in reverse order (AC1 + A.3 rollback semantics).
 *
 * Single sources of truth this service depends on (no duplicate logic here):
 *   - `secretHeuristic.ts`  (Story 30.1)  → pattern detection
 *   - `applySecretsPolicy.ts` (Task 2)    → 3-policy payload rewriting
 *   - `secretPlaceholderNamer.ts` (Task 2) → ENV-ref naming for placeholder mode
 *   - `harnessBundleSchema.ts` (Task 4)   → Zod validation of manifest.json
 *   - `assertSafeBundlePath.ts` (Task A.5) → ZIP-slip guard for every entry
 *
 * The bundle service intentionally does file I/O via raw `fs` (with a
 * `fileWatcherService.noteLocalWrite` call after each write) rather than
 * routing through the per-domain services. Reasons:
 *   1. The per-domain services have card-shaped (un-grouped) input/output —
 *      a bundle round-trip needs file-shaped I/O.
 *   2. The per-domain services contain Story-30.1 share-scope guards that
 *      block plaintext secrets on shared paths; the bundle import path lets
 *      `included-explicit` bundles land plaintext into the project (that is
 *      the entire point of the policy) so going through the share-scope
 *      guard would be wrong.
 *   3. The `pendingLocalWrites` echo-suppression window is wired directly on
 *      `fileWatcherService` so calling `noteLocalWrite` is sufficient — see
 *      `harnessService.write` which does the same pair (`fs.writeFile` +
 *      `noteLocalWrite`) under the hood.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import JSZip from 'jszip';
import {
  HARNESS_BUNDLE_VERSION,
  HARNESS_ERRORS,
  type BundleItem,
  type BundleManifest,
  type BundlePluginRef,
  type BundleSection,
  type BundleSourceShareScope,
  type ImportApplyItemResult,
  type ImportApplySummary,
  type ImportCompatibility,
  type ImportCompatibilityDetail,
  type ImportItemAction,
  type ImportItemStatus,
  type ImportMethodologyOwnedItem,
  type ImportMissingPlugin,
  type ImportPreview,
  type ImportPreviewItem,
  type SecretsPolicy,
} from '@hammoc/shared';
import { projectService } from './projectService.js';
import { methodologyOwningPath } from './methodologyRegistry.js';
import { fileWatcherService } from './fileWatcherService.js';
import { harnessPluginService } from './harnessPluginService.js';
import { harnessShareScopeService } from './harnessShareScopeService.js';
import { withFileLock } from './harnessService.js';
import {
  applyPolicyToMarkdown,
  applyPolicyToText,
  applyPolicyToValue,
  applyPolicyToYaml,
  PlaceholderNameRegistry,
} from '../utils/applySecretsPolicy.js';
import {
  bundleManifestSchema,
  loosenedManifestSchema,
} from '../utils/harnessBundleSchema.js';
import { assertSafeBundlePath, UnsafeBundlePathError } from '../utils/assertSafeBundlePath.js';
import { applyJsoncPatch, parseJsoncDocument } from '../utils/structuredEditor.js';
import { applyYamlFrontmatterPatch } from './utils/applyYamlFrontmatterPatch.js';

const KNOWN_BUNDLE_SECTIONS: ReadonlySet<BundleSection> = new Set<BundleSection>([
  'claude-md',
  'skills',
  'commands',
  'agents',
  'hooks',
  'mcp',
  'bmad',
]);

/**
 * In-memory holder for one ZIP entry. `content` is utf-8 text for everything
 * we produce (markdown, json, yaml). Binary skill bundle assets are read
 * straight to Buffer.
 */
interface ZipPayload {
  relativePath: string;
  content: string | Buffer;
}

interface CollectResult {
  items: BundleItem[];
  payloads: ZipPayload[];
  secretsRemovedCount: number;
  secretsReplacedCount: number;
}

/** TTL for stashed import ZIPs (preview → apply window). */
const IMPORT_BUNDLE_TTL_MS = 30 * 60 * 1000;

/** Hammoc package.json version — loaded once at module load time. */
async function readHammocVersion(): Promise<string> {
  try {
    // packages/server/dist/services/harnessBundleService.js (prod) or
    // packages/server/src/services/harnessBundleService.ts (test) — walk up
    // until we find the repo root package.json.
    const candidates = [
      // monorepo root after compile
      path.resolve(process.cwd(), 'package.json'),
      // packages/server during vitest
      path.resolve(process.cwd(), '..', '..', 'package.json'),
    ];
    for (const p of candidates) {
      try {
        const txt = await fs.readFile(p, 'utf-8');
        const obj = JSON.parse(txt) as { version?: string; name?: string };
        if (typeof obj.version === 'string' && obj.name === 'hammoc') {
          return obj.version;
        }
      } catch {
        // try next candidate
      }
    }
  } catch {
    // fall through
  }
  return '0.0.0';
}

/**
 * Recursively read every regular file under `dirRoot`. Returns POSIX-style
 * relative paths (relative to `dirRoot`) suitable for ZIP entries.
 */
async function walkFiles(dirRoot: string): Promise<Array<{ relativePath: string; absolutePath: string; size: number }>> {
  const out: Array<{ relativePath: string; absolutePath: string; size: number }> = [];
  async function recurse(current: string, prefix: string): Promise<void> {
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const abs = path.join(current, ent.name);
      const rel = prefix.length === 0 ? ent.name : `${prefix}/${ent.name}`;
      if (ent.isDirectory()) {
        await recurse(abs, rel);
      } else if (ent.isFile()) {
        let size = 0;
        try {
          size = (await fs.stat(abs)).size;
        } catch {
          continue;
        }
        out.push({ relativePath: rel, absolutePath: abs, size });
      }
    }
  }
  await recurse(dirRoot, '');
  return out;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function readTextIfPresent(absolutePath: string): Promise<string | null> {
  try {
    return await fs.readFile(absolutePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * A settings-style file read the way every other harness reader reads it —
 * JSONC, so comments and trailing commas are a supported state (RU-10.2.1
 * #4). `parsed: false` marks a file that exists but is not JSONC: it is NOT
 * "absent", and the import refuses to rewrite it rather than replace it with
 * a fragment.
 */
interface JsoncFile {
  text: string | null;
  value: unknown;
  parsed: boolean;
}

async function readJsoncFile(absolutePath: string): Promise<JsoncFile> {
  const text = await readTextIfPresent(absolutePath);
  if (text === null) return { text: null, value: undefined, parsed: true };
  const doc = parseJsoncDocument(text);
  return doc.ok ? { text, value: doc.value, parsed: true } : { text, value: undefined, parsed: false };
}

/** Carries the file name so the controller can word the error for the user. */
export type UnparseableSettingsError = NodeJS.ErrnoException & { fileName: string };

function unparseableSettingsError(absolutePath: string): UnparseableSettingsError {
  const fileName = path.basename(absolutePath);
  const err = new Error(
    `${fileName} is not valid JSON/JSONC — fix it before importing into it`,
  ) as UnparseableSettingsError;
  err.code = HARNESS_ERRORS.HARNESS_PARSE_ERROR.code;
  err.fileName = fileName;
  return err;
}

/** JSON with object keys sorted, so key order does not make two hooks differ. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/**
 * Whether a skill asset is text the secrets policy can scan. Decided by
 * content, not by an extension allowlist — `.env`, `.toml`, `.ini`, `.ps1`
 * or an extension-less config holds keys as often as `.json` does
 * (RU-10.2.1 #3). Valid UTF-8 without NUL bytes counts as text.
 */
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });
function isUtf8Text(buf: Buffer): boolean {
  if (buf.includes(0)) return false;
  try {
    UTF8_FATAL.decode(buf);
    return true;
  } catch {
    return false;
  }
}

/**
 * A manifest identity becomes path segments of the write target for skills,
 * agents and commands, so each segment must stay one plain name inside its
 * folder (RU-10.2.1 #1). Separators, drive colons, `.`/`..` and the trailing
 * dots/spaces Windows strips (`.. ` → `..`) are refused.
 */
function isSafeNameSegment(segment: string): boolean {
  return segment.length > 0 && !/[\\/:\0]/.test(segment) && !/[. ]$/.test(segment);
}

function assertSafeItemIdentity(item: BundleItem): void {
  let safe = true;
  switch (item.domain) {
    case 'skill':
    case 'agent':
      safe = isSafeNameSegment(item.identity);
      break;
    case 'command':
      safe = item.identity.replace(/^\//, '').split(':').every(isSafeNameSegment);
      break;
    default:
      // claude-md / bmad / mcp / hook identities never become path segments.
      break;
  }
  if (!safe) {
    throw new UnsafeBundlePathError(item.identity, `unsafe ${item.domain} identity in manifest`);
  }
}

/**
 * Ceiling on the bytes one import call inflates out of the ZIP. The upload
 * limit only bounds the compressed size, so without this a small archive
 * that expands to gigabytes stalls or kills the server (RU-10.2.1 #9).
 */
const MAX_BUNDLE_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;

export class BundleTooLargeError extends Error {
  readonly code = 'HARNESS_BUNDLE_TOO_LARGE';
  readonly limitBytes = MAX_BUNDLE_UNCOMPRESSED_BYTES;
  constructor() {
    super(`bundle expands past ${MAX_BUNDLE_UNCOMPRESSED_BYTES / (1024 * 1024)}MB`);
  }
}

/**
 * Every ZIP entry read of one import call goes through here: entries are
 * inflated as a stream and abandoned the moment the call's budget runs out,
 * and each entry is inflated at most once.
 */
class BundleEntryReader {
  private readonly cache = new Map<string, Buffer>();
  private inflated = 0;

  constructor(private readonly zip: JSZip) {}

  async buffer(name: string): Promise<Buffer | null> {
    const hit = this.cache.get(name);
    if (hit) return hit;
    const file = this.zip.files[name];
    if (!file || file.dir) return null;
    const budget = MAX_BUNDLE_UNCOMPRESSED_BYTES - this.inflated;
    const buf = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const stream = file.nodeStream('nodebuffer') as NodeJS.ReadableStream & { destroy?: () => void };
      stream.on('data', (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > budget) {
          settled = true;
          stream.pause();
          stream.destroy?.();
          reject(new BundleTooLargeError());
          return;
        }
        chunks.push(chunk);
      });
      stream.on('end', () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks, size));
      });
      stream.on('error', (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
    });
    this.inflated += buf.length;
    this.cache.set(name, buf);
    return buf;
  }

  async text(name: string): Promise<string | null> {
    const buf = await this.buffer(name);
    return buf === null ? null : buf.toString('utf-8');
  }
}

/**
 * Content fingerprint of one write target — what the preview saw, compared
 * again at apply so a target that changed in between is not silently
 * overwritten (RU-10.2.1 #12).
 */
async function fingerprint(absolutePath: string): Promise<string> {
  try {
    return createHash('sha256').update(await fs.readFile(absolutePath)).digest('hex');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? 'absent' : `unreadable:${code ?? 'unknown'}`;
  }
}

export class StaleBundleTargetError extends Error {
  readonly code = 'HARNESS_BUNDLE_STALE';
  readonly relativePath: string;
  constructor(relativePath: string) {
    super(`${relativePath} changed after the import preview — preview the bundle again`);
    this.relativePath = relativePath;
  }
}

/**
 * Capture the current bytes + mtime of a path for rollback. `null` content
 * marks "file does not exist" — rollback should `unlink` the file written
 * during the failed transaction.
 */
interface PreState {
  absolutePath: string;
  content: Buffer | null;
  /** Used for diagnostics only; rollback restores exact bytes. */
  mtime: string;
}

async function snapshot(absolutePath: string): Promise<PreState> {
  try {
    const stat = await fs.stat(absolutePath);
    const buf = await fs.readFile(absolutePath);
    return { absolutePath, content: buf, mtime: stat.mtime.toISOString() };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { absolutePath, content: null, mtime: '' };
    }
    throw err;
  }
}

async function restoreSnapshot(s: PreState): Promise<void> {
  if (s.content === null) {
    try {
      await fs.unlink(s.absolutePath);
    } catch {
      // already gone — fine
    }
    return;
  }
  await fs.mkdir(path.dirname(s.absolutePath), { recursive: true });
  await fs.writeFile(s.absolutePath, s.content);
  fileWatcherService.noteLocalWrite(s.absolutePath);
}

async function writeBundleFile(absolutePath: string, content: string | Buffer): Promise<void> {
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, content);
  fileWatcherService.noteLocalWrite(absolutePath);
}

/** Path identity as the filesystem sees it — folded where names are case-insensitive. */
function pathKey(absolutePath: string): string {
  const resolved = path.resolve(absolutePath);
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

/**
 * The name a renamed import item gets: `<base>-bundle`, then `-bundle-2`,
 * `-bundle-3`, … — the first one `taken` does not report as used. The base is
 * cut so the name stays within `maxLength` (agent names stop at 50, skill
 * names at 64).
 */
async function pickRenamedName(
  base: string,
  maxLength: number,
  taken: (candidate: string) => Promise<boolean>,
): Promise<string> {
  for (let n = 1; n <= 1000; n += 1) {
    const suffix = n === 1 ? '-bundle' : `-bundle-${n}`;
    const stem = base.slice(0, Math.max(1, maxLength - suffix.length)).replace(/-+$/, '');
    const candidate = `${stem}${suffix}`;
    if (!(await taken(candidate))) return candidate;
  }
  throw new Error(`no free name left for a renamed copy of ${base}`);
}

/** Strip a leading `mcpServers` field so `applyPolicyToValue` can walk it. */
function pickMcpServers(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const v = (raw as Record<string, unknown>).mcpServers;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  return v as Record<string, unknown>;
}

/** Strip a leading `hooks` field so `applyPolicyToValue` can walk it. */
function pickHooks(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const v = (raw as Record<string, unknown>).hooks;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  return v as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Service class
// ---------------------------------------------------------------------------

export interface ExportInput {
  projectSlug: string;
  includes: BundleSection[];
  secretsPolicy: SecretsPolicy;
  /** Required + must equal `true` when `secretsPolicy === 'included-explicit'`. */
  acknowledgedSecretInclusion?: boolean;
}

export interface ExportOutput {
  zipBuffer: Buffer;
  manifest: BundleManifest;
  /** Final filename (with `-WITH-SECRETS` enforced when applicable). */
  filename: string;
  secretsRemovedCount: number;
  secretsReplacedCount: number;
  hadPlaintextSecrets: boolean;
}

export interface ImportInput {
  projectSlug: string;
  zipBuffer: Buffer;
  /** When true, no R/W happens — only the preview is returned. */
  dryRun: boolean;
  /** Maps `"<domain>:<identity>"` → chosen action. Ignored when `dryRun`. */
  itemActions?: Record<string, ImportItemAction>;
  /**
   * Write-target fingerprints the preview saw (`ImportResult.targetFingerprints`).
   * When given, apply refuses with `StaleBundleTargetError` if a target it
   * would write has changed since (RU-10.2.1 #12).
   */
  expectedTargets?: Record<string, string>;
}

export interface ImportResult {
  manifest: BundleManifest;
  preview: ImportPreview;
  compatibility: ImportCompatibility;
  compatibilityDetail?: ImportCompatibilityDetail;
  appliedSummary?: ImportApplySummary;
  /** Dry run only — absolute write target → content fingerprint at preview time. */
  targetFingerprints?: Record<string, string>;
}

/**
 * Cached entry inside the in-memory `bundleTokenStore`. Lookup is by token —
 * the preview request stashes the parsed ZIP + manifest, the apply call
 * resolves the token and consumes the entry exactly once.
 */
interface BundleTokenEntry {
  projectSlug: string;
  zipBuffer: Buffer;
  manifest: BundleManifest;
  targetFingerprints: Record<string, string>;
  insertedAt: number;
}

class HarnessBundleService {
  /**
   * Token → bundle map. Preview stashes the ZIP keyed by a UUID; apply
   * resolves the token to retrieve the same buffer the user previewed. Stale
   * entries past the TTL are GC'd lazily on every preview/apply call.
   */
  private readonly bundleTokens = new Map<string, BundleTokenEntry>();

  // ====================  EXPORT  ============================================

  async export(input: ExportInput): Promise<ExportOutput> {
    const { projectSlug, includes, secretsPolicy } = input;

    if (secretsPolicy === 'included-explicit' && input.acknowledgedSecretInclusion !== true) {
      const err = new Error(
        '`acknowledgedSecretInclusion: true` is required when secretsPolicy === "included-explicit"',
      ) as NodeJS.ErrnoException;
      err.code = 'HARNESS_SECRET_ACK_MISSING';
      throw err;
    }

    const projectRoot = await projectService.resolveOriginalPath(projectSlug);
    const includeSet = new Set<BundleSection>(includes);

    // One placeholder-name registry for the whole bundle so two cards never
    // hand out the same ENV name for different secrets (RU-10.2.1 #13). The
    // sections are collected one after another, so which secret keeps the
    // bare name and which gets the `_2` suffix is the same on every export.
    const names = new PlaceholderNameRegistry();
    const collectors: Array<[BundleSection, () => Promise<CollectResult>]> = [
      ['claude-md', () => this.collectClaudeMd(projectRoot, projectSlug, secretsPolicy, names)],
      ['skills', () => this.collectSkills(projectRoot, projectSlug, secretsPolicy, names)],
      ['commands', () => this.collectCommands(projectRoot, projectSlug, secretsPolicy, names)],
      ['agents', () => this.collectAgents(projectRoot, projectSlug, secretsPolicy, names)],
      ['hooks', () => this.collectHooks(projectRoot, projectSlug, secretsPolicy, names)],
      ['mcp', () => this.collectMcp(projectRoot, projectSlug, secretsPolicy, names)],
      ['bmad', () => this.collectBmad(projectRoot, projectSlug, secretsPolicy, names)],
    ];
    const collections: CollectResult[] = [];
    for (const [section, collect] of collectors) {
      if (includeSet.has(section)) collections.push(await collect());
    }

    const items: BundleItem[] = [];
    const payloads: ZipPayload[] = [];
    let secretsRemovedCount = 0;
    let secretsReplacedCount = 0;
    for (const c of collections) {
      items.push(...c.items);
      payloads.push(...c.payloads);
      secretsRemovedCount += c.secretsRemovedCount;
      secretsReplacedCount += c.secretsReplacedCount;
    }

    const pluginDependencies = await this.collectPluginDependencies(projectSlug);

    const manifest: BundleManifest = {
      bundleVersion: HARNESS_BUNDLE_VERSION,
      hammocVersion: await readHammocVersion(),
      claudeCodeSpecVersion: null,
      createdAt: new Date().toISOString(),
      sourceProjectSlug: projectSlug,
      includes: includes.slice(),
      secretsPolicy,
      pluginDependencies,
      items,
    };

    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));
    for (const p of payloads) {
      zip.file(p.relativePath, p.content);
    }

    const zipBuffer = await zip.generateAsync({ type: 'nodebuffer' });

    const timestamp = manifest.createdAt.replace(/[:.]/g, '-');
    let filename = `hammoc-harness-${projectSlug}-${timestamp}.zip`;
    if (secretsPolicy === 'included-explicit') {
      // AC2.d-1 — server forces the WITH-SECRETS suffix; the caller cannot
      // override this filename. We strip the trailing `.zip`, append, then
      // re-add the extension. This makes the suffix visible in every
      // download manager / file viewer.
      filename = `hammoc-harness-${projectSlug}-${timestamp}-WITH-SECRETS.zip`;
    }

    return {
      zipBuffer,
      manifest,
      filename,
      secretsRemovedCount,
      secretsReplacedCount,
      hadPlaintextSecrets: secretsPolicy === 'included-explicit',
    };
  }

  // --- Export domain collectors --------------------------------------------

  private async collectClaudeMd(
    projectRoot: string,
    projectSlug: string,
    policy: SecretsPolicy,
    names: PlaceholderNameRegistry,
  ): Promise<CollectResult> {
    const filePath = path.join(projectRoot, 'CLAUDE.md');
    const text = await readTextIfPresent(filePath);
    if (text === null) return EMPTY_COLLECT;

    const filtered = applyPolicyToText({
      policy,
      names,
      domain: 'claude-md',
      cardName: 'CLAUDE.md',
      text,
    });

    const shareScope = await this.resolveShareScope(projectSlug, 'CLAUDE.md');
    return {
      items: [
        {
          domain: 'claude-md',
          identity: 'CLAUDE.md',
          relativePath: 'CLAUDE.md',
          sourceShareScope: shareScope,
        },
      ],
      payloads: [{ relativePath: 'CLAUDE.md', content: filtered.text }],
      secretsRemovedCount: filtered.removedCount,
      secretsReplacedCount: filtered.replacedCount,
    };
  }

  private async collectSkills(
    projectRoot: string,
    projectSlug: string,
    policy: SecretsPolicy,
    names: PlaceholderNameRegistry,
  ): Promise<CollectResult> {
    const skillsRoot = path.join(projectRoot, '.claude', 'skills');
    if (!(await pathExists(skillsRoot))) return EMPTY_COLLECT;

    const items: BundleItem[] = [];
    const payloads: ZipPayload[] = [];
    let removed = 0;
    let replaced = 0;

    let skillDirs: import('fs').Dirent[];
    try {
      skillDirs = await fs.readdir(skillsRoot, { withFileTypes: true });
    } catch {
      return EMPTY_COLLECT;
    }

    for (const dir of skillDirs) {
      if (!dir.isDirectory()) continue;
      // A methodology's skill (GroveSpec / WeaveDoc) is the methodology's to
      // install, not a harness asset of this project (RU-10.2.1 v2 verify7).
      if (methodologyOwningPath(`.claude/skills/${dir.name}`)) continue;
      const skillRoot = path.join(skillsRoot, dir.name);
      const skillMd = path.join(skillRoot, 'SKILL.md');
      const skillMdText = await readTextIfPresent(skillMd);
      if (skillMdText === null) continue; // not a real skill — silently skip

      const filtered = applyPolicyToMarkdown({
        policy,
        names,
        domain: 'skill',
        cardName: dir.name,
        text: skillMdText,
      });
      removed += filtered.removedCount;
      replaced += filtered.replacedCount;

      payloads.push({
        relativePath: `skills/${dir.name}/SKILL.md`,
        content: filtered.text,
      });

      // Bundle directories (`assets/`, `references/`, `examples/`, `scripts/`).
      // Copy every file under the skill root EXCEPT SKILL.md (already written).
      const walked = await walkFiles(skillRoot);
      for (const f of walked) {
        if (f.relativePath === 'SKILL.md') continue;
        const buf = await fs.readFile(f.absolutePath);
        // Every text file goes through the policy walker whatever its
        // extension; only binary content is shipped as raw Buffer. A YAML or
        // markdown file is filtered as one, so its YAML still reads
        // (RU-10.2.1 v2 verify9 new-A).
        if (isUtf8Text(buf)) {
          const applyPolicy = /\.ya?ml$/i.test(f.relativePath)
            ? applyPolicyToYaml
            : /\.md$/i.test(f.relativePath)
              ? applyPolicyToMarkdown
              : applyPolicyToText;
          const filteredText = applyPolicy({
            policy,
            names,
            domain: 'skill',
            cardName: `${dir.name}/${f.relativePath}`,
            text: buf.toString('utf-8'),
          });
          removed += filteredText.removedCount;
          replaced += filteredText.replacedCount;
          payloads.push({
            relativePath: `skills/${dir.name}/${f.relativePath}`,
            content: filteredText.text,
          });
        } else {
          payloads.push({
            relativePath: `skills/${dir.name}/${f.relativePath}`,
            content: buf,
          });
        }
      }

      const shareScope = await this.resolveShareScope(
        projectSlug,
        `.claude/skills/${dir.name}/SKILL.md`,
      );
      items.push({
        domain: 'skill',
        identity: dir.name,
        relativePath: `skills/${dir.name}/SKILL.md`,
        sourceShareScope: shareScope,
      });
    }

    return { items, payloads, secretsRemovedCount: removed, secretsReplacedCount: replaced };
  }

  private async collectCommands(
    projectRoot: string,
    projectSlug: string,
    policy: SecretsPolicy,
    names: PlaceholderNameRegistry,
  ): Promise<CollectResult> {
    const commandsRoot = path.join(projectRoot, '.claude', 'commands');
    if (!(await pathExists(commandsRoot))) return EMPTY_COLLECT;

    const items: BundleItem[] = [];
    const payloads: ZipPayload[] = [];
    let removed = 0;
    let replaced = 0;

    const walked = await walkFiles(commandsRoot);
    for (const f of walked) {
      if (!f.relativePath.toLowerCase().endsWith('.md')) continue;
      // BMad's command mirror (any file under its folder) comes with BMad's
      // install, not with a harness bundle (RU-10.2.1 v2 verify7).
      if (methodologyOwningPath(`.claude/commands/${f.relativePath}`)) continue;
      const text = await fs.readFile(f.absolutePath, 'utf-8');
      // Slash-name: replace OS separator with `:` and strip `.md`. e.g.
      // `BMad/agents/sm.md` → `/BMad:agents:sm`.
      const stem = f.relativePath.replace(/\.md$/i, '');
      const slashName = `/${stem.split(/[\\/]/).join(':')}`;

      const filtered = applyPolicyToMarkdown({
        policy,
        names,
        domain: 'command',
        cardName: stem,
        text,
      });
      removed += filtered.removedCount;
      replaced += filtered.replacedCount;

      payloads.push({
        relativePath: `commands/${f.relativePath}`,
        content: filtered.text,
      });
      const shareScope = await this.resolveShareScope(
        projectSlug,
        `.claude/commands/${f.relativePath}`,
      );
      items.push({
        domain: 'command',
        identity: slashName,
        relativePath: `commands/${f.relativePath}`,
        sourceShareScope: shareScope,
      });
    }
    return { items, payloads, secretsRemovedCount: removed, secretsReplacedCount: replaced };
  }

  private async collectAgents(
    projectRoot: string,
    projectSlug: string,
    policy: SecretsPolicy,
    names: PlaceholderNameRegistry,
  ): Promise<CollectResult> {
    const agentsRoot = path.join(projectRoot, '.claude', 'agents');
    if (!(await pathExists(agentsRoot))) return EMPTY_COLLECT;

    const items: BundleItem[] = [];
    const payloads: ZipPayload[] = [];
    let removed = 0;
    let replaced = 0;

    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(agentsRoot, { withFileTypes: true });
    } catch {
      return EMPTY_COLLECT;
    }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      if (!ent.name.toLowerCase().endsWith('.md')) continue;
      if (methodologyOwningPath(`.claude/agents/${ent.name}`)) continue;
      const abs = path.join(agentsRoot, ent.name);
      const text = await fs.readFile(abs, 'utf-8');
      const name = ent.name.replace(/\.md$/i, '');

      const filtered = applyPolicyToMarkdown({
        policy,
        names,
        domain: 'agent',
        cardName: name,
        text,
      });
      removed += filtered.removedCount;
      replaced += filtered.replacedCount;

      payloads.push({
        relativePath: `agents/${ent.name}`,
        content: filtered.text,
      });
      const shareScope = await this.resolveShareScope(
        projectSlug,
        `.claude/agents/${ent.name}`,
      );
      items.push({
        domain: 'agent',
        identity: name,
        relativePath: `agents/${ent.name}`,
        sourceShareScope: shareScope,
      });
    }
    return { items, payloads, secretsRemovedCount: removed, secretsReplacedCount: replaced };
  }

  private async collectHooks(
    projectRoot: string,
    projectSlug: string,
    policy: SecretsPolicy,
    names: PlaceholderNameRegistry,
  ): Promise<CollectResult> {
    const settingsPath = path.join(projectRoot, '.claude', 'settings.json');
    const settings = await readJsoncFile(settingsPath);
    if (!settings.parsed || settings.value == null) return EMPTY_COLLECT;
    const raw = settings.value;

    const hooksRaw = pickHooks(raw);
    const filtered = applyPolicyToValue({
      policy,
      names,
      domain: 'hook',
      cardName: 'hooks',
      value: hooksRaw,
    });
    const filteredHooks = (filtered.value as Record<string, unknown>) ?? {};

    const items: BundleItem[] = [];
    // Each hook is one BundleItem — identity is `event:groupIndex:hookIndex`
    // so that round-trip status comparison can find the matching slot in the
    // target project's settings.json without ambiguity.
    for (const [event, groupsUnknown] of Object.entries(filteredHooks)) {
      if (!Array.isArray(groupsUnknown)) continue;
      groupsUnknown.forEach((group, gi) => {
        if (!group || typeof group !== 'object') return;
        const hooks = (group as { hooks?: unknown }).hooks;
        if (!Array.isArray(hooks)) return;
        hooks.forEach((_h, hi) => {
          items.push({
            domain: 'hook',
            identity: `${event}:${gi}:${hi}`,
            relativePath: 'hooks-fragment.json',
            sourceShareScope: 'shared',
          });
        });
      });
    }

    // Also include the full filtered settings.json so a downstream tool can
    // reproduce the entire enabledPlugins + statusLine state if it wants. We
    // keep this best-effort — secrets are filtered here too.
    const filteredSettings = applyPolicyToValue({
      policy,
      names,
      domain: 'hook',
      cardName: 'settings',
      value: raw,
    });

    const payloads: ZipPayload[] = [
      {
        relativePath: 'hooks-fragment.json',
        content: JSON.stringify({ hooks: filteredHooks }, null, 2),
      },
      {
        relativePath: 'settings.json',
        content: JSON.stringify(filteredSettings.value, null, 2),
      },
    ];

    return {
      items,
      payloads,
      secretsRemovedCount: filtered.removedCount + filteredSettings.removedCount,
      secretsReplacedCount: filtered.replacedCount + filteredSettings.replacedCount,
    };
  }

  private async collectMcp(
    projectRoot: string,
    projectSlug: string,
    policy: SecretsPolicy,
    names: PlaceholderNameRegistry,
  ): Promise<CollectResult> {
    const mcpPath = path.join(projectRoot, '.mcp.json');
    const mcpFile = await readJsoncFile(mcpPath);
    if (!mcpFile.parsed || mcpFile.value == null) return EMPTY_COLLECT;
    const raw = mcpFile.value;

    const mcpServers = pickMcpServers(raw);
    const items: BundleItem[] = [];
    let removed = 0;
    let replaced = 0;
    const filteredServers: Record<string, unknown> = {};
    for (const [name, config] of Object.entries(mcpServers)) {
      const filtered = applyPolicyToValue({
        policy,
        names,
        domain: 'mcp',
        cardName: name,
        value: config,
      });
      removed += filtered.removedCount;
      replaced += filtered.replacedCount;
      if (filtered.value !== undefined) {
        filteredServers[name] = filtered.value;
      }
      const shareScope = await this.resolveShareScope(projectSlug, '.mcp.json');
      items.push({
        domain: 'mcp',
        identity: name,
        relativePath: '.mcp.json',
        sourceShareScope: shareScope,
      });
    }

    return {
      items,
      payloads: [
        {
          relativePath: '.mcp.json',
          content: JSON.stringify({ mcpServers: filteredServers }, null, 2),
        },
      ],
      secretsRemovedCount: removed,
      secretsReplacedCount: replaced,
    };
  }

  private async collectBmad(
    projectRoot: string,
    projectSlug: string,
    policy: SecretsPolicy,
    names: PlaceholderNameRegistry,
  ): Promise<CollectResult> {
    const filePath = path.join(projectRoot, '.bmad-core', 'core-config.yaml');
    const text = await readTextIfPresent(filePath);
    if (text === null) return EMPTY_COLLECT;

    const filtered = applyPolicyToYaml({
      policy,
      names,
      domain: 'bmad',
      cardName: 'core-config',
      text,
    });

    const shareScope = await this.resolveShareScope(
      projectSlug,
      '.bmad-core/core-config.yaml',
    );
    return {
      items: [
        {
          domain: 'bmad',
          identity: 'core-config.yaml',
          relativePath: 'bmad-core-config.yaml',
          sourceShareScope: shareScope,
        },
      ],
      payloads: [{ relativePath: 'bmad-core-config.yaml', content: filtered.text }],
      secretsRemovedCount: filtered.removedCount,
      secretsReplacedCount: filtered.replacedCount,
    };
  }

  /**
   * Active plugin dependencies — read `installed_plugins.json` + `enabledPlugins`
   * and emit only the entries currently enabled.
   */
  async collectPluginDependencies(projectSlug: string): Promise<BundlePluginRef[]> {
    try {
      const res = await harnessPluginService.listCards(projectSlug);
      const out: BundlePluginRef[] = [];
      for (const card of res.cards) {
        if (!card.enabled) continue;
        out.push({
          name: card.name,
          marketplace: card.marketplace,
          version: card.version || undefined,
        });
      }
      return out;
    } catch {
      // Plugin catalog read failure is non-fatal — return empty list. The
      // export still goes through (we never refuse to export a project just
      // because the plugin catalog is corrupted).
      return [];
    }
  }

  /**
   * Resolve a single path's share-scope verdict for manifest bookkeeping.
   * Best-effort — if the share-scope service throws (project not found, etc.)
   * we fall back to `'shared'` since we know the file already exists inside
   * the project tree.
   */
  private async resolveShareScope(
    projectSlug: string,
    relativePath: string,
  ): Promise<BundleSourceShareScope> {
    try {
      const res = await harnessShareScopeService.evaluate({
        projectSlug,
        relativePaths: [relativePath],
      });
      const scope = res.cards[relativePath];
      if (scope === 'fullyIgnored') return 'fullyIgnored';
      if (scope === 'local') return 'local';
      return 'shared';
    } catch {
      return 'shared';
    }
  }

  // ====================  IMPORT  ============================================

  async import(input: ImportInput): Promise<ImportResult> {
    const { projectSlug, zipBuffer, dryRun, itemActions } = input;

    // 1. Open the zip and read manifest first — every other path branch on
    //    compatibility consults the manifest.
    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(zipBuffer);
    } catch (err) {
      return emptyImportResult('malformed', {
        jsonError: `failed to open ZIP: ${(err as Error).message}`,
      });
    }

    // ZIP-slip guard runs on every entry up-front (including the implicit
    // directory markers JSZip emits) so we never even peek at a traversal
    // entry. Directory entries can carry traversal too — e.g. `/` (root) and
    // `../etc/` markers from JSZip's normalization of a malicious source
    // archive — so we do NOT exempt them. The guard throws
    // `UnsafeBundlePathError` which the caller treats as a 400.
    for (const entry of Object.keys(zip.files)) {
      assertSafeBundlePath(entry);
    }

    const reader = new BundleEntryReader(zip);
    const manifestText = await reader.text('manifest.json');
    if (manifestText === null) {
      return emptyImportResult('malformed', { jsonError: 'manifest.json missing from bundle' });
    }

    let manifestRaw: unknown;
    try {
      manifestRaw = JSON.parse(manifestText);
    } catch (err) {
      return emptyImportResult('malformed', { jsonError: (err as Error).message });
    }

    // 2. Loose check first — distinguish "future" / "invalid" from "malformed".
    const loose = loosenedManifestSchema.safeParse(manifestRaw);
    if (!loose.success) {
      return emptyImportResult('malformed', {
        issues: loose.error.issues.map((i) => ({ path: i.path as (string | number)[], message: i.message })),
      });
    }
    const declaredVersion = loose.data.bundleVersion;
    if (declaredVersion === undefined || declaredVersion < 1) {
      return emptyImportResult('invalid', { bundleVersion: declaredVersion });
    }
    if (declaredVersion > HARNESS_BUNDLE_VERSION) {
      return emptyImportResult('future', { bundleVersion: declaredVersion });
    }

    // 3. Strict check — full Zod schema.
    const strict = bundleManifestSchema.safeParse(manifestRaw);
    if (!strict.success) {
      return emptyImportResult('malformed', {
        issues: strict.error.issues.map((i) => ({ path: i.path as (string | number)[], message: i.message })),
      });
    }
    const manifest = strict.data as BundleManifest;

    // The entry names passed the ZIP-slip guard, but skill / agent / command
    // write targets are built from the manifest identity, so it gets the same
    // guard before anything reads or writes a target (RU-10.2.1 #1).
    for (const item of manifest.items) {
      assertSafeItemIdentity(item);
    }

    // 4. Compute preview rows
    const projectRoot = await projectService.resolveOriginalPath(projectSlug);
    const preview = await this.computePreview(projectRoot, manifest, zip, reader);

    if (dryRun) {
      return {
        manifest,
        preview,
        compatibility: 'compatible',
        targetFingerprints: await this.fingerprintTargets(projectRoot, manifest, zip, null),
      };
    }

    // 5. Apply — one import at a time per project, and inside the per-file
    //    queues the harness editors use for the two shared settings files,
    //    so the "still as previewed?" check and the writes run as one unit
    //    (RU-10.2.1 #12).
    const actions = itemActions ?? {};
    const summary = await withFileLock(`${projectRoot}#harness-bundle-import`, () =>
      withFileLock(path.join(projectRoot, '.mcp.json'), () =>
        withFileLock(path.join(projectRoot, '.claude', 'settings.json'), async () => {
          if (input.expectedTargets) {
            await this.assertTargetsUnchanged(projectRoot, manifest, zip, actions, input.expectedTargets);
          }
          return this.applyImport(projectRoot, manifest, zip, reader, actions);
        }),
      ),
    );

    return {
      manifest,
      preview,
      compatibility: 'compatible',
      appliedSummary: summary,
    };
  }

  /**
   * Every file one item's apply may write: skills write each bundled file
   * under `skills/<name>/`, every other domain writes its single target.
   */
  private writeTargetsFor(projectRoot: string, item: BundleItem, zip: JSZip): string[] {
    if (item.domain !== 'skill') return [this.targetPathFor(projectRoot, item)];
    const skillRoot = path.join(projectRoot, '.claude', 'skills', item.identity);
    const prefix = `skills/${item.identity}/`;
    return Object.keys(zip.files)
      .filter((name) => name.startsWith(prefix) && !zip.files[name].dir)
      .map((name) => path.join(skillRoot, name.slice(prefix.length)));
  }

  /** Fingerprints of the write targets of every item (`actions === null`) or of the applied ones. */
  private async fingerprintTargets(
    projectRoot: string,
    manifest: BundleManifest,
    zip: JSZip,
    actions: Record<string, ImportItemAction> | null,
  ): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const item of manifest.items) {
      if (actions && effectiveAction(item, actions) === 'skip') continue;
      for (const target of this.writeTargetsFor(projectRoot, item, zip)) {
        if (!(target in out)) out[target] = await fingerprint(target);
      }
    }
    return out;
  }

  private async assertTargetsUnchanged(
    projectRoot: string,
    manifest: BundleManifest,
    zip: JSZip,
    actions: Record<string, ImportItemAction>,
    expected: Record<string, string>,
  ): Promise<void> {
    const now = await this.fingerprintTargets(projectRoot, manifest, zip, actions);
    for (const [target, current] of Object.entries(now)) {
      if (expected[target] !== current) {
        throw new StaleBundleTargetError(path.relative(projectRoot, target).split(path.sep).join('/'));
      }
    }
  }

  private async computePreview(
    projectRoot: string,
    manifest: BundleManifest,
    zip: JSZip,
    reader: BundleEntryReader,
  ): Promise<ImportPreview> {
    const items: ImportPreviewItem[] = [];

    // Pre-compute known sections so unknownSections lists only the strangers.
    const unknownSections = manifest.includes.filter(
      (s) => !KNOWN_BUNDLE_SECTIONS.has(s),
    );

    // Drop items belonging to unknown sections from the preview rows
    // (AC5.b — unknown sections do not appear in the conflict UI).
    const knownItems = manifest.items.filter((it) => {
      switch (it.domain) {
        case 'claude-md':
          return KNOWN_BUNDLE_SECTIONS.has('claude-md');
        case 'skill':
          return KNOWN_BUNDLE_SECTIONS.has('skills');
        case 'mcp':
          return KNOWN_BUNDLE_SECTIONS.has('mcp');
        case 'hook':
          return KNOWN_BUNDLE_SECTIONS.has('hooks');
        case 'command':
          return KNOWN_BUNDLE_SECTIONS.has('commands');
        case 'agent':
          return KNOWN_BUNDLE_SECTIONS.has('agents');
        case 'bmad':
          return KNOWN_BUNDLE_SECTIONS.has('bmad');
        default:
          return false;
      }
    });

    // Items a methodology owns are not conflict rows — the apply never writes
    // them — so they are reported apart, like unknown sections
    // (RU-10.2.1 v2 verify7).
    const methodologyOwned: ImportMethodologyOwnedItem[] = [];
    for (const item of knownItems) {
      const methodology = methodologyOwnerOf(item);
      if (methodology) {
        methodologyOwned.push({ domain: item.domain, identity: item.identity, methodology });
        continue;
      }
      const verdict = await this.statusForItem(projectRoot, item, zip, reader);
      items.push(verdict);
    }

    const missingPlugins = await this.computeMissingPlugins(manifest);

    return { items, missingPlugins, unknownSections, methodologyOwned };
  }

  /**
   * Compare one bundle item to its destination on disk and produce the
   * preview row. Status semantics: `new` → nothing at the target yet (for a
   * hook: no identical hook registered), `same` → everything the apply would
   * write already holds exactly these bytes, `overwrite` → the apply would
   * change existing content, `conflict` → a directory sits where a file would
   * land, or the target cannot be read.
   */
  private async statusForItem(
    projectRoot: string,
    item: BundleItem,
    zip: JSZip,
    reader: BundleEntryReader,
  ): Promise<ImportPreviewItem> {
    const targetPath = this.targetPathFor(projectRoot, item);
    const targetRel = path.relative(projectRoot, targetPath).split(path.sep).join('/');

    let status: ImportItemStatus = 'new';
    try {
      const stat = await fs.stat(targetPath);
      if (stat.isDirectory()) {
        status = 'conflict';
      } else if (item.domain === 'hook') {
        status = await this.hookStatus(targetPath, item, reader);
      } else if (item.domain === 'mcp') {
        // `.mcp.json` holds every server; a per-server compare is not made,
        // and re-writing an identical server is harmless.
        status = 'overwrite';
      } else if (item.domain === 'skill') {
        status = await this.skillStatus(projectRoot, item, zip, reader);
      } else {
        const bundled = await reader.buffer(item.relativePath);
        status = bundled !== null && bundled.equals(await fs.readFile(targetPath)) ? 'same' : 'overwrite';
      }
    } catch (err) {
      if (err instanceof BundleTooLargeError) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Permission-denied / I/O — treat as conflict so the user sees it.
        status = 'conflict';
      }
    }

    const defaultAction: ImportItemAction =
      status === 'same' ? 'skip' : status === 'new' ? 'overwrite' : 'overwrite';

    return {
      domain: item.domain,
      identity: item.identity,
      status,
      defaultAction,
      targetPath: targetRel,
    };
  }

  /**
   * A hook import appends its group to the event (DESIGN-001), so the only
   * thing the preview has to tell is whether the very same hook — same event,
   * same matcher, same hook object — is already registered. If it is, the row
   * is `same` and defaults to `skip`, so re-importing a bundle does not
   * register every hook twice (RU-10.2.1 #5); otherwise the hook is `new`.
   */
  private async hookStatus(
    settingsPath: string,
    item: BundleItem,
    reader: BundleEntryReader,
  ): Promise<ImportItemStatus> {
    const text = await reader.text('hooks-fragment.json');
    if (text === null) return 'overwrite';
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return 'overwrite';
    }
    const bundleHooks = pickHooks(parsed);
    const [event, gi, hi] = item.identity.split(':');
    const groups = (bundleHooks as Record<string, unknown>)[event];
    if (!Array.isArray(groups)) return 'overwrite';
    const group = groups[Number(gi)] as { matcher?: unknown; hooks?: unknown[] } | undefined;
    const bundleHook = group?.hooks?.[Number(hi)];
    if (!bundleHook) return 'overwrite';

    const target = await readJsoncFile(settingsPath);
    if (!target.parsed) return 'conflict';
    const tGroups = (pickHooks(target.value) as Record<string, unknown>)[event];
    if (!Array.isArray(tGroups)) return 'new';
    const wanted = canonicalJson(bundleHook);
    const registered = tGroups.some((g) => {
      const tg = g as { matcher?: unknown; hooks?: unknown } | null;
      return (
        !!tg &&
        (tg.matcher ?? '') === (group?.matcher ?? '') &&
        Array.isArray(tg.hooks) &&
        tg.hooks.some((h) => canonicalJson(h) === wanted)
      );
    });
    return registered ? 'same' : 'new';
  }

  /**
   * A skill's apply writes every bundled file under `skills/<name>/`, so the
   * preview compares all of them, not just `SKILL.md` — a bundle that only
   * changes `scripts/run.py` must not read as `same` (RU-10.2.1 #11).
   */
  private async skillStatus(
    projectRoot: string,
    item: BundleItem,
    zip: JSZip,
    reader: BundleEntryReader,
  ): Promise<ImportItemStatus> {
    const prefix = `skills/${item.identity}/`;
    const skillRoot = path.join(projectRoot, '.claude', 'skills', item.identity);
    for (const name of Object.keys(zip.files)) {
      if (!name.startsWith(prefix) || zip.files[name].dir) continue;
      const bundled = await reader.buffer(name);
      let current: Buffer;
      try {
        current = await fs.readFile(path.join(skillRoot, name.slice(prefix.length)));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'overwrite';
        throw err;
      }
      if (bundled === null || !bundled.equals(current)) return 'overwrite';
    }
    return 'same';
  }

  /** Resolve where one bundle item should be written on the target project. */
  private targetPathFor(projectRoot: string, item: BundleItem): string {
    switch (item.domain) {
      case 'claude-md':
        return path.join(projectRoot, 'CLAUDE.md');
      case 'skill':
        return path.join(projectRoot, '.claude', 'skills', item.identity, 'SKILL.md');
      case 'command': {
        // identity is the slash-name (`/foo:bar:baz`) — convert back to a path.
        const stem = item.identity.replace(/^\//, '').split(':').join('/');
        return path.join(projectRoot, '.claude', 'commands', `${stem}.md`);
      }
      case 'agent':
        return path.join(projectRoot, '.claude', 'agents', `${item.identity}.md`);
      case 'mcp':
        return path.join(projectRoot, '.mcp.json');
      case 'hook':
        return path.join(projectRoot, '.claude', 'settings.json');
      case 'bmad':
        return path.join(projectRoot, '.bmad-core', 'core-config.yaml');
      default: {
        const _exhaustive: never = item.domain;
        throw new Error(`unreachable: ${_exhaustive as string}`);
      }
    }
  }

  /**
   * Where a renamed file-type item lands (RU-10.2.1 #2): a free name in the
   * same folder, missing both from disk and from `claimed` (every path the
   * other items of this import write). Agents and skills get a new file /
   * folder name (their frontmatter `name` follows at write time), a command a
   * new file name, CLAUDE.md and the BMad config a file beside the original.
   */
  private async renamedTargetFor(
    projectRoot: string,
    item: BundleItem,
    claimed: Set<string>,
  ): Promise<{ name: string; targetPath: string }> {
    let dir: string;
    let base: string;
    let ext = '';
    let maxLength = Number.POSITIVE_INFINITY;
    switch (item.domain) {
      case 'agent':
        dir = path.join(projectRoot, '.claude', 'agents');
        base = item.identity;
        ext = '.md';
        maxLength = 50;
        break;
      case 'skill':
        dir = path.join(projectRoot, '.claude', 'skills');
        base = item.identity;
        maxLength = 64;
        break;
      case 'command': {
        const segments = item.identity.replace(/^\//, '').split(':');
        base = segments.pop() ?? item.identity;
        dir = path.join(projectRoot, '.claude', 'commands', ...segments);
        ext = '.md';
        break;
      }
      case 'claude-md':
        dir = projectRoot;
        base = 'CLAUDE';
        ext = '.md';
        break;
      case 'bmad':
        dir = path.join(projectRoot, '.bmad-core');
        base = 'core-config';
        ext = '.yaml';
        break;
      default:
        throw new Error(`no file rename for ${item.domain} items`);
    }
    const name = await pickRenamedName(base, maxLength, async (candidate) => {
      const candidatePath = path.join(dir, `${candidate}${ext}`);
      if (claimed.has(pathKey(candidatePath))) return true;
      try {
        await fs.lstat(candidatePath);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      }
    });
    const targetPath = path.join(dir, `${name}${ext}`);
    claimed.add(pathKey(targetPath));
    return { name, targetPath };
  }

  private async computeMissingPlugins(manifest: BundleManifest): Promise<ImportMissingPlugin[]> {
    if (manifest.pluginDependencies.length === 0) return [];
    try {
      // `harnessPluginService.listCards` enumerates the USER-scope catalog
      // (~/.claude/plugins/installed_plugins.json), so the slug argument only
      // selects the current-project context for unrelated session metadata —
      // it does NOT scope the returned plugin set. Passing `sourceProjectSlug`
      // here looks like "source project's catalog" but is functionally
      // irrelevant to the comparison; the keyspace below (`name@marketplace`)
      // is process-wide. Keeping the slug pass-through for parity with other
      // callers; the semantics depend solely on user-scope state.
      const res = await harnessPluginService.listCards(manifest.sourceProjectSlug);
      const installedKeys = new Set(res.cards.map((c) => `${c.name}@${c.marketplace}`));
      return manifest.pluginDependencies.filter(
        (ref) => !installedKeys.has(`${ref.name}@${ref.marketplace}`),
      );
    } catch {
      return manifest.pluginDependencies.slice();
    }
  }

  // --- Apply ---------------------------------------------------------------

  private async applyImport(
    projectRoot: string,
    manifest: BundleManifest,
    zip: JSZip,
    reader: BundleEntryReader,
    itemActions: Record<string, ImportItemAction>,
  ): Promise<ImportApplySummary> {
    const snapshots: PreState[] = [];
    const results: ImportApplyItemResult[] = [];
    let applied = 0;
    let skipped = 0;
    let renamed = 0;
    const secretsRemovedCount = 0;
    const secretsReplacedCount = 0;

    // First: snapshot every target path that any action might touch. For mcp
    // and hook items the same target file is shared by N items — we only
    // snapshot once.
    const seenTargets = new Set<string>();
    for (const item of manifest.items) {
      if (effectiveAction(item, itemActions) === 'skip') continue;
      const target = this.targetPathFor(projectRoot, item);
      if (seenTargets.has(target)) continue;
      seenTargets.add(target);
      snapshots.push(await snapshot(target));
    }

    try {
      const mcpPath = path.join(projectRoot, '.mcp.json');
      const settingsPath = path.join(projectRoot, '.claude', 'settings.json');
      const touchedMcp = manifest.items.some(
        (i) => i.domain === 'mcp' && effectiveAction(i, itemActions) !== 'skip',
      );
      const touchedHook = manifest.items.some(
        (i) => i.domain === 'hook' && effectiveAction(i, itemActions) !== 'skip',
      );

      // Read the destination settings files once, as JSONC. A file that is
      // there but not JSONC is refused — rewriting it from a fragment would
      // drop everything else in it (RU-10.2.1 #4).
      const existingMcp = await readJsoncFile(mcpPath);
      if (touchedMcp && !existingMcp.parsed) throw unparseableSettingsError(mcpPath);
      const existingSettings = await readJsoncFile(settingsPath);
      if (touchedHook && !existingSettings.parsed) throw unparseableSettingsError(settingsPath);

      // Changed servers / hook events, patched into the files after the loop
      // so every other key, comment and trailing comma stays as it was.
      const mcpChanges = new Map<string, unknown>();
      const hookEvents: Record<string, unknown> = { ...pickHooks(existingSettings.value) };
      const touchedEvents = new Set<string>();

      // A renamed item must not land on anything that exists or that another
      // item of this import writes under its own name (RU-10.2.1 #2).
      const claimed = new Set<string>();
      const mcpKeysInUse = new Set(Object.keys(pickMcpServers(existingMcp.value)));
      for (const item of manifest.items) {
        const action = effectiveAction(item, itemActions);
        if (action === 'skip' || action === 'rename') continue;
        if (item.domain === 'mcp') mcpKeysInUse.add(item.identity);
        claimed.add(
          pathKey(
            item.domain === 'skill'
              ? path.join(projectRoot, '.claude', 'skills', item.identity)
              : this.targetPathFor(projectRoot, item),
          ),
        );
      }
      const toRelative = (absolutePath: string) =>
        path.relative(projectRoot, absolutePath).split(path.sep).join('/');
      const recordWritten = (item: BundleItem, action: ImportItemAction, finalPath: string, wasRenamed: boolean) => {
        if (wasRenamed) renamed += 1;
        else applied += 1;
        results.push({
          domain: item.domain,
          identity: item.identity,
          action,
          status: wasRenamed ? 'renamed' : 'applied',
          finalPath,
        });
      };

      // Per-domain dispatch.
      for (const item of manifest.items) {
        const action = effectiveAction(item, itemActions);
        if (action === 'skip') {
          skipped += 1;
          results.push({ domain: item.domain, identity: item.identity, action, status: 'skipped' });
          continue;
        }

        switch (item.domain) {
          case 'claude-md': {
            const text = await reader.text(item.relativePath);
            if (text === null) {
              skipped += 1;
              results.push({ domain: item.domain, identity: item.identity, action, status: 'skipped' });
              break;
            }
            const renamedTo = action === 'rename' ? await this.renamedTargetFor(projectRoot, item, claimed) : null;
            const targetPath = renamedTo?.targetPath ?? this.targetPathFor(projectRoot, item);
            if (renamedTo) snapshots.push(await snapshot(targetPath));
            if (action === 'appendSection') {
              const existing = (await readTextIfPresent(targetPath)) ?? '';
              const { appendMarkdownSections, splitMarkdownByH2 } = await import('@hammoc/shared');
              const next = appendMarkdownSections(existing, splitMarkdownByH2(text));
              await writeBundleFile(targetPath, next);
            } else {
              await writeBundleFile(targetPath, text);
            }
            recordWritten(item, action, toRelative(targetPath), renamedTo !== null);
            break;
          }
          case 'bmad':
          case 'command':
          case 'agent': {
            const text = await reader.text(item.relativePath);
            if (text === null) {
              skipped += 1;
              results.push({ domain: item.domain, identity: item.identity, action, status: 'skipped' });
              break;
            }
            const renamedTo = action === 'rename' ? await this.renamedTargetFor(projectRoot, item, claimed) : null;
            const targetPath = renamedTo?.targetPath ?? this.targetPathFor(projectRoot, item);
            if (renamedTo) snapshots.push(await snapshot(targetPath));
            // An agent is known by its frontmatter `name`, which must match the
            // file name — a renamed file alone would be a second card of the
            // same agent.
            const content =
              renamedTo && item.domain === 'agent' ? applyYamlFrontmatterPatch(text, { name: renamedTo.name }) : text;
            await writeBundleFile(targetPath, content);
            recordWritten(item, action, toRelative(targetPath), renamedTo !== null);
            break;
          }
          case 'skill': {
            const renamedTo = action === 'rename' ? await this.renamedTargetFor(projectRoot, item, claimed) : null;
            const skillRoot = renamedTo?.targetPath ?? path.join(projectRoot, '.claude', 'skills', item.identity);
            // Re-derive all skill files from the ZIP under `skills/<name>/`.
            const prefix = `skills/${item.identity}/`;
            for (const entryName of Object.keys(zip.files)) {
              if (!entryName.startsWith(prefix)) continue;
              if (zip.files[entryName].dir) continue;
              const rel = entryName.slice(prefix.length);
              const dest = path.join(skillRoot, rel);
              // Capture pre-state of nested files so rollback can restore them.
              snapshots.push(await snapshot(dest));
              let content = await reader.buffer(entryName);
              if (content === null) continue;
              // A renamed skill carries its new name in SKILL.md too, so the
              // engine and the skills panel do not see two skills of one name.
              if (renamedTo && rel === 'SKILL.md') {
                content = Buffer.from(
                  applyYamlFrontmatterPatch(content.toString('utf-8'), { name: renamedTo.name }),
                  'utf-8',
                );
              }
              await writeBundleFile(dest, content);
            }
            recordWritten(item, action, toRelative(path.join(skillRoot, 'SKILL.md')), renamedTo !== null);
            break;
          }
          case 'mcp': {
            // Read the bundle's `.mcp.json` once and record each chosen entry.
            // The target file is patched after the loop.
            const text = await reader.text('.mcp.json');
            let bundleObj: unknown;
            try {
              bundleObj = text === null ? undefined : JSON.parse(text);
            } catch {
              bundleObj = undefined;
            }
            const bundleServers = pickMcpServers(bundleObj) as Record<string, unknown>;
            if (Object.prototype.hasOwnProperty.call(bundleServers, item.identity)) {
              let serverKey = item.identity;
              if (action === 'rename') {
                serverKey = await pickRenamedName(item.identity, Number.POSITIVE_INFINITY, async (candidate) =>
                  mcpKeysInUse.has(candidate),
                );
                mcpKeysInUse.add(serverKey);
              }
              mcpChanges.set(serverKey, bundleServers[item.identity]);
              recordWritten(item, action, '.mcp.json', action === 'rename');
            } else {
              skipped += 1;
              results.push({ domain: item.domain, identity: item.identity, action, status: 'skipped' });
            }
            break;
          }
          case 'hook': {
            const text = await reader.text('hooks-fragment.json');
            let bundleObj: unknown;
            try {
              bundleObj = text === null ? undefined : JSON.parse(text);
            } catch {
              bundleObj = undefined;
            }
            const bundleHooks = pickHooks(bundleObj) as Record<string, unknown>;
            const [event, giStr, hiStr] = item.identity.split(':');
            const gi = Number(giStr);
            const hi = Number(hiStr);
            const bundleGroups = Array.isArray(bundleHooks[event]) ? (bundleHooks[event] as unknown[]) : [];
            const bundleGroup = bundleGroups[gi] as { matcher?: string; hooks?: unknown[] } | undefined;
            const bundleHook = bundleGroup?.hooks?.[hi];
            if (!bundleHook) {
              skipped += 1;
              results.push({ domain: item.domain, identity: item.identity, action, status: 'skipped' });
              break;
            }
            // Append the hook to the target's event slot. We keep this
            // additive (never delete existing target hooks) so an import
            // never silently destroys local hooks.
            //
            // Policy (DESIGN-001 — intentional, not a bug):
            //   This branch is "additive append". We do NOT dedup here: the
            //   preview reports a hook that is already registered (same
            //   event, matcher and hook object — `hookStatus`) as `same`,
            //   whose default action is `skip`, so a plain re-import does
            //   not reach this push. A `same` row the user explicitly sets
            //   to `overwrite` is a deliberate "register again".
            const targetGroups = hookEvents[event];
            const groupsArr = Array.isArray(targetGroups) ? [...targetGroups] : [];
            groupsArr.push({
              matcher: bundleGroup?.matcher,
              hooks: [bundleHook],
            });
            hookEvents[event] = groupsArr;
            touchedEvents.add(event);
            applied += 1;
            results.push({
              domain: item.domain,
              identity: item.identity,
              action,
              status: 'applied',
              finalPath: '.claude/settings.json',
            });
            break;
          }
          default: {
            const _exhaustive: never = item.domain;
            throw new Error(`unreachable: ${_exhaustive as string}`);
          }
        }
      }

      // Flush mcp / hook merges as patches on the existing text.
      if (mcpChanges.size > 0) {
        const ops = [...mcpChanges].map(([name, config]) => ({ path: ['mcpServers', name], value: config }));
        await writeBundleFile(mcpPath, applyJsoncPatch(existingMcp.text ?? '', ops));
      }
      if (touchedEvents.size > 0) {
        const ops = [...touchedEvents].map((event) => ({ path: ['hooks', event], value: hookEvents[event] }));
        await writeBundleFile(settingsPath, applyJsoncPatch(existingSettings.text ?? '', ops));
      }

      return {
        applied,
        skipped,
        renamed,
        results,
        secretsRemovedCount,
        secretsReplacedCount,
        hadPlaintextSecrets: manifest.secretsPolicy === 'included-explicit',
      };
    } catch (err) {
      // Roll back in reverse snapshot order so children land before parents
      // when both were created during the transaction.
      for (let i = snapshots.length - 1; i >= 0; i -= 1) {
        try {
          await restoreSnapshot(snapshots[i]);
        } catch {
          // best-effort — continue rolling back the rest
        }
      }
      throw err;
    }
  }

  // --------------------  Token store (preview → apply window) -------------

  /**
   * Stash a parsed bundle + its source ZIP behind a one-time token. The token
   * is what the apply call must echo. Tokens are GC'd lazily once they pass
   * the TTL — a 30-minute window mirrors the export dialog session length.
   */
  storeBundle(
    projectSlug: string,
    zipBuffer: Buffer,
    manifest: BundleManifest,
    targetFingerprints: Record<string, string>,
  ): string {
    this.gcTokenStore();
    // One pending bundle per project: each preview holds up to 50MB in memory
    // and the only other release path was a SUCCESSFUL apply, so repeated
    // previews (cancel, re-pick a file) accumulated buffers until process
    // exit. A newer preview for the same project supersedes the older one.
    for (const [token, entry] of this.bundleTokens) {
      if (entry.projectSlug === projectSlug) this.bundleTokens.delete(token);
    }
    const token = randomUUID();
    this.bundleTokens.set(token, {
      projectSlug,
      zipBuffer,
      manifest,
      targetFingerprints,
      insertedAt: Date.now(),
    });
    return token;
  }

  /**
   * TRUE consume: the entry is removed on lookup, so two concurrent applies
   * with the same token can never both run the import (the loser gets the
   * "expired or unknown" answer and must re-preview). Failure paths after
   * this point intentionally stay consumed — re-preview is the recovery.
   */
  consumeBundle(token: string): BundleTokenEntry | null {
    this.gcTokenStore();
    const entry = this.bundleTokens.get(token);
    if (!entry) return null;
    this.bundleTokens.delete(token);
    return entry;
  }

  releaseBundle(token: string): void {
    this.bundleTokens.delete(token);
  }

  private gcTokenStore(): void {
    const now = Date.now();
    for (const [token, entry] of this.bundleTokens) {
      if (now - entry.insertedAt > IMPORT_BUNDLE_TTL_MS) {
        this.bundleTokens.delete(token);
      }
    }
  }
}

const EMPTY_COLLECT: CollectResult = {
  items: [],
  payloads: [],
  secretsRemovedCount: 0,
  secretsReplacedCount: 0,
};

/**
 * The action the apply runs for one item. `appendSection` exists only for
 * CLAUDE.md; on any other item it falls back to `skip`, as the shared
 * `ImportItemAction` contract promises, instead of overwriting the target
 * (RU-10.2.1 #2).
 */
function effectiveAction(
  item: BundleItem,
  itemActions: Record<string, ImportItemAction>,
): ImportItemAction {
  // A methodology-owned path is never written, whatever the request says — so
  // the snapshot, the stale-target check and the writes all leave it alone
  // (RU-10.2.1 v2 verify7).
  if (methodologyOwnerOf(item)) return 'skip';
  const requested = itemActions[`${item.domain}:${item.identity}`] ?? 'skip';
  if (requested === 'appendSection' && item.domain !== 'claude-md') return 'skip';
  // A hook has no name to change — the screen offers no rename for it.
  if (requested === 'rename' && item.domain === 'hook') return 'skip';
  return requested;
}

/**
 * The methodology that owns the project path a command / skill / agent item
 * lands at under its own name, or `undefined` (RU-10.2.1 v2 verify7). The
 * other domains are not file-per-item and never sit in an owned path — the
 * `bmad` section is the project's BMad settings, chosen apart on export.
 */
function methodologyOwnerOf(
  item: Pick<BundleItem, 'domain' | 'identity'>,
): ImportMethodologyOwnedItem['methodology'] | undefined {
  let rel: string;
  switch (item.domain) {
    case 'command':
      rel = `.claude/commands/${item.identity.replace(/^\//, '').split(':').join('/')}.md`;
      break;
    case 'skill':
      rel = `.claude/skills/${item.identity}`;
      break;
    case 'agent':
      rel = `.claude/agents/${item.identity}.md`;
      break;
    default:
      return undefined;
  }
  return methodologyOwningPath(rel);
}

function emptyImportResult(
  compatibility: ImportCompatibility,
  detail?: ImportCompatibilityDetail,
): ImportResult {
  const stubManifest: BundleManifest = {
    bundleVersion: HARNESS_BUNDLE_VERSION,
    hammocVersion: '',
    claudeCodeSpecVersion: null,
    createdAt: '',
    sourceProjectSlug: '',
    includes: [],
    secretsPolicy: 'excluded',
    pluginDependencies: [],
    items: [],
  };
  return {
    manifest: stubManifest,
    preview: { items: [], missingPlugins: [], unknownSections: [] },
    compatibility,
    compatibilityDetail: detail,
  };
}

export const harnessBundleService = new HarnessBundleService();
export { HarnessBundleService };

// Re-export so callers do not have to grep through the utils folder.
export { UnsafeBundlePathError } from '../utils/assertSafeBundlePath.js';
// Reference os module to silence unused-import warnings when the cache-token
// store is the only consumer.
void os;
