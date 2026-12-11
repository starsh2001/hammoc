import { createHash } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import yaml from 'js-yaml';
import type {
  BmadConfig,
  BmadStatusResponse,
  BmadDocuments,
  BmadSupplementaryDoc,
  BmadAuxDocument,
  BmadEpicStatus,
  BmadStoryStatus,
  BmadParseError,
  DirEntry,
  GateParseError,
  Methodology,
} from '@hammoc/shared';
import { epicFilePatternToRegExp } from '@hammoc/shared';
import { createLogger } from '../utils/logger.js';
import { isWithin } from '../utils/pathContainment.js';
import {
  registerMethodologyStatusProvider,
  type MethodologyStatusProvider,
} from './methodologyStatusProvider.js';

const log = createLogger('bmadStatusService');

/**
 * Matches epic headers in various Markdown formats:
 *   # Epic 1: Name           (h1)
 *   ## Epic 1: Name          (h2)
 *   ### Epic 1: Name         (h3)
 *   # 6. Epic 1: Name        (numbered prefix)
 *   ## Epic 1 - Name         (dash separator)
 *   ## Epic 1 Name            (no separator)
 *   Epic 1: Name              (plain text, no heading prefix)
 * Capture groups: (1) epic number, (2) epic name
 */
const EPIC_HEADER_RE = /^(?:#{1,3}\s+)?(?:\d+\.\s+)?Epic\s+(\d+)[\s:–-]+(.+)/m;

const CONFIG_REL = '.bmad-core/core-config.yaml';

/** The gate decisions BMad's qa-gate template defines. */
const GATE_DECISIONS = ['PASS', 'CONCERNS', 'FAIL', 'WAIVED'];

/** Per-scan state: the project root and the parseErrors every sub-scan feeds. */
interface ScanContext {
  root: string;
  /**
   * The set of things that exist but could not be read, keyed by
   * source + file + message. A configured location can be read by two
   * sub-scans (the story folder by the auxiliary listing and the story scan,
   * the sharded PRD folder by the document check and the epic scan) — each
   * reaches the same verdict on its own, and the list states each fact once.
   * Only {@link report} adds to it.
   */
  errors: Map<string, BmadParseError>;
  /** Cached real path of the root (resolveInsideRoot). */
  realRoot?: Promise<string>;
  /**
   * The caller is probing whether this is a BMad project at all (board,
   * legacy route) — no `.bmad-core` then means NOT_BMAD_PROJECT. Off for the
   * methodology-status dispatch, where `resolveMethodology` already decided.
   */
  requireMarker: boolean;
}

/** Record a parse error once — a repeat of the same fact is not a second problem. */
function report(ctx: ScanContext, error: BmadParseError): void {
  const key = `${error.source}\u0000${error.file}\u0000${error.message}`;
  if (!ctx.errors.has(key)) ctx.errors.set(key, error);
}

/**
 * "The thing is not there" — every other fs error means it is there but was
 * not read. For a path probed as a file, ENOTDIR (a parent is a file) also
 * means absent; for a directory being listed it means the directory was
 * replaced by a file, which must be reported, not shown as empty.
 */
function isAbsentError(error: unknown, notDirIsAbsent = false): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || (notDirIsAbsent && code === 'ENOTDIR');
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? String(error);
}

function describeValue(v: unknown): string {
  return Array.isArray(v) ? 'a list' : typeof v === 'object' ? 'a mapping' : `${typeof v} ${JSON.stringify(v)}`;
}

/**
 * Fix state from the qa-fix markers that reference the current gate. Each QA
 * review that asks for fixes leaves one applied="false"; each Dev pass leaves
 * one applied="true". Counting them (rather than "any applied wins") keeps the
 * answer right when a re-review reuses the previous gate's `updated` value: the
 * new review's "needed" marker then outnumbers the old "applied" one. Document
 * order cannot decide it — Dev writes Completion Notes ABOVE QA Results.
 * The bmad-auto runtime applies the same rule.
 */
function qaFixStateFor(markers: Array<{ applied: boolean }>): 'applied' | 'needed' | undefined {
  if (markers.length === 0) return undefined;
  const applied = markers.filter((mk) => mk.applied).length;
  return applied >= markers.length - applied ? 'applied' : 'needed';
}

/**
 * Inline `Status:` line → its value, or undefined when the line is not one.
 * Emphasis opened before the key may close before the colon (`**Status**: X`)
 * or after it (`**Status:** X`); in the second form the closing marker sits at
 * the head of the value and is not part of it. The bmad-auto runtime ports this.
 */
function matchInlineStatus(line: string): string | undefined {
  const m = line.match(/^(\*{0,2})Status(\*{0,2})\s*:\s*(.+)/);
  if (!m) return undefined;
  const unclosed = m[1].length - m[2].length;
  let value = m[3];
  if (unclosed > 0 && value.startsWith('*'.repeat(unclosed))) value = value.slice(unclosed);
  value = value.trim();
  return value === '' ? undefined : value;
}


class BmadStatusService implements MethodologyStatusProvider<BmadStatusResponse> {
  /** First-class methodology this provider serves (Epic 43) — its registry key. */
  readonly methodology: Methodology = 'bmad';

  /**
   * Produce the BMad project status payload (MethodologyStatusProvider interface
   * method — the unified methodology-status endpoint dispatches through this).
   *
   * Degrades per the parser contract: an unparseable QA gate is surfaced via
   * `gateParseErrors` (treated as "no gate") rather than throwing; every other
   * thing that exists but could not be read or validated (a core-config value
   * of the wrong type or pointing outside the project, an unreadable directory
   * or document, a gate decision outside the vocabulary, a missing core-config
   * under an existing `.bmad-core`) is surfaced via `parseErrors` — never folded
   * into "absent / 0". Missing documents report `exists: false`; unknown story
   * status strings pass through verbatim. Only "not a BMad project" (no
   * `.bmad-core` at all, and only when `requireMarker`) / unparseable or
   * unreadable core-config throw.
   *
   * The dispatch calls this after `resolveMethodology` chose `bmad` — by the
   * marker or by the project-settings override — so a missing `.bmad-core` is
   * a broken BMad project to report like GroveSpec / WeaveDoc do, not 404.
   *
   * @param projectRoot Absolute path to the project root
   * @param options.requireMarker Probe mode (board / legacy route): no `.bmad-core` throws NOT_BMAD_PROJECT
   * @returns BmadStatusResponse
   * @throws Error with code 'NOT_BMAD_PROJECT' if `requireMarker` and neither .bmad-core/core-config.yaml nor .bmad-core exists
   * @throws Error with code 'CONFIG_PARSE_ERROR' if YAML parsing fails
   */
  async getStatus(projectRoot: string, options: { requireMarker?: boolean } = {}): Promise<BmadStatusResponse> {
    const ctx: ScanContext = { root: projectRoot, errors: new Map(), requireMarker: options.requireMarker ?? false };
    const config = await this.parseConfig(ctx);
    // The three sub-scans only depend on config — run them in parallel
    const [documents, auxiliaryDocuments, { epics, gateParseErrors }] = await Promise.all([
      this.checkDocuments(ctx, config),
      this.scanAuxiliaryDocuments(ctx, config),
      this.scanEpicsAndStories(ctx, config),
    ]);

    // The sub-scans push concurrently — order the list so the payload is stable.
    const parseErrors = [...ctx.errors.values()].sort(
      (a, b) => a.source.localeCompare(b.source) || a.file.localeCompare(b.file) || a.message.localeCompare(b.message),
    );
    return {
      config,
      documents,
      auxiliaryDocuments,
      epics,
      ...(gateParseErrors.length > 0 && { gateParseErrors }),
      ...(parseErrors.length > 0 && { parseErrors }),
    };
  }

  /**
   * Probe form of {@link getStatus} for callers that scan a project which may
   * not be BMad at all (the board, the legacy bmad-status route): a project
   * without `.bmad-core` throws NOT_BMAD_PROJECT, which they rely on.
   */
  async scanProject(projectRoot: string): Promise<BmadStatusResponse> {
    return this.getStatus(projectRoot, { requireMarker: true });
  }

  /**
   * Parse .bmad-core/core-config.yaml
   */
  private async parseConfig(ctx: ScanContext): Promise<BmadConfig> {
    const projectRoot = ctx.root;
    const configPath = path.join(projectRoot, '.bmad-core', 'core-config.yaml');

    let content: string;
    try {
      content = await fs.readFile(configPath, 'utf-8');
    } catch (error) {
      if (isAbsentError(error, true)) {
        // The `.bmad-core` marker is what made this a BMad project (detection
        // reads it, not the config) — when it is there, a missing core-config
        // is a broken BMad project to report, not "not BMad" (the GroveSpec /
        // WeaveDoc providers answer the same state with 200 + parseErrors).
        // Only a probe of a project with no marker at all is NOT_BMAD_PROJECT —
        // the board scans every project through here and relies on that code.
        // A project resolved as BMad by its settings override has no marker
        // either; that is the same broken install, reported the same way.
        const hasMarker = await this.isDirectory(path.join(projectRoot, '.bmad-core'));
        if (hasMarker || !ctx.requireMarker) {
          report(ctx, {
            source: 'config',
            file: CONFIG_REL,
            message: hasMarker
              ? 'core-config.yaml is missing — no configured locations were read'
              : '.bmad-core is missing — BMad is the selected methodology but it is not installed; no configured locations were read',
          });
          return {};
        }
        const err = new Error('BMad 프로젝트가 아닙니다. (.bmad-core/core-config.yaml 없음)');
        (err as NodeJS.ErrnoException).code = 'NOT_BMAD_PROJECT';
        throw err;
      }
      // File exists but can't be read (locked, permissions, etc.) — re-throw original
      throw error;
    }

    let parsed: Record<string, unknown>;
    try {
      const doc = yaml.load(content);
      // Empty / comment-only / scalar / sequence YAML parses WITHOUT throwing
      // (js-yaml returns undefined/null/primitive/array) — those are unreadable
      // configs and must classify as CONFIG_PARSE_ERROR, not escape as a raw
      // TypeError on the property reads below (which the controller would then
      // misreport as a generic SCAN_ERROR).
      if (doc === null || doc === undefined || typeof doc !== 'object' || Array.isArray(doc)) {
        throw new Error('core-config.yaml is not a mapping');
      }
      parsed = doc as Record<string, unknown>;
    } catch {
      const err = new Error('core-config.yaml 파싱 중 오류가 발생했습니다.');
      (err as NodeJS.ErrnoException).code = 'CONFIG_PARSE_ERROR';
      throw err;
    }

    const section = (key: string): Record<string, unknown> | undefined => {
      const v = parsed[key];
      return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
    };
    const prd = section('prd');
    const architecture = section('architecture');
    const qa = section('qa');

    // Every field is checked for its type before use — a cast alone lets a
    // hand-edited `devStoryLocation:\n  - docs/stories` (a sequence) reach
    // path.join as a TypeError, which takes the whole overview down. A value
    // of the wrong type is dropped (treated as unset) and reported.
    const reject = (key: string, why: string): undefined => {
      report(ctx, { source: 'config', file: CONFIG_REL, message: `${key} ${why} — ignored` });
      return undefined;
    };
    const str = (obj: Record<string, unknown> | undefined, key: string, label: string): string | undefined => {
      const v = obj?.[key];
      if (v === undefined || v === null) return undefined;
      return typeof v === 'string' ? v : reject(label, `must be a string (got ${describeValue(v)})`);
    };
    const bool = (obj: Record<string, unknown> | undefined, key: string, label: string): boolean | undefined => {
      const v = obj?.[key];
      if (v === undefined || v === null) return undefined;
      return typeof v === 'boolean' ? v : reject(label, `must be true or false (got ${describeValue(v)})`);
    };
    // Location values are joined onto the project root and then read
    // recursively into the response — one that climbs out of the root
    // (`devStoryLocation: ../..`) would list or parse files outside the
    // project. Containment is checked here on the text and again on the real
    // path at each read (symbolic links — see resolveInsideRoot).
    const location = (obj: Record<string, unknown> | undefined, key: string, label: string): string | undefined => {
      const v = str(obj, key, label);
      if (v === undefined) return undefined;
      return isWithin(path.join(projectRoot, v), projectRoot)
        ? v
        : reject(label, `points outside the project (${v})`);
    };

    return {
      prdFile: location(prd, 'prdFile', 'prd.prdFile'),
      prdSharded: bool(prd, 'prdSharded', 'prd.prdSharded'),
      prdShardedLocation: location(prd, 'prdShardedLocation', 'prd.prdShardedLocation'),
      epicFilePattern: str(prd, 'epicFilePattern', 'prd.epicFilePattern'),
      architectureFile: location(architecture, 'architectureFile', 'architecture.architectureFile'),
      architectureSharded: bool(architecture, 'architectureSharded', 'architecture.architectureSharded'),
      architectureShardedLocation: location(
        architecture, 'architectureShardedLocation', 'architecture.architectureShardedLocation',
      ),
      devStoryLocation: location(parsed, 'devStoryLocation', 'devStoryLocation'),
      qaLocation: location(qa, 'qaLocation', 'qa.qaLocation'),
    };
  }

  /**
   * Resolve a project-relative location for reading, refusing one whose REAL
   * path leaves the project (a symbolic link or junction under the root that
   * points elsewhere — the text check in parseConfig cannot see those). Returns
   * the absolute path to read, or null (reported) when it escapes. A location
   * that cannot be resolved at all is returned as-is so the read itself reports
   * it (absent vs unreadable).
   */
  private async resolveInsideRoot(
    ctx: ScanContext,
    rel: string,
    source: BmadParseError['source'],
  ): Promise<string | null> {
    const abs = path.join(ctx.root, rel);
    let real: string;
    try {
      real = await fs.realpath(abs);
    } catch {
      return abs;
    }
    ctx.realRoot ??= fs.realpath(ctx.root).catch(() => path.resolve(ctx.root));
    if (isWithin(real, await ctx.realRoot)) return abs;
    report(ctx, { source, file: rel, message: 'resolves outside the project (symbolic link) — not read' });
    return null;
  }

  private async isDirectory(p: string): Promise<boolean> {
    try {
      return (await fs.stat(p)).isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Record a read failure that is not "the thing is absent" — an
   * EACCES/EPERM/EBUSY directory (or one replaced by a file) must not be shown
   * as an empty one. `asFile` for a file read (ENOTDIR = a parent is a file).
   *
   * The one place a read failure becomes a row: the sentence states the fact
   * (this location, this error code), not what the reading sub-scan did with
   * it, so two sub-scans that fail on the same location (the document check's
   * stat and the epic scan's read of the PRD) record the same row once.
   */
  private reportUnreadable(
    ctx: ScanContext,
    error: unknown,
    source: BmadParseError['source'],
    rel: string,
    asFile = false,
  ): void {
    if (isAbsentError(error, asFile)) return;
    report(ctx, { source, file: rel, message: `could not be read (${errorCode(error)})` });
  }

  /** Well-known supplementary documents to check for in docs/ */
  private static readonly SUPPLEMENTARY_DOCS: Array<{ key: string; label: string; file: string }> = [
    { key: 'brainstorming', label: 'Brainstorming', file: 'docs/brainstorming-session-results.md' },
    { key: 'market-research', label: 'Market Research', file: 'docs/market-research.md' },
    { key: 'competitor-analysis', label: 'Competitor Analysis', file: 'docs/competitor-analysis.md' },
    { key: 'brief', label: 'Project Brief', file: 'docs/brief.md' },
    { key: 'front-end-spec', label: 'Frontend Spec', file: 'docs/front-end-spec.md' },
    { key: 'ui-architecture', label: 'UI Architecture', file: 'docs/ui-architecture.md' },
  ];

  /**
   * Check PRD, Architecture, and well-known supplementary documents.
   * For sharded documents, checks both the consolidated file and the sharded folder.
   */
  private async checkDocuments(ctx: ScanContext, config: BmadConfig): Promise<BmadDocuments> {
    const prdFile = config.prdFile || 'docs/prd.md';
    const prdShardedDir = config.prdShardedLocation || 'docs/prd';
    const archFile = config.architectureFile || 'docs/architecture.md';
    const archShardedDir = config.architectureShardedLocation || 'docs/architecture';

    const [prdFileExists, prdShardedExists, archFileExists, archShardedExists] = await Promise.all([
      this.pathExists(ctx, prdFile),
      config.prdSharded ? this.pathExists(ctx, prdShardedDir) : Promise.resolve(false),
      this.pathExists(ctx, archFile),
      config.architectureSharded ? this.pathExists(ctx, archShardedDir) : Promise.resolve(false),
    ]);

    // Scan well-known supplementary documents (always return all, preserving definition order)
    const supplementary: BmadSupplementaryDoc[] = await Promise.all(
      BmadStatusService.SUPPLEMENTARY_DOCS.map(async (doc) => {
        const exists = await this.pathExists(ctx, doc.file);
        return { key: doc.key, label: doc.label, exists, path: doc.file };
      }),
    );

    // Collect file lists for sharded directories
    const [prdShardedFiles, archShardedFiles] = await Promise.all([
      prdShardedExists ? this.listRoot(ctx, prdShardedDir, 'documents', /\.md$/) : Promise.resolve(undefined),
      archShardedExists ? this.listRoot(ctx, archShardedDir, 'documents', /\.md$/) : Promise.resolve(undefined),
    ]);

    return {
      prd: {
        exists: prdFileExists || prdShardedExists,
        path: prdFile,
        ...(config.prdSharded && { sharded: true, shardedPath: prdShardedDir }),
        ...(prdShardedFiles && { shardedFiles: prdShardedFiles }),
      },
      architecture: {
        exists: archFileExists || archShardedExists,
        path: archFile,
        ...(config.architectureSharded && { sharded: true, shardedPath: archShardedDir }),
        ...(archShardedFiles && { shardedFiles: archShardedFiles }),
      },
      supplementary,
    };
  }

  /**
   * Scan auxiliary documents (stories, qa directories)
   */
  private async scanAuxiliaryDocuments(
    ctx: ScanContext,
    config: BmadConfig
  ): Promise<BmadAuxDocument[]> {
    const auxDocs: BmadAuxDocument[] = [];

    if (config.devStoryLocation) {
      const storyFiles = await this.listRoot(ctx, config.devStoryLocation, 'stories', /^\d+\.\d+\..+\.md$/);
      auxDocs.push({
        type: 'stories',
        path: config.devStoryLocation,
        fileCount: this.countEntryFiles(storyFiles),
        ...(storyFiles && { files: storyFiles }),
      });
    }

    if (config.qaLocation) {
      const qaFiles = await this.listRoot(ctx, config.qaLocation, 'qa');
      auxDocs.push({
        type: 'qa',
        path: config.qaLocation,
        fileCount: this.countEntryFiles(qaFiles),
        ...(qaFiles && { files: qaFiles }),
      });
    }

    return auxDocs;
  }

  /**
   * Scan epic definitions and story files with status extraction
   */
  private async scanEpicsAndStories(
    ctx: ScanContext,
    config: BmadConfig
  ): Promise<{ epics: BmadEpicStatus[]; gateParseErrors: GateParseError[] }> {
    const gateParseErrors: GateParseError[] = [];
    const epicMap = new Map<number | string, string>();
    // Planned story count from PRD epic headers (## Story N.N / ### Story N.N)
    const plannedMap = new Map<number | string, Set<string>>();
    // Track which file each epic was found in (project-relative path)
    const epicFileMap = new Map<number | string, string>();

    // 3-step fallback strategy for epic discovery
    if (config.prdSharded && config.prdShardedLocation) {
      const shardedDir = await this.resolveInsideRoot(ctx, config.prdShardedLocation, 'documents');
      // The shared epic-file rule (RU-11.2 v2 verify27): a pattern without {n} selects no
      // epic file — its files go to the header scan below, as with an empty pattern.
      const pattern = config.epicFilePattern
        ? (epicFilePatternToRegExp(config.epicFilePattern) ?? undefined)
        : undefined;

      // Read every shard once, in parallel — both discovery passes below work
      // off the same in-memory contents instead of re-reading files from disk.
      // Map preserves readdir order so pass semantics stay deterministic.
      const shardContents = new Map<string, string>();
      if (shardedDir) try {
        const files = await fs.readdir(shardedDir);
        const relevant = files.filter((f) => f.endsWith('.md') || (pattern && pattern.test(f)));
        const contents = await Promise.all(
          relevant.map(async (file) => {
            try {
              return [file, await fs.readFile(path.join(shardedDir, file), 'utf-8')] as const;
            } catch {
              return null; // skip unreadable shards
            }
          })
        );
        for (const entry of contents) {
          if (entry) shardContents.set(entry[0], entry[1]);
        }
      } catch (err) {
        // Directory not found — no shards to scan; anything else is reported
        this.reportUnreadable(ctx, err, 'documents', config.prdShardedLocation);
      }

      // Step 1: Search for epic files using epicFilePattern
      // Uses substring match to tolerate numeric prefixes (e.g. "6-epic-1-foo.md")
      // Track files scanned here to avoid double-counting planned stories in Step 2
      const scannedFiles = new Set<string>();
      if (pattern) {
        for (const [file, content] of shardContents) {
          const match = file.match(pattern);
          if (!match) continue;
          scannedFiles.add(file);
          const epicNum = parseInt(match[1], 10);
          const nameMatch = content.match(EPIC_HEADER_RE);
          epicMap.set(epicNum, nameMatch ? nameMatch[2].trim() : `Epic ${epicNum}`);
          epicFileMap.set(epicNum, `${config.prdShardedLocation}/${file}`);
          this.countPlannedStories(content, plannedMap, epicNum);
        }
      }

      // Step 2: Scan all .md files for epic headers to fill gaps
      // Always run — Step 1 may only find some epics (e.g. epic-20, 21, 22)
      // while others (1–19) are defined in PRD shard files like 6-epic-details.md
      for (const [file, content] of shardContents) {
        if (!file.endsWith('.md')) continue;
        const regex = new RegExp(EPIC_HEADER_RE.source, 'gm');
        let match;
        const epicsInFile: number[] = [];
        while ((match = regex.exec(content)) !== null) {
          const epicNum = parseInt(match[1], 10);
          epicsInFile.push(epicNum);
          // Don't overwrite epics found in dedicated files (Step 1)
          if (!epicMap.has(epicNum)) {
            epicMap.set(epicNum, match[2].trim());
            epicFileMap.set(epicNum, `${config.prdShardedLocation}/${file}`);
          }
        }
        // Only count planned stories for files not already scanned in Step 1
        if (!scannedFiles.has(file)) {
          // Pass epic context for single-epic files so standalone "Story N" headers are counted
          const epicContext = epicsInFile.length === 1 ? epicsInFile[0] : undefined;
          this.countPlannedStories(content, plannedMap, epicContext);
        }
      }
    } else if (config.prdFile) {
      // Step 3: Monolithic PRD
      const prdPath = await this.resolveInsideRoot(ctx, config.prdFile, 'documents');
      if (prdPath) try {
        const content = await fs.readFile(prdPath, 'utf-8');
        const regex = new RegExp(EPIC_HEADER_RE.source, 'gm');
        let match;
        while ((match = regex.exec(content)) !== null) {
          const epicNum = parseInt(match[1], 10);
          epicMap.set(epicNum, match[2].trim());
          epicFileMap.set(epicNum, config.prdFile);
        }
        this.countPlannedStories(content, plannedMap);
      } catch (err) {
        // File not found — no epics planned yet; anything else is reported
        this.reportUnreadable(ctx, err, 'documents', config.prdFile, true);
      }
    }

    // Scan story files
    const storyMap = new Map<number | string, BmadStoryStatus[]>();
    // Per-story qa-fix markers: maps story file → all markers found, each with
    // the gate identifier (the gate's `updated` value) it references and whether
    // it is an applied fix (Dev) or a needed fix (QA). Compared against the
    // current gate below to derive gateFixState — no mtime guesswork.
    const qaFixMarkersByFile = new Map<string, Array<{ gate: string; applied: boolean }>>();
    const storiesDir = config.devStoryLocation
      ? await this.resolveInsideRoot(ctx, config.devStoryLocation, 'stories')
      : null;
    if (config.devStoryLocation && storiesDir) {
      try {
        const files = await fs.readdir(storiesDir);
        // Match story files: "1.1.story.md", "1.1.some-name.story.md",
        // or "2.1.kis-api-auth.md" (no ".story" suffix)
        const storyFileRegex = /^(\d+)\.(\d+)\..+\.md$/;
        // Backlog standalone stories: "BS-1.some-name.md"
        const bfStandaloneRegex = /^BS-(\d+)\..+\.md$/;

        // Read each story file once, in parallel; both the status/title meta and
        // the qa-fix markers are extracted from the same content.
        const parsedStories = await Promise.all(
          files.map(async (file) => {
            let epicKey: number | string;
            let match = file.match(storyFileRegex);
            if (match) {
              epicKey = parseInt(match[1], 10);
            } else if ((match = file.match(bfStandaloneRegex))) {
              epicKey = 'BS';
            } else {
              return null;
            }
            let content: string | null = null;
            try {
              content = await fs.readFile(path.join(storiesDir, file), 'utf-8');
            } catch {
              // Unreadable story — keep the card with Unknown status
            }
            return {
              file,
              epicKey,
              meta: content !== null
                ? this.extractStoryMeta(content)
                : { status: 'Unknown' } as { status: string; title?: string },
              markers: content !== null ? this.extractQaFixMarkers(content) : [],
              revision: content !== null ? createHash('sha1').update(content).digest('hex').slice(0, 12) : undefined,
            };
          })
        );

        for (const entry of parsedStories) {
          if (!entry) continue;
          const { file, epicKey, meta, markers, revision } = entry;
          if (markers.length > 0) qaFixMarkersByFile.set(file, markers);
          const stories = storyMap.get(epicKey) || [];
          stories.push({ file, status: meta.status, ...(meta.title && { title: meta.title }), ...(revision && { revision }) });
          storyMap.set(epicKey, stories);
        }
      } catch (err) {
        // Directory not found — no stories yet; anything else is reported
        this.reportUnreadable(ctx, err, 'stories', config.devStoryLocation);
      }
    }

    // Scan QA gate files to determine gate decisions per story
    // Gate files: qaLocation/gates/{epic}.{story}-{slug}.yml
    // Parse YAML to read the `gate` field (PASS|CONCERNS|FAIL|WAIVED)
    // When multiple gate files exist for the same story, use the newest one (by file mtime)
    const gateResults = new Map<string, { gate: string; updated?: string }>();
    const gatesRel = config.qaLocation ? `${config.qaLocation.replace(/[\\/]+$/, '')}/gates` : undefined;
    const gatesDir = gatesRel ? await this.resolveInsideRoot(ctx, gatesRel, 'gates') : null;
    if (gatesRel && gatesDir) {
      try {
        const gateFiles = await fs.readdir(gatesDir);
        // Stat all gate files in parallel, then group by story number keeping the newest
        const stattedGates = await Promise.all(
          gateFiles.map(async (gf) => {
            // Match regular (1.1-slug.yml) or standalone (BS-1-slug.yml)
            // Story id may have an optional patch segment (e.g. 28.0.5 for inserted prerequisite stories)
            const gateMatch = gf.match(/^(\d+\.\d+(?:\.\d+)?|BS-\d+)-.*\.yml$/);
            if (!gateMatch) return null;
            try {
              const stat = await fs.stat(path.join(gatesDir, gf));
              return { file: gf, storyId: gateMatch[1], mtime: stat.mtimeMs };
            } catch {
              return null; // Skip unreadable gate files
            }
          })
        );
        const latestGatePerStory = new Map<string, { file: string; mtime: number }>();
        for (const entry of stattedGates) {
          if (!entry) continue;
          const existing = latestGatePerStory.get(entry.storyId);
          // Equal mtimes (a fresh clone stamps every file alike) fall back to
          // the file name, so the winner never depends on readdir order — the
          // bmad-auto runtime applies the same rule, keeping the two in step.
          if (
            !existing ||
            entry.mtime > existing.mtime ||
            (entry.mtime === existing.mtime && entry.file > existing.file)
          ) {
            latestGatePerStory.set(entry.storyId, { file: entry.file, mtime: entry.mtime });
          }
        }
        // Read the latest gate files in parallel; parse in deterministic order
        // below so gateParseErrors keeps a stable ordering.
        const gateReads = await Promise.all(
          Array.from(latestGatePerStory.entries()).map(async ([storyId, { file }]) => {
            try {
              const content = await fs.readFile(path.join(gatesDir, file), 'utf-8');
              return { storyId, file, content, readError: undefined as unknown };
            } catch (err) {
              return { storyId, file, content: undefined as string | undefined, readError: err };
            }
          })
        );
        for (const { storyId, file, content, readError } of gateReads) {
          try {
            if (readError !== undefined || content === undefined) throw readError;
            // CORE_SCHEMA, not the default: the default schema turns an unquoted
            // `updated: 2026-01-01T00:00:00Z` into a Date, which drops the gate's
            // identity below — the bmad-auto runtime reads the same line as text,
            // and the markers carry that text.
            const parsed = yaml.load(content, { schema: yaml.CORE_SCHEMA }) as Record<string, unknown> | null;
            const gate = (typeof parsed?.gate === 'string') ? parsed.gate.trim().toUpperCase() : '';
            // `updated` is the gate's identity for marker matching. Stored as-is
            // (string compare); when QA re-reviews it changes, invalidating any
            // stale qa-fix marker that pointed at the previous gate.
            const updated = (typeof parsed?.updated === 'string') ? parsed.updated.trim() : undefined;
            if (GATE_DECISIONS.includes(gate)) {
              gateResults.set(storyId, { gate, updated });
            } else {
              // A gate that parses but carries no decision, or one outside the
              // template vocabulary (`PASSED`, `FIXED`), routes no action — say
              // so instead of passing it through as an unknown badge.
              report(ctx, {
                source: 'gates',
                file: `${gatesRel}/${file}`,
                message: gate
                  ? `gate value "${gate}" is not one of ${GATE_DECISIONS.join('|')} — treated as no gate`
                  : 'no gate: decision — treated as no gate',
              });
            }
          } catch (err) {
            // Skip unparseable gate files but warn so the operator can spot a
            // malformed YAML (e.g. unescaped quotes) instead of silently missing
            // the gate decision. Also collect it so the UI can show a banner —
            // an unparseable gate is treated as "no gate" and silently misroutes
            // the next-step recommendation.
            const message = (err as Error)?.message ?? String(err);
            log.warn(
              `Failed to parse QA gate file ${file} (story ${storyId}); ` +
              `gate decision will be missing in the overview. Reason: ${message}`,
            );
            gateParseErrors.push({ file, storyId, message });
          }
        }
      } catch (err: unknown) {
        // ENOENT = no gates yet. Any other failure (EACCES, EBUSY from an
        // antivirus/sync lock) degrades to "gates not read" rather than
        // failing the whole status payload.
        this.reportUnreadable(ctx, err, 'gates', gatesRel);
      }
    }

    // Apply gate results to stories. We do NOT infer fix state from file mtime —
    // that heuristic mis-fired because review-story writes the story (QA Results)
    // after the gate, making a freshly-reviewed story look stale. Instead, QA and
    // Dev leave explicit markers recording which gate they relate to (the gate's
    // `updated` value); gateFixState is derived by matching them against the
    // CURRENT gate, so a later re-review (new `updated`) invalidates stale markers.
    for (const stories of storyMap.values()) {
      for (const story of stories) {
        // Match regular (1.1), patch-versioned (28.0.5), or standalone (BS-1) story IDs
        const num = story.file.match(/^(\d+\.\d+(?:\.\d+)?)/)?.[1]
          ?? story.file.match(/^(BS-\d+)/)?.[1];
        if (!num) continue;
        const gateInfo = gateResults.get(num);
        if (!gateInfo) continue;
        story.gateResult = gateInfo.gate;
        // Derive gateFixState from markers referencing the CURRENT gate. No
        // marker for the current gate → undefined → UI shows both actions.
        if (gateInfo.updated !== undefined) {
          const forThisGate = (qaFixMarkersByFile.get(story.file) ?? []).filter((mk) => mk.gate === gateInfo.updated);
          story.gateFixState = qaFixStateFor(forThisGate);
        }
      }
    }

    // Merge: ensure epics from storyMap appear even if not in epicMap
    for (const epicKey of storyMap.keys()) {
      if (!epicMap.has(epicKey)) {
        if (epicKey === 'BS') {
          epicMap.set(epicKey, 'Standalone Stories');
        } else {
          epicMap.set(epicKey, `Epic ${epicKey}`);
        }
      }
    }

    // Build sorted result: regular epics first (numeric sort), then BS
    const epics: BmadEpicStatus[] = Array.from(epicMap.entries())
      .sort((a, b) => {
        const aIsNum = typeof a[0] === 'number';
        const bIsNum = typeof b[0] === 'number';
        if (aIsNum && bIsNum) return (a[0] as number) - (b[0] as number);
        if (aIsNum) return -1;
        if (bIsNum) return 1;
        // BS always goes last
        if (a[0] === 'BS') return 1;
        if (b[0] === 'BS') return -1;
        return String(a[0]).localeCompare(String(b[0]), undefined, { numeric: true });
      })
      .map(([number, name]) => ({
        number,
        name,
        stories: (storyMap.get(number) || []).sort((a, b) => a.file.localeCompare(b.file, undefined, { numeric: true })),
        ...(plannedMap.has(number) && {
          plannedStories: plannedMap.get(number)!.size,
          plannedStoryIds: [...plannedMap.get(number)!].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
        }),
        ...(epicFileMap.has(number) && { filePath: epicFileMap.get(number) }),
      }));

    return { epics, gateParseErrors };
  }

  /**
   * Collect planned story identifiers from PRD content by matching story headers.
   * Matches: "## Story 3.1: ...", "### Story 3.1: ...", "## Story 3.1 — ..."
   * Also matches standalone format: "### Story 1: ..." when epicContext is provided.
   * Uses a Set per epic to deduplicate stories that appear in multiple files.
   */
  private countPlannedStories(content: string, plannedMap: Map<number | string, Set<string>>, epicContext?: number | string): void {
    // Match regular stories: "Story 3.1", "Story 1"
    const regex = /^#{2,3}\s+Story\s+(\d+(?:\.\d+){0,2})/gm;
    let match;
    while ((match = regex.exec(content)) !== null) {
      const rawId = match[1];
      let epicKey: number | string;
      let storyId: string;

      if (rawId.includes('.')) {
        // Dotted format: "Story 3.1" → epic 3, story "3.1"
        storyId = rawId;
        epicKey = parseInt(rawId.split('.')[0], 10);
      } else if (epicContext != null) {
        // Standalone format: "Story 1" in an epic-specific file → "epicContext.rawId"
        storyId = `${epicContext}.${rawId}`;
        epicKey = epicContext;
      } else {
        // Standalone without context — can't determine epic, skip
        continue;
      }

      if (!plannedMap.has(epicKey)) {
        plannedMap.set(epicKey, new Set());
      }
      plannedMap.get(epicKey)!.add(storyId);
    }

  }

  /**
   * Extract Status and title from story file content.
   * Scans line-by-line up to MAX_LINES so long Markdown blockquotes
   * (e.g. multi-paragraph "status journey" notes) cannot push the Status
   * heading out of the scanned head region. Blockquote lines are skipped
   * so a `> **Status ...` note never shadows the real `## Status` heading.
   */
  extractStoryMeta(content: string): { status: string; title?: string } {
    const MAX_LINES = 200;
    let status = 'Unknown';
    let title: string | undefined;
    let awaitingStatusValue = false;

    const lines = content.split('\n', MAX_LINES);
    for (const rawLine of lines) {
      const line = rawLine.replace(/\r$/, '');

      // Skip Markdown blockquote lines so prose mentioning "Status" does
      // not shadow the real heading.
      if (/^\s*>/.test(line)) continue;

      if (awaitingStatusValue) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        // Stop hunting if we hit another heading before a value (malformed file)
        if (trimmed.startsWith('#')) {
          awaitingStatusValue = false;
          continue;
        }
        status = trimmed;
        awaitingStatusValue = false;
        if (title) break;
        continue;
      }

      // Format 3: "## Status: Done"
      const inlineHeading = line.match(/^## Status\s*:\s*(.+)/);
      if (inlineHeading) {
        status = inlineHeading[1].trim();
        if (title) break;
        continue;
      }

      // Formats 1 & 2: "## Status" followed by value on next non-empty line
      if (/^## Status\s*$/.test(line)) {
        awaitingStatusValue = true;
        continue;
      }

      // Formats 4 & 5: "Status: Done", "**Status**: Done" or "**Status:** Done"
      const inlineKv = matchInlineStatus(line);
      if (inlineKv !== undefined) {
        status = inlineKv;
        if (title) break;
        continue;
      }

      // Title: "# Story 1.1: Title", "# Story BS-1: Title", "# Story: Title"
      if (!title) {
        const titleMatch = line.match(/^#\s+Story(?:\s+(?:BS-)?[\d]+(?:\.\d+){0,2})?[:\s–-]+(.+)/);
        if (titleMatch) {
          title = titleMatch[1].trim();
          if (status !== 'Unknown') break;
        }
      }
    }

    return { status, ...(title && { title }) };
  }

  /**
   * Scan a story file for Hammoc qa-fix markers:
   *   <!-- hammoc:qa-fix gate="<gate updated value>" applied="true|false" -->
   * QA's review leaves applied="false" (fix needed) in QA Results; Dev's
   * apply-qa-fixes leaves applied="true" (fix done) in Completion Notes. Returns
   * every marker found. Scans the whole content because markers can sit well past
   * the head region scanned by extractStoryMeta.
   */
  private extractQaFixMarkers(content: string): Array<{ gate: string; applied: boolean }> {
    const re = /<!--\s*hammoc:qa-fix\s+gate="([^"]*)"\s+applied="(true|false)"\s*-->/g;
    const markers: Array<{ gate: string; applied: boolean }> = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      markers.push({ gate: m[1].trim(), applied: m[2] === 'true' });
    }
    return markers;
  }

  /**
   * Does the project-relative document exist? Only an absent path is `false`
   * silently — a stat that fails for another reason (EACCES, EIO) also answers
   * `false` (the document was not read) but is reported, so an unreadable PRD
   * is not presented as one that was never written.
   */
  private async pathExists(ctx: ScanContext, rel: string): Promise<boolean> {
    try {
      await fs.stat(path.join(ctx.root, rel));
      return true;
    } catch (err) {
      this.reportUnreadable(ctx, err, 'documents', rel, true);
      return false;
    }
  }

  private async countFiles(dirPath: string, filter?: RegExp): Promise<number> {
    try {
      const entries = await fs.readdir(dirPath);
      if (filter) {
        return entries.filter((e) => filter.test(e)).length;
      }
      return entries.length;
    } catch {
      return 0;
    }
  }

  /** Count only files (non-directory entries) recursively */
  private countEntryFiles(entries: DirEntry[] | undefined): number {
    if (!entries) return 0;
    let count = 0;
    for (const e of entries) {
      if (e.isDir) {
        count += this.countEntryFiles(e.children);
      } else {
        count++;
      }
    }
    return count;
  }

  /**
   * List a configured project-relative directory: refuses one whose real path
   * leaves the project, and reports a read failure other than "absent".
   */
  private async listRoot(
    ctx: ScanContext,
    rel: string,
    source: BmadParseError['source'],
    filter?: RegExp,
  ): Promise<DirEntry[] | undefined> {
    const dirPath = await this.resolveInsideRoot(ctx, rel, source);
    if (!dirPath) return undefined;
    try {
      return await this.listEntries(dirPath, filter);
    } catch (err) {
      this.reportUnreadable(ctx, err, source, rel);
      return undefined;
    }
  }

  /**
   * List directory entries (files + sub-directories). Optionally filter files by
   * regex. Throws when `dirPath` itself cannot be read (listRoot reports it).
   *
   * A symbolic link (or junction) to a directory is listed but never descended
   * into: following links let `docs/qa/self -> .` recurse until the path-length
   * limit and let a link inside the project expose a tree outside it.
   */
  private async listEntries(dirPath: string, filter?: RegExp): Promise<DirEntry[]> {
    const names = await fs.readdir(dirPath);
    const sorted = names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    // Stat (and recurse into) all entries in parallel; order is preserved
    // because Promise.all keeps the sorted array's positions.
    const entries = await Promise.all(
      sorted.map(async (name): Promise<DirEntry | null> => {
        const fullPath = path.join(dirPath, name);
        try {
          const own = await fs.lstat(fullPath);
          if (own.isSymbolicLink()) {
            const target = await fs.stat(fullPath).catch(() => null);
            if (target?.isDirectory()) return { name, isDir: true, children: [] };
          } else if (own.isDirectory()) {
            const children = await this.listEntries(fullPath).catch(() => []);
            return { name, isDir: true, children };
          }
          if (!filter || filter.test(name)) {
            return { name };
          }
          return null;
        } catch {
          return null; // skip entries we can't stat
        }
      })
    );
    return entries.filter((e): e is DirEntry => e !== null);
  }
}

export const bmadStatusService = new BmadStatusService();

// Self-register on module load so importing this module wires the 'bmad' provider
// into the methodology-status registry (Epic 43, Story 43.2).
registerMethodologyStatusProvider(bmadStatusService);
