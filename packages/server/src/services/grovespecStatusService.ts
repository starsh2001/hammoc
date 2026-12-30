import { execFile } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import yaml from 'js-yaml';
import {
  GROVESPEC_FORMAT_VERSIONS,
  GROVESPEC_NODE_ROLES,
  GROVESPEC_NODE_STATUSES,
  type GrovespecAnyStatusResponse,
  type GrovespecConfig,
  type GrovespecDerived,
  type GrovespecFormatVersion,
  type GrovespecHotfixState,
  type GrovespecMilestoneState,
  type GrovespecNodeRole,
  type GrovespecNodeStatus,
  type GrovespecPackageState,
  type GrovespecPackageV2,
  type GrovespecParseError,
  type GrovespecRecheckCandidate,
  type GrovespecRecheckState,
  type GrovespecReviewCycle,
  type GrovespecSpecDocs,
  type GrovespecStatusResponse,
  type GrovespecTreeNode,
  type Methodology,
} from '@hammoc/shared';
import {
  registerMethodologyStatusProvider,
  type MethodologyStatusProvider,
} from './methodologyStatusProvider.js';
import { grovespecRuntimeDir } from '../utils/bundledMethodology.js';
import { realPathEscapes } from '../utils/pathContainment.js';
import { DEFAULT_PATHS_V2, readGrovespecStatusV2, readPackagesV2, type GrovespecNodePrefix } from './grovespecStatusV2.js';
import { grovespecUpgradeOffer } from './grovespecUpgrade.js';

const CONFIG_FILE = '.grovespec/config.yaml';
const CANDIDATES_FILE = '.grovespec/candidates.yaml';
const WAITS_FILE = '.grovespec/waits.yaml';

// The shipped runtime's CLI, never a project's own copy: a project's executable
// methodology files are not trusted code. The provider reads the runtime's
// documented status model (`status --json`, protocol grovespec-status/v1 —
// FORMATS.md "status --json") instead of importing its internal modules, whose
// signatures are no contract between releases. Which bundled version runs is
// found per run, the way the install picker finds it: a path pinned at build
// time kept a running server pointing at the directory a bundle swap removed.
// It is the newest bundle that reads the project's format (GroveSpec 1.0 moved
// to format 2): the newest bundle overall would refuse a format-1 project.
export async function bundledCli(format: string): Promise<string> {
  const root = await grovespecRuntimeDir(format);
  if (root === null) throw new Error('no GroveSpec runtime is bundled with this server (resources/grovespec is empty)');
  return path.join(root, '.grovespec', 'bin', 'grovespec.mjs');
}
const STATUS_PROTOCOL = 'grovespec-status/v1';
/** Per-run ceiling. A run takes about a second on a 50-node project. */
const STATUS_TIMEOUT_MS = 30_000;

/** The part of `status --json` this provider reads. */
interface RuntimeStatus {
  protocol: string;
  waits: { problems: string[] };
  recheck: { broken: string | null; open: Array<GrovespecRecheckCandidate & { armed: boolean }> };
  retro: { owed: boolean; broken: string | null };
  /** Per node, in tree order; `next` = the step in status's words (null unless runnable). */
  nodes?: Array<{ id: string; status: string; next: string | null }>;
  /** The work-package ledger (GroveSpec 0.30.0). */
  packages?: { problems: string[]; list: Array<{ id: string; model: string; nodes: string[]; open: boolean }> };
  /** Hotfix commits owing their alignment (GroveSpec 0.29.0). */
  hotfixes?: { owed: Array<{ commit: string; subject: string }>; broken: string | null };
}

/** The work-package ledger (GroveSpec 0.30.0): fixed beside the config, never under paths. */
const PACKAGES_FILE = '.grovespec/packages.yaml';

const execFileAsync = promisify(execFile);

/** paths.review/retro-N.md — one closed milestone per record (FORMATS.md). */
const RETRO_FILE_RE = /^retro-([0-9]+)\.md$/;

/**
 * Contract-default artifact locations (GroveSpec templates/config.yaml).
 * Applied per-key whenever config.yaml is absent, unparseable, omits the key,
 * or the configured value escapes the project root.
 */
const DEFAULT_PATHS: GrovespecConfig['paths'] = {
  brief: 'docs/brief.md',
  tree: 'docs/tree.md',
  conventions: 'docs/conventions.md',
  tasks: 'docs/tasks/',
  ref: 'docs/ref/',
  findings: 'docs/findings.md',
  restructuring: 'docs/restructuring.md',
  review: '.grovespec/review/',
};

/** Node-file filter — the node id is the filename minus `.md`: `TASK-*.md` (format 1), `SPEC-*.md` (format 2). */
const nodeFileRe = (prefix: GrovespecNodePrefix): RegExp => new RegExp(`^${prefix}-.+\\.md$`);
/** A node id of the format's prefix (core.mjs isNodeId). */
const nodeIdRe = (prefix: GrovespecNodePrefix): RegExp => new RegExp(`^${prefix}-[0-9]+$`);
/** What the parse errors call a node file. */
const nodeNoun = (prefix: GrovespecNodePrefix): string => (prefix === 'SPEC' ? 'spec' : 'task');

/**
 * review/ filename contract: `tree.verify.yaml` (decomposition cycle) |
 * `<id>.verify.yaml` (spec cycle) | `<id>.review.yaml` (code cycle).
 */
const REVIEW_FILE_RE = /^(.+)\.(verify|review)\.yaml$/;

/** Tree-parse intermediate — flat indexes alongside the nested forest. */
export interface ParsedTree {
  roots: GrovespecTreeNode[];
  byId: Map<string, GrovespecTreeNode>;
  /** Document order (== DFS pre-order: tree.md lists parents before children). */
  order: string[];
  parentOf: Map<string, string | undefined>;
  /** Depth per node — root = 1. */
  depthOf: Map<string, number>;
  exists: boolean;
  /** The file could not be read (non-ENOENT I/O error, or a refused location) — not the same as absent. */
  unreadable: boolean;
  errors: GrovespecParseError[];
}

/** Frontmatter fields read from one node file (filename-derived id). */
export interface TaskFileData {
  id: string;
  filePath: string;
  name?: string;
  role?: GrovespecNodeRole;
  status?: string;
  origin?: 'mapped';
  blockedBy?: string[];
  tdd?: boolean;
  tddSkipReason?: string;
}

const isNodeRole = (v: unknown): v is GrovespecNodeRole =>
  typeof v === 'string' && (GROVESPEC_NODE_ROLES as readonly string[]).includes(v);

const isEnumStatus = (v: string): v is GrovespecNodeStatus =>
  (GROVESPEC_NODE_STATUSES as readonly string[]).includes(v);

const isMapping = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const errnoCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException)?.code;

export const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Why a run failed: the first line it printed (the runtime says why on stdout), else the spawn error. */
export const runFailure = (e: unknown): string => {
  const { stdout, stderr, killed } = e as { stdout?: string; stderr?: string; killed?: boolean };
  if (killed) return `no answer within ${STATUS_TIMEOUT_MS / 1000} s`;
  return `${stdout ?? ''}\n${stderr ?? ''}`.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? errMessage(e);
};

/** Join project-relative posix segments without doubling separators. */
export const posixJoin = (dir: string, name: string): string => `${dir.replace(/\/+$/, '')}/${name}`;

/**
 * Absolute path of a directory-shaped location for listing, trailing slash
 * dropped: on Windows `readdir('<file>/')` answers ENOENT where `readdir('<file>')`
 * answers ENOTDIR, so the slash would turn "a file stands where the directory
 * belongs" into "no directory yet".
 */
export const dirPath = (projectRoot: string, dir: string): string => path.join(projectRoot, dir.replace(/\/+$/, ''));

/**
 * Extract the leading `--- … ---` YAML frontmatter block, or undefined when the
 * file does not start with one. Local on purpose — the harness-domain
 * splitFrontmatter helpers stay inside their own module.
 */
function splitFrontmatter(content: string): string | undefined {
  const src = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const match = src.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  return match ? match[1] : undefined;
}

/**
 * Upstream core.mjs `fmValue`: the first frontmatter line spelling `key:`, its
 * same-line remainder with trailing blanks trimmed and ONE outer double-quote
 * pair stripped (single quotes stay). '' when the key is absent.
 */
function frontmatterValue(frontmatterRaw: string, key: string): string {
  for (const rawLine of frontmatterRaw.split(/\r?\n/)) {
    const match = rawLine.match(new RegExp(`^${key}[ \\t\\v\\f\\r]*:[ \\t\\v\\f\\r]*(.*)$`));
    if (!match) continue;
    return match[1].replace(/[ \t\v\f\r]+$/, '').replace(/^"/, '').replace(/"$/, '');
  }
  return '';
}

/**
 * blocked_by per the upstream read contract (core.mjs fmValue + blockedIds):
 * only the SAME-LINE value of the first `blocked_by:` frontmatter line counts
 * (a block-style list under the key reads as no dependencies), one outer
 * double-quote pair is stripped, and after removing `[`/`]`/spaces only
 * node-id comma tokens of the format's prefix are dependencies — "anything else
 * is simply not a dependency". Returns undefined when the key is absent; otherwise
 * the ids plus the other tokens the runtime drops and whether the inline value was
 * empty (the block-style tell), so the caller can surface honest parseErrors
 * without diverging from runtime behavior.
 */
function parseInlineBlockedBy(
  frontmatterRaw: string,
  prefix: GrovespecNodePrefix,
): { ids: string[]; droppedTokens: string[]; inlineValueEmpty: boolean } | undefined {
  const isId = nodeIdRe(prefix);
  for (const rawLine of frontmatterRaw.split(/\r?\n/)) {
    const match = rawLine.match(/^blocked_by[ \t\v\f\r]*:(.*)$/);
    if (!match) continue;
    let value = match[1].replace(/^[ \t\v\f\r]+/, '').replace(/[ \t\v\f\r]+$/, '');
    value = value.replace(/^"/, '').replace(/"$/, '');
    const tokens = value.replace(/[[\] ]/g, '').split(',');
    const ids = tokens.filter((t) => isId.test(t));
    const droppedTokens = tokens.filter((t) => t !== '' && !isId.test(t));
    return { ids, droppedTokens, inlineValueEmpty: value === '' };
  }
  return undefined;
}

/**
 * GroveSpec methodology status provider (Epic 42, Story 42.1).
 *
 * Second implementation of `MethodologyStatusProvider` (BMad is the reference):
 * reads the on-disk GroveSpec artifacts — `.grovespec/config.yaml` (locations),
 * `tree.md` (structure), `tasks/TASK-N.md` frontmatter (node state),
 * `paths.review/*.yaml` (cold-review cycles) — and serves the whole overview in
 * one `GrovespecStatusResponse` through the unified methodology-status endpoint.
 *
 * Parser contract: fixed to GroveSpec FORMATS.md / schema, format 1 — the
 * format-version gate (`gateFormatVersion`) runs before any content parsing,
 * so a foreign-format project answers "version mismatch" and never renders as
 * broken or empty format-1 data. Unlike BMad this
 * provider NEVER throws — detection already happened via `resolveMethodology`,
 * config.yaml only customizes locations (contract defaults always apply), and an
 * observability-only dashboard has no 4xx/5xx story. Every malformed input
 * degrades into `parseErrors` + fallbacks inside a complete 200 payload; the
 * artifacts themselves are strictly read-only here.
 */
class GrovespecStatusService implements MethodologyStatusProvider<GrovespecAnyStatusResponse> {
  /** First-class methodology this provider serves (Epic 43) — its registry key. */
  readonly methodology: Methodology = 'grovespec';

  async getStatus(projectRoot: string): Promise<GrovespecAnyStatusResponse> {
    const { config, raw, blocked, errors: configErrors } = await this.loadConfig(projectRoot);

    // The format-version gate runs first (FORMATS.md "The format version",
    // GroveSpec 0.26.0). Each format has its own reader — format 1 below,
    // format 2 (GroveSpec 1.0) in grovespecStatusV2.ts: a config declaring a
    // format neither reads — or declaring `version:` twice — gets ONE answer
    // (which boundary closed) and no content parsing, so a foreign-format project
    // never renders as a broken or empty project. Pre-versioning (no `version:`
    // line) reads as format 1 per contract — an advisory, not a gate.
    const formatVersion = this.gateFormatVersion(raw);
    if (formatVersion.state === 'mismatch' || formatVersion.state === 'ambiguous') {
      return this.skeleton(formatVersion, config, [
        ...configErrors,
        {
          source: 'config',
          file: CONFIG_FILE,
          message:
            formatVersion.state === 'ambiguous'
              ? "top-level 'version:' appears more than once — the format boundary is ambiguous; contents were not parsed (keep it once, then reload)"
              : `declares format version '${formatVersion.declared}' — this dashboard reads formats ${GROVESPEC_FORMAT_VERSIONS.join(' and ')}; contents were not parsed (a version mismatch, not broken data)`,
        },
      ]);
    }
    if (formatVersion.declared === '2') {
      // Read again with format 2's locations: its keys differ (issues · packages · specs).
      const v2 = await readGrovespecStatusV2(this, projectRoot, formatVersion, await this.loadConfig(projectRoot, DEFAULT_PATHS_V2));
      const upgrade = await grovespecUpgradeOffer(projectRoot);
      return upgrade ? { ...v2, upgrade } : v2;
    }

    const tree = await this.parseTree(projectRoot, blocked.has('tree') ? null : config.paths.tree);
    const {
      tasks,
      taskFileCount,
      errors: taskErrors,
    } = blocked.has('tasks')
      ? { tasks: new Map<string, TaskFileData>(), taskFileCount: 0, errors: [] }
      : await this.readTaskFiles(projectRoot, config.paths.tasks);
    const consistencyErrors = this.mergeTasksIntoTree(tree, tasks, config.paths.tasks);
    const { reviews, sealed, errors: reviewErrors } = blocked.has('review')
      ? { reviews: [], sealed: new Set<string>(), errors: [] }
      : await this.readReviews(projectRoot, config.paths.review);
    const { derived, errors: derivedErrors } = this.computeDerived(tree, reviews, sealed);
    const specDocs = await this.buildSpecDocs(projectRoot, config.paths, blocked, tree, taskFileCount);
    const allDone = derived.progress.total > 0 && derived.progress.done === derived.progress.total;
    // Drafts reopened to change what they do: whether grow has run since the
    // reopen is the runtime's git question (upstream needsGrow).
    const reopenedDrafts = reviews
      .filter((r) => r.kind === 'verify' && r.reopenedSpec === true && tree.byId.get(r.nodeId)?.status === 'draft')
      .map((r) => r.nodeId);
    const { recheck, milestone, hotfixes, packages, growNeededIds, stepUnknownIds, errors: runtimeErrors } = await this.readRuntimeState(
      projectRoot,
      blocked.has('review') ? null : config.paths.review,
      allDone,
      reopenedDrafts,
    );
    if (growNeededIds.length > 0) derived.growNeededIds = growNeededIds;
    if (stepUnknownIds.length > 0) derived.stepUnknownIds = stepUnknownIds;

    // Story BS-52: a newer bundled GroveSpec this project can move onto.
    const upgrade = await grovespecUpgradeOffer(projectRoot);

    const parseErrors = [
      ...configErrors,
      ...tree.errors,
      ...taskErrors,
      ...consistencyErrors,
      ...derivedErrors,
      ...reviewErrors,
      ...runtimeErrors,
    ];

    return {
      format: '1',
      formatVersion,
      config,
      tree: tree.roots,
      derived,
      reviews,
      specDocs,
      recheck,
      milestone,
      hotfixes,
      ...(packages !== undefined && { packages }),
      ...(parseErrors.length > 0 && { parseErrors }),
      ...(upgrade !== undefined && { upgrade }),
    };
  }

  /**
   * Story BS-55: a format-2 project's work packages for the board, each with its file — the
   * runtime's own reading, from the run the dashboard poll keeps. null when the project is not
   * on format 2 (no config, format 1, a closed format gate): nothing more is read or run then.
   * `filesReadable` is false when `paths.packages` resolves outside the project — the board then
   * stats none of its files. Throws when the runtime does not answer.
   */
  async readBoardPackages(projectRoot: string): Promise<{ packages: GrovespecPackageV2[]; filesReadable: boolean } | null> {
    let raw: string;
    try {
      raw = await fs.readFile(path.join(projectRoot, CONFIG_FILE), 'utf-8');
    } catch {
      return null; // No config: not a GroveSpec project (an unreadable one is the overview's to say).
    }
    const gate = this.gateFormatVersion(raw);
    if (gate.state !== 'supported' || gate.declared !== '2') return null;
    const { config, blocked } = await this.loadConfig(projectRoot, DEFAULT_PATHS_V2);
    return {
      packages: await readPackagesV2(projectRoot, config.paths.packages),
      filesReadable: !blocked.has('packages'),
    };
  }

  /** In-flight `status --json` runs, one per project: overlapping polls share it. */
  private readonly statusRuns = new Map<string, Promise<RuntimeStatus>>();

  private runtimeStatus(projectRoot: string): Promise<RuntimeStatus> {
    const cwd = path.resolve(projectRoot);
    const running = this.statusRuns.get(cwd);
    if (running) return running;
    const run = (async () => {
      const { stdout } = await execFileAsync(process.execPath, [await bundledCli('1'), 'status', '--json'], {
        cwd,
        // A poll must not take git's optional index lock: a commit in flight (the person's, or
        // the GroveSpec upgrade's) would fail on it — the server's own git calls already say so.
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
        timeout: STATUS_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      });
      const status = JSON.parse(stdout) as RuntimeStatus;
      if (status.protocol !== STATUS_PROTOCOL) {
        throw new Error(`answered protocol '${status.protocol}', expected ${STATUS_PROTOCOL}`);
      }
      return status;
    })().finally(() => this.statusRuns.delete(cwd));
    this.statusRuns.set(cwd, run);
    return run;
  }

  /**
   * Every node of the open work package that holds `nodeId`, itself included —
   * [] when the project keeps no package ledger or no open package holds it.
   * Read from `status --json`, so the runtime's own ledger rules decide; throws
   * when that run fails. On demand only (review evidence), never from the poll.
   */
  async openPackageNodes(projectRoot: string, nodeId: string): Promise<string[]> {
    try {
      await fs.stat(path.join(projectRoot, PACKAGES_FILE));
    } catch (e) {
      if (errnoCode(e) === 'ENOENT') return [];
      throw e;
    }
    const status = await this.runtimeStatus(projectRoot);
    return (status.packages?.list ?? []).find((p) => p.open && p.nodes.includes(nodeId))?.nodes ?? [];
  }

  /** Closed milestones: the paths.review/retro-N.md records, ascending N. */
  async readRetroRecords(projectRoot: string, reviewDir: string | null): Promise<GrovespecMilestoneState['records']> {
    const records: GrovespecMilestoneState['records'] = [];
    if (reviewDir === null) return records; // blocked location (loadConfig)
    try {
      const entries = await fs.readdir(path.join(projectRoot, reviewDir), { withFileTypes: true });
      for (const e of entries) {
        const m = e.isFile() ? e.name.match(RETRO_FILE_RE) : null;
        if (m) records.push({ n: Number(m[1]), path: posixJoin(reviewDir, e.name) });
      }
      records.sort((a, b) => a.n - b.n);
    } catch {
      // No review dir yet — no closed milestone.
    }
    return records;
  }

  /**
   * The verdicts that need the runtime's own semantics — the candidate ledger's
   * open entries and which are armed, the wait ledger's refusal, and whether a
   * retro is owed, and which reopened drafts still go to grow (upstream
   * needsGrow, a git question) — read from ONE run of the shipped runtime's
   * `status --json`. It runs only when one of them can be non-trivial: a
   * candidate or wait ledger exists, every node is done (the one state where
   * `next` asks retro, so owed/broken stay false/null elsewhere), or a draft
   * carries a reopen mark, a work-package ledger exists (GroveSpec 0.30.0), or
   * HEAD moved since the last hotfix verdict (GroveSpec 0.29.0 — owed hotfixes
   * are a question of history alone, so one `git rev-parse HEAD` per poll keeps
   * the verdict exact). A project mid-build with none of those spawns no runtime
   * on the 5 s dashboard poll. Ledger I/O failures are checked here
   * first, because the runtime reads an unreadable ledger as an absent one; an
   * unreadable Task the runtime refuses itself, as `next` does.
   */
  private async readRuntimeState(
    projectRoot: string,
    reviewDir: string | null,
    allDone: boolean,
    reopenedDrafts: string[],
  ): Promise<{
    recheck: GrovespecRecheckState;
    milestone: GrovespecMilestoneState;
    hotfixes: GrovespecHotfixState;
    packages?: GrovespecPackageState;
    growNeededIds: string[];
    stepUnknownIds: string[];
    errors: GrovespecParseError[];
  }> {
    const errors: GrovespecParseError[] = [];
    const steps = { growNeededIds: [] as string[], stepUnknownIds: [] as string[] };
    const recheck: GrovespecRecheckState = {
      state: 'absent', path: CANDIDATES_FILE, open: [], armed: [], waiting: [], broken: null, waitProblems: [],
    };
    const milestone: GrovespecMilestoneState = {
      records: await this.readRetroRecords(projectRoot, reviewDir), owed: false, broken: null,
    };
    const cwd = path.resolve(projectRoot);
    const head = await this.headOf(cwd);
    const cachedHotfixes = this.hotfixVerdicts.get(cwd);
    let hotfixes: GrovespecHotfixState =
      cachedHotfixes?.head === head ? cachedHotfixes.state : { owed: [], broken: null };
    const failHotfixes = (message: string) => {
      hotfixes = { owed: [], broken: message };
    };
    let packages: GrovespecPackageState | undefined;
    const failPackages = (message: string) => {
      packages ??= { path: PACKAGES_FILE, problems: [], list: [] };
      packages.problems.push(message);
      errors.push({ source: 'packages', file: PACKAGES_FILE, message });
    };
    // A broken hotfix verdict is said on every poll, the kept one included.
    const answer = () => ({
      recheck, milestone, hotfixes, ...(packages !== undefined && { packages }), ...steps,
      errors: hotfixes.broken === null
        ? errors
        : [...errors, { source: 'hotfixes' as const, file: '.git', message: hotfixes.broken }],
    });
    const read = async (file: string): Promise<{ raw: string | null; problem?: string }> => {
      try {
        return { raw: await fs.readFile(path.join(projectRoot, file), 'utf-8') };
      } catch (e) {
        return errnoCode(e) === 'ENOENT'
          ? { raw: null }
          : { raw: null, problem: `unreadable ${file} (${errMessage(e)})` };
      }
    };
    const [candidates, waits, packageLedger] = await Promise.all([
      read(CANDIDATES_FILE), read(WAITS_FILE), read(PACKAGES_FILE),
    ]);
    const failCandidates = (message: string) => {
      recheck.state = 'broken';
      recheck.broken = message;
      errors.push({ source: 'candidates', file: CANDIDATES_FILE, message });
    };
    const failWaits = (message: string) => {
      recheck.waitProblems!.push(message);
      errors.push({ source: 'waits', file: WAITS_FILE, message });
    };
    if (candidates.problem) failCandidates(candidates.problem);
    if (waits.problem) failWaits(waits.problem);
    if (packageLedger.problem) failPackages(packageLedger.problem);
    if (
      candidates.raw === null && waits.raw === null && packageLedger.raw === null &&
      !allDone && reopenedDrafts.length === 0 && cachedHotfixes?.head === head
    ) {
      return answer();
    }

    let status: RuntimeStatus;
    try {
      status = await this.runtimeStatus(projectRoot);
    } catch (e) {
      const why = `status --json failed (${runFailure(e)})`;
      if (candidates.raw !== null) failCandidates(`${why} — cannot determine recheck obligations`);
      if (waits.raw !== null) failWaits(`${why} — cannot read the wait ledger`);
      if (packageLedger.raw !== null) failPackages(`${why} — cannot read the work-package ledger`);
      // Not kept: the next poll asks again rather than carry a failed run's silence.
      if (cachedHotfixes?.head !== head) failHotfixes(`${why} — cannot determine whether a hotfix owes its alignment`);
      if (allDone) milestone.broken = `${why} — cannot determine whether a retro is owed`;
      if (reopenedDrafts.length > 0) {
        steps.stepUnknownIds = reopenedDrafts;
        errors.push({
          source: 'review',
          file: reviewDir ?? '',
          message: `${why} — cannot tell whether the reopened drafts ${reopenedDrafts.join(', ')} go to grow or verify`,
        });
      }
      return answer();
    }

    if (status.hotfixes === undefined) {
      failHotfixes('status --json carried no hotfixes field — cannot determine whether a hotfix owes its alignment');
    } else {
      this.hotfixVerdicts.set(cwd, { head, state: status.hotfixes });
      hotfixes = status.hotfixes;
    }
    if (packageLedger.raw !== null) {
      packages = {
        path: PACKAGES_FILE,
        problems: [],
        list: (status.packages?.list ?? []).map((p) => ({ id: p.id, model: p.model, nodes: p.nodes, open: p.open })),
      };
      if (status.packages === undefined) failPackages('status --json carried no packages field — cannot read the work-package ledger');
      else status.packages.problems.forEach(failPackages);
    }

    if (reopenedDrafts.length > 0) {
      const grow = new Set(
        (status.nodes ?? []).filter((n) => n.status === 'draft' && n.next?.startsWith('grow')).map((n) => n.id),
      );
      steps.growNeededIds = reopenedDrafts.filter((id) => grow.has(id));
    }
    if (waits.raw !== null) status.waits.problems.forEach(failWaits);
    if (allDone) {
      milestone.owed = status.retro.owed;
      milestone.broken = status.retro.broken;
    }
    if (candidates.raw === null) return answer();
    if (status.recheck.broken !== null) {
      failCandidates(status.recheck.broken);
      return answer();
    }

    const entry = (e: GrovespecRecheckCandidate): GrovespecRecheckCandidate => ({
      node: e.node, from: e.from, need: e.need, declared: e.declared, closed: e.closed, verdict: e.verdict,
    });
    recheck.open = status.recheck.open.map(entry);
    recheck.armed = status.recheck.open.filter((e) => e.armed).map(entry);
    recheck.waiting = status.recheck.open.filter((e) => !e.armed).map(entry);
    recheck.state = recheck.armed.length > 0 ? 'armed' : recheck.waiting.length > 0 ? 'waiting' : 'empty';
    return answer();
  }

  /**
   * The last hotfix verdict per project, keyed by the HEAD it was read at:
   * the runtime's hotfixState reads history only, so an unchanged HEAD keeps
   * it exact without another runtime run.
   */
  private readonly hotfixVerdicts = new Map<string, { head: string; state: GrovespecHotfixState }>();

  /**
   * HEAD's sha — or, when git does not answer (not a repository, an unborn
   * branch, no git), that answer itself. Either way it is the key the hotfix
   * verdict was read at; the runtime decides what the answer means.
   */
  private async headOf(cwd: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd, timeout: STATUS_TIMEOUT_MS, windowsHide: true,
      });
      return stdout.trim();
    } catch (e) {
      return `!${runFailure(e)}`;
    }
  }

  /**
   * FORMATS.md "The format version" — the reader gate, decided from the RAW
   * config text exactly as the runtime decides it (versionRefusal =
   * duplicateTopKeys + topValue, both line-based, never the YAML value — so the
   * verdict holds even when the YAML itself does not parse, and a quoted
   * `"1"` is a mismatch here precisely because it is one upstream).
   */
  private gateFormatVersion(raw: string | undefined): GrovespecFormatVersion {
    // Step 1 — no config.yaml: not an initialized project; nothing on disk
    // claims the formats, and the empty dashboard is the honest render.
    if (raw === undefined) return { state: 'supported', declared: null };

    const lines = (raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw)
      .split('\n')
      .map((l) => l.replace(/\r$/, ''));

    // Step 2 — top-level `version:` more than once: the format boundary is
    // ambiguous; refuse and never pick one (the runtime refuses every command).
    if (lines.filter((l) => /^version[ \t\v\f\r]*:/.test(l)).length > 1) {
      return { state: 'ambiguous', declared: null };
    }

    // topValue: the first `version:` line's same-line value, inline comment
    // stripped outside quotes, trailing whitespace trimmed.
    let declared: string | null = null;
    for (const line of lines) {
      const match = line.match(/^version[ \t\v\f\r]*:[ \t\v\f\r]*(.*)$/);
      if (match) {
        declared = this.stripInlineComment(match[1]);
        break;
      }
    }

    // Step 3 — no `version:` line (a bare `version:` reads the same): a
    // pre-versioning install, read as format 1 with an advisory — not a
    // migration case.
    if (declared === null || declared === '') return { state: 'pre-versioning', declared: null };

    // Steps 4/5 — raw-spelling compare against the formats a reader here reads.
    return (GROVESPEC_FORMAT_VERSIONS as readonly string[]).includes(declared)
      ? { state: 'supported', declared }
      : { state: 'mismatch', declared };
  }

  /**
   * Upstream stripComment verbatim: `#` starts a comment only at line start or
   * after whitespace, and only outside `"…"`/`'…'`; trailing whitespace is
   * trimmed from what remains.
   */
  stripInlineComment(s: string): string {
    let out = '';
    let quote = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (quote !== '') {
        out += c;
        if (c === quote && s[i - 1] !== '\\') quote = '';
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        out += c;
        continue;
      }
      if (c === '#' && (i === 0 || /[ \t\v\f\r]/.test(s[i - 1]))) break;
      out += c;
    }
    return out.replace(/[ \t\v\f\r]+$/, '');
  }

  /**
   * The response a closed gate gets: the verdict, the resolved config (the
   * negotiation file itself is the one artifact the gate reads), and empty
   * content — the version banner is the only honest thing to draw over bytes
   * this parser did not read.
   */
  private skeleton(
    formatVersion: GrovespecFormatVersion,
    config: GrovespecConfig,
    parseErrors: GrovespecParseError[],
  ): GrovespecStatusResponse {
    const statusCounts = Object.fromEntries(
      GROVESPEC_NODE_STATUSES.map((s) => [s, 0]),
    ) as Record<GrovespecNodeStatus, number>;
    return {
      formatVersion,
      config,
      tree: [],
      derived: {
        statusCounts,
        progress: { done: 0, total: 0 },
        nodeCount: 0,
        maxDepth: 0,
        actionableIds: [],
        confirmGateIds: [],
        fixNeededIds: [],
        escalated: [],
        pendingApprovals: [],
        machineApprovedCount: 0,
        followupsTotal: 0,
      },
      reviews: [],
      specDocs: {
        brief: { exists: false, path: config.paths.brief },
        conventions: { exists: false, path: config.paths.conventions },
        tree: { exists: false, path: config.paths.tree },
        ref: { exists: false, path: config.paths.ref, fileCount: 0 },
        findings: { exists: false, path: config.paths.findings, openItemCount: 0 },
        restructuring: { exists: false, path: config.paths.restructuring, openItemCount: 0 },
        taskFileCount: 0,
      },
      ...(parseErrors.length > 0 && { parseErrors }),
    };
  }

  /**
   * Read `.grovespec/config.yaml` → `language` + resolved `paths`.
   *
   * Absence is NOT an error (contract defaults apply silently — parseErrors are
   * for broken files); a present-but-unparseable file, a non-mapping document,
   * or a per-key value that escapes the project root each surface a
   * `source:'config'` parseError while the affected keys fall back to defaults.
   * The returned paths are project-relative resolved values — the dashboard
   * never reads outside the project root and the client never re-interprets.
   */
  async loadConfig<P extends Record<string, string> = GrovespecConfig['paths']>(
    projectRoot: string,
    // Each format names its own locations (format 2: issues · packages · specs, no findings).
    defaults: P = DEFAULT_PATHS as unknown as P,
  ): Promise<{
    config: { language?: string; paths: P };
    raw?: string;
    /** The parsed mapping (absent when the file is missing or not a mapping). */
    data?: Record<string, unknown>;
    /** Locations whose real path leaves the project — never read. */
    blocked: Set<keyof P>;
    errors: GrovespecParseError[];
  }> {
    const errors: GrovespecParseError[] = [];
    let raw: string | undefined;
    try {
      raw = await fs.readFile(path.join(projectRoot, CONFIG_FILE), 'utf-8');
    } catch (e) {
      if (errnoCode(e) !== 'ENOENT') {
        errors.push({
          source: 'config',
          file: CONFIG_FILE,
          message: `unreadable config.yaml (${errMessage(e)}) — contract default paths apply`,
        });
      }
    }

    let data: Record<string, unknown> | undefined;
    if (raw !== undefined) {
      try {
        const parsed = yaml.load(raw);
        if (isMapping(parsed)) {
          data = parsed;
        } else {
          errors.push({
            source: 'config',
            file: CONFIG_FILE,
            message: 'config.yaml is not a YAML mapping — contract default paths apply',
          });
        }
      } catch (e) {
        errors.push({
          source: 'config',
          file: CONFIG_FILE,
          message: `config.yaml YAML parse failed (${errMessage(e)}) — contract default paths apply`,
        });
      }
    }

    const rawPaths = isMapping(data?.paths) ? data.paths : {};
    const paths: P = { ...defaults };
    for (const key of Object.keys(defaults) as Array<keyof P & string>) {
      const value = rawPaths[key];
      if (typeof value !== 'string' || value.trim() === '') continue;
      const relative = this.relativizeInsideRoot(projectRoot, value);
      if (relative === undefined) {
        errors.push({
          source: 'config',
          file: CONFIG_FILE,
          message: `paths.${key} ('${value}') escapes the project root — contract default '${defaults[key]}' applies`,
        });
      } else {
        (paths as Record<string, string>)[key] = relative;
      }
    }

    // The text check above cannot see links: a location whose REAL path leaves
    // the project (a symbolic link or junction — git stores both) is not read at
    // all, or its text would ride the payload (tree.md lines are quoted into
    // parseErrors, review records into openIssues).
    const blocked = new Set<keyof P>();
    for (const key of Object.keys(paths) as Array<keyof P & string>) {
      if (await realPathEscapes(path.join(projectRoot, paths[key]), projectRoot)) {
        blocked.add(key);
        errors.push({
          source: 'config',
          file: CONFIG_FILE,
          message: `paths.${key} ('${paths[key]}') resolves outside the project (symbolic link) — not read`,
        });
      }
    }

    const language = typeof data?.language === 'string' ? data.language : undefined;
    return {
      config: { ...(language !== undefined && { language }), paths },
      ...(raw !== undefined && { raw }),
      ...(data !== undefined && { data }),
      blocked,
      errors,
    };
  }

  /**
   * Resolve a configured path against the project root and return it as a
   * project-relative posix path, or undefined when it escapes the root
   * (`../` traversal or an absolute path resolving elsewhere). A trailing
   * slash on the raw value is preserved (directory-shaped, matching the
   * contract defaults).
   */
  private relativizeInsideRoot(projectRoot: string, value: string): string | undefined {
    const resolved = path.resolve(projectRoot, value);
    const relative = path.relative(projectRoot, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
    const posix = relative.split(path.sep).join('/');
    return value.endsWith('/') && posix !== '' ? `${posix}/` : posix;
  }

  /**
   * Parse tree.md — 2-space indented `- <id>` items, parents before children.
   * HTML comments and blank lines are ignored. Malformed indentation (odd
   * spaces, multi-level jumps), duplicate ids, and multiple roots each surface
   * `source:'tree'` parseErrors while parsing continues best-effort (nearest
   * valid ancestor, first occurrence wins, forest kept).
   */
  async parseTree(projectRoot: string, treePath: string | null, prefix: GrovespecNodePrefix = 'TASK'): Promise<ParsedTree> {
    const parsed: ParsedTree = {
      roots: [],
      byId: new Map(),
      order: [],
      parentOf: new Map(),
      depthOf: new Map(),
      exists: false,
      unreadable: false,
      errors: [],
    };
    if (treePath === null) {
      parsed.unreadable = true; // blocked location (loadConfig) — its refusal is in the config errors
      return parsed;
    }

    let raw: string;
    try {
      raw = await fs.readFile(path.join(projectRoot, treePath), 'utf-8');
    } catch (e) {
      if (errnoCode(e) !== 'ENOENT') {
        parsed.unreadable = true;
        parsed.errors.push({
          source: 'tree',
          file: treePath,
          message: `unreadable tree file (${errMessage(e)})`,
        });
      }
      return parsed;
    }
    parsed.exists = true;

    const content = raw.replace(/<!--[\s\S]*?-->/g, '');
    const itemRe = new RegExp(`^([ \\t\\v\\f\\r]*)-[ \\t\\v\\f\\r]*(${prefix}-[0-9]+)[ \\t\\v\\f\\r]*$`);
    // Ancestor chain of already-placed items (id + effective depth).
    const stack: Array<{ id: string; depth: number }> = [];

    for (const line of content.split(/\r?\n/)) {
      if (line.trim() === '') continue;
      // Upstream treeRows grammar: `#`-lines are comments, an item is
      // `- TASK-N` (`- SPEC-N` in format 2) alone on its line with OPTIONAL
      // space after the dash (`-TASK-5` is valid), and any other id is simply
      // not an item. Lines outside all three shapes are what `grovespec validate` rejects
      // (badTreeLines) — surfaced here so a node-looking line never vanishes
      // without a word.
      if (/^[ \t\v\f\r]*#/.test(line) || /^<!--/.test(line)) continue;
      const item = line.match(itemRe);
      if (!item) {
        parsed.errors.push({
          source: 'tree',
          file: treePath,
          message: `line outside the \`- ${prefix}-N\` item grammar — ignored ('${line.trim().slice(0, 80)}')`,
        });
        continue;
      }
      const lead = item[1];
      const id = item[2];

      // Depth counts leading SPACES only (upstream: tabs contribute zero).
      let depth = Math.floor((line.match(/^ */) as RegExpMatchArray)[0].length / 2);
      if (/[^ ]/.test(lead) || lead.length % 2 !== 0) {
        parsed.errors.push({
          source: 'tree',
          file: treePath,
          message: `misaligned indent (${JSON.stringify(lead)}) for '${id}' — the contract is 2-space steps; placed best-effort`,
        });
      }
      const prevDepth = stack.length > 0 ? stack[stack.length - 1].depth : -1;
      if (depth > prevDepth + 1) {
        parsed.errors.push({
          source: 'tree',
          file: treePath,
          message: `indent for '${id}' jumps ${depth - prevDepth - 1} level(s) — attached to the nearest valid ancestor`,
        });
        depth = prevDepth + 1;
      }

      if (parsed.byId.has(id)) {
        parsed.errors.push({
          source: 'tree',
          file: treePath,
          message: `duplicate id '${id}' — first occurrence kept`,
        });
        continue;
      }

      const node: GrovespecTreeNode = { id, name: id, blockedBy: [], children: [] };
      while (stack.length > 0 && stack[stack.length - 1].depth >= depth) stack.pop();
      if (stack.length === 0) {
        parsed.roots.push(node);
        parsed.parentOf.set(id, undefined);
        parsed.depthOf.set(id, 1);
      } else {
        const parent = stack[stack.length - 1];
        parsed.byId.get(parent.id)!.children.push(node);
        parsed.parentOf.set(id, parent.id);
        parsed.depthOf.set(id, parsed.depthOf.get(parent.id)! + 1);
      }
      parsed.byId.set(id, node);
      parsed.order.push(id);
      stack.push({ id, depth });
    }

    // Several top-level nodes are a valid tree: GroveSpec's tree.md format sets no single root and
    // its validate accepts a forest, so it is kept whole and not reported as a read error.
    return parsed;
  }

  /**
   * Enumerate the node files (`TASK-*.md`; `SPEC-*.md` in format 2) under the
   * node directory and read each file's frontmatter.
   * A missing directory means zero tasks (absence is not breakage). Missing or
   * unparseable frontmatter keeps the file as an id-only entry (`name` falls
   * back to the id at merge time); type-mismatched fields are ignored — every
   * such degradation surfaces a `source:'task'` parseError. The filename is
   * authoritative for the id (a differing frontmatter id is reported).
   */
  async readTaskFiles(
    projectRoot: string,
    tasksDir: string,
    prefix: GrovespecNodePrefix = 'TASK',
  ): Promise<{ tasks: Map<string, TaskFileData>; taskFileCount: number; errors: GrovespecParseError[] }> {
    const errors: GrovespecParseError[] = [];
    const tasks = new Map<string, TaskFileData>();
    const noun = nodeNoun(prefix);

    let names: string[];
    try {
      const entries = await fs.readdir(dirPath(projectRoot, tasksDir), { withFileTypes: true });
      names = entries
        .filter((e) => e.isFile() && nodeFileRe(prefix).test(e.name))
        .map((e) => e.name)
        .sort();
    } catch (e) {
      // Absent = zero tasks. Anything else (EACCES, a file where the directory
      // belongs) leaves the node state unread, which must not look like none.
      if (errnoCode(e) !== 'ENOENT') {
        errors.push({
          source: 'task',
          file: tasksDir,
          message: `${noun}s directory could not be listed (${errMessage(e)}) — node state is unknown, not absent`,
        });
      }
      return { tasks, taskFileCount: 0, errors };
    }

    for (const name of names) {
      const filePath = posixJoin(tasksDir, name);
      const fileId = name.slice(0, -'.md'.length);
      const data: TaskFileData = { id: fileId, filePath };
      const fieldError = (message: string) => errors.push({ source: 'task', file: filePath, message });

      let content: string;
      try {
        content = await fs.readFile(path.join(projectRoot, tasksDir, name), 'utf-8');
      } catch (e) {
        fieldError(`unreadable ${noun} file (${errMessage(e)}) — kept with name = id`);
        tasks.set(fileId, data);
        continue;
      }

      const frontmatterRaw = splitFrontmatter(content);
      if (frontmatterRaw === undefined) {
        fieldError('missing YAML frontmatter block — kept with name = id');
        tasks.set(fileId, data);
        continue;
      }

      let fm: Record<string, unknown>;
      try {
        const loaded = yaml.load(frontmatterRaw);
        if (!isMapping(loaded)) throw new Error('frontmatter is not a YAML mapping');
        fm = loaded;
      } catch (e) {
        fieldError(`frontmatter YAML parse failed (${errMessage(e)}) — kept with name = id`);
        tasks.set(fileId, data);
        continue;
      }

      if (fm.id !== undefined) {
        if (typeof fm.id !== 'string') {
          fieldError('id must be a string — filename id adopted');
        } else if (fm.id !== fileId) {
          fieldError(`frontmatter id '${fm.id}' differs from the filename — filename id '${fileId}' adopted`);
        }
      }
      if (fm.name !== undefined) {
        if (typeof fm.name === 'string') data.name = fm.name;
        else fieldError('name must be a string — ignored');
      }
      // Additive tolerance (FORMATS.md "The format version"): within one format
      // a later release may add enum values, so an unknown enum STRING is an
      // opaque state — kept or dropped without a parseError — while a wrong
      // TYPE is still malformed data and stays reported.
      if (fm.role !== undefined) {
        if (isNodeRole(fm.role)) data.role = fm.role;
        else if (typeof fm.role !== 'string') fieldError('role must be a string — ignored');
      }
      // status is routing state, so it is read the way the runtime reads it
      // (core.mjs fmValue: the same-line text, one outer double-quote pair
      // stripped) — not the YAML value, which also unwraps `'done'` that the
      // runtime keeps as an unknown state, making the two disagree about done.
      if (fm.status !== undefined) {
        if (typeof fm.status === 'string') {
          data.status = frontmatterValue(frontmatterRaw, 'status');
        } else {
          fieldError('status must be a string — ignored');
        }
      }
      if (fm.origin !== undefined) {
        if (fm.origin === 'mapped') data.origin = 'mapped';
        else if (typeof fm.origin !== 'string') fieldError('origin must be a string — ignored');
      }
      // blocked_by follows the RAW-line contract, not the YAML value: upstream
      // reads only the same-line remainder, so a block-style list or a quoted
      // token silently means "no dependency" there — mirroring that here keeps
      // the dashboard's blocked judgment identical to `grovespec next`'s, and
      // the parseErrors say out loud what the runtime drops without a word.
      const blockedRaw = parseInlineBlockedBy(frontmatterRaw, prefix);
      if (blockedRaw !== undefined) {
        data.blockedBy = blockedRaw.ids;
        if (
          blockedRaw.inlineValueEmpty &&
          Array.isArray(fm.blocked_by) &&
          fm.blocked_by.length > 0
        ) {
          fieldError(
            `blocked_by is written block-style — the runtime reads only the inline \`[${prefix}-2, …]\` form, so this counts as no dependencies`,
          );
        }
        for (const token of blockedRaw.droppedTokens) {
          fieldError(`blocked_by token '${token}' is not a ${prefix}-N id — not a dependency (the runtime ignores it)`);
        }
      }
      if (fm.tdd !== undefined) {
        if (typeof fm.tdd === 'boolean') data.tdd = fm.tdd;
        else fieldError('tdd must be a boolean — ignored');
      }
      if (fm.tdd_skip_reason !== undefined) {
        if (typeof fm.tdd_skip_reason === 'string') data.tddSkipReason = fm.tdd_skip_reason;
        else fieldError('tdd_skip_reason must be a string — ignored');
      }
      tasks.set(fileId, data);
    }

    return { tasks, taskFileCount: names.length, errors };
  }

  /**
   * Merge task-file frontmatter into the tree nodes and run the id ↔ tree
   * consistency check both ways: a tree-only id stays in the tree with
   * `name = id` (no filePath), a task-only file is NOT attached — each side
   * surfaces a `source:'consistency'` parseError (FORMATS.md: every tree id
   * must have a task file and vice-versa).
   */
  mergeTasksIntoTree(
    parsed: ParsedTree,
    tasks: Map<string, TaskFileData>,
    tasksDir: string,
    prefix: GrovespecNodePrefix = 'TASK',
  ): GrovespecParseError[] {
    const errors: GrovespecParseError[] = [];
    const noun = nodeNoun(prefix);

    for (const id of parsed.order) {
      const node = parsed.byId.get(id)!;
      const task = tasks.get(id);
      if (!task) {
        errors.push({
          source: 'consistency',
          file: posixJoin(tasksDir, `${id}.md`),
          message: `'${id}' is listed in tree.md but has no ${noun} file — kept with name = id`,
        });
        continue;
      }
      if (task.name !== undefined) node.name = task.name;
      if (task.role !== undefined) node.role = task.role;
      if (task.status !== undefined) node.status = task.status;
      if (task.origin !== undefined) node.origin = task.origin;
      if (task.blockedBy !== undefined) node.blockedBy = task.blockedBy;
      if (task.tdd !== undefined) node.tdd = task.tdd;
      if (task.tddSkipReason !== undefined) node.tddSkipReason = task.tddSkipReason;
      node.filePath = task.filePath;
    }

    for (const [id, task] of tasks) {
      if (!parsed.byId.has(id)) {
        errors.push({
          source: 'consistency',
          file: task.filePath,
          message: `${noun} file '${id}' is not listed in tree.md — not attached to the tree`,
        });
      }
    }
    return errors;
  }

  /**
   * Derived rollups (AC3): status distribution over the fixed 7-state enum,
   * progress, node count, max depth (root = 1), actionable nodes, the human
   * confirm gate (`reviewed`), and escalated review cycles. Out-of-enum
   * statuses are conservatively neither done nor actionable. Dangling
   * blocked_by references count as unresolved (never actionable) and circular
   * blocked_by chains are surfaced — both as `source:'consistency'` errors.
   */
  private computeDerived(
    parsed: ParsedTree,
    reviews: GrovespecReviewCycle[],
    sealed: ReadonlySet<string>,
  ): { derived: GrovespecDerived; errors: GrovespecParseError[] } {
    // upstream humanWaits / treeAwaitingHuman: passed + pending AND sealed.
    const awaitingApproval = (r: GrovespecReviewCycle): boolean =>
      r.status === 'passed' && r.approvedBy === 'pending' && r.recordPath !== undefined && sealed.has(r.recordPath);
    const errors: GrovespecParseError[] = [];
    const statusCounts = Object.fromEntries(
      GROVESPEC_NODE_STATUSES.map((s) => [s, 0]),
    ) as Record<GrovespecNodeStatus, number>;

    let maxDepth = 0;
    for (const id of parsed.order) {
      const status = parsed.byId.get(id)!.status;
      if (status !== undefined && isEnumStatus(status)) statusCounts[status]++;
      maxDepth = Math.max(maxDepth, parsed.depthOf.get(id)!);
    }

    const isDone = (id: string): boolean => parsed.byId.get(id)?.status === 'done';

    const actionableIds: string[] = [];
    for (const id of parsed.order) {
      const node = parsed.byId.get(id)!;
      const parentId = parsed.parentOf.get(id);
      const parentOk = parentId === undefined || isDone(parentId);
      let blockedOk = true;
      for (const ref of node.blockedBy) {
        if (!parsed.byId.has(ref)) {
          blockedOk = false;
          errors.push({
            source: 'consistency',
            file: node.filePath ?? id,
            message: `'${id}' blocked_by references unknown id '${ref}' — treated as unresolved`,
          });
        } else if (!isDone(ref)) {
          blockedOk = false;
        }
      }
      const selfOk =
        node.status !== undefined && isEnumStatus(node.status) && node.status !== 'done';
      if (parentOk && blockedOk && selfOk) actionableIds.push(id);
    }

    // Circular blocked_by detection — a separate diagnostic pass (the per-node
    // actionable evaluation above never loops): mutually-blocked nodes can
    // never become actionable, which is worth naming explicitly.
    const color = new Map<string, 1 | 2>(); // 1 = in progress, 2 = finished
    const chain: string[] = [];
    const reportedCycles = new Set<string>();
    const visit = (id: string): void => {
      color.set(id, 1);
      chain.push(id);
      for (const ref of parsed.byId.get(id)!.blockedBy) {
        if (!parsed.byId.has(ref)) continue;
        const state = color.get(ref);
        if (state === undefined) {
          visit(ref);
        } else if (state === 1) {
          const cycle = [...chain.slice(chain.indexOf(ref)), ref];
          const key = cycle
            .slice(0, -1)
            .sort()
            .join('|');
          if (!reportedCycles.has(key)) {
            reportedCycles.add(key);
            errors.push({
              source: 'consistency',
              file: parsed.byId.get(ref)!.filePath ?? ref,
              message: `circular blocked_by: ${cycle.join(' → ')} — these nodes can never become actionable`,
            });
          }
        }
      }
      chain.pop();
      color.set(id, 2);
    };
    for (const id of parsed.order) {
      if (!color.has(id)) visit(id);
    }

    // A `reviewed` node routes by upstream's humanWaits + stepFor pair: the
    // seal (confirmGateIds) exists ONLY while the review record is sealed
    // `status: passed` + `approved_by: pending` AND carries the seal evidence
    // (spec_digest · reviewed_commit · task_evidence_digest — resultSealReady;
    // without it `approve` refuses and asks for another review) — whether a seal is the
    // driver's approve step or a human wait (0.18: clean vs. open issues) is
    // the client's getGrovespecSealedGate. Otherwise open issues mean
    // `grovespec-fix`; a clean/missing/in-progress/legacy record means another
    // review round — machine work, so the node lands in NEITHER bucket and
    // stays in actionableIds (the recommendations layer maps reviewed →
    // review). Anything looser here shows "your turn" over states the runtime
    // would keep driving itself.
    const confirmGateIds: string[] = [];
    const fixNeededIds: string[] = [];
    for (const id of parsed.order) {
      if (parsed.byId.get(id)!.status !== 'reviewed') continue;
      // Same predicate as the `escalated` bucket below (kind-agnostic): a node
      // owning ANY escalated cycle belongs to that bucket exclusively, so skip
      // it before the confirm/fix split — the buckets never overlap.
      if (reviews.some((r) => r.nodeId === id && r.status === 'escalated')) continue;
      // Only the `review` kind matters: `reviewed` is the outcome of the code
      // review, while `verify` cycles gate the spec (draft → approved).
      const cycle = reviews.find((r) => r.nodeId === id && r.kind === 'review');
      if (cycle !== undefined && awaitingApproval(cycle)) {
        confirmGateIds.push(id);
      } else if (cycle && cycle.openIssues.length > 0) {
        fixNeededIds.push(id);
      }
    }
    const escalated = reviews
      .filter((r) => r.status === 'escalated')
      .map((r) => ({ nodeId: r.nodeId, kind: r.kind }));

    // Gate-binding rollups: a passed cycle sealed `approved_by: pending` has
    // not been taken yet (the tree gate by a human; a clean node gate by the
    // driver in either mode, 0.18); `machine` means the driver took the gate
    // and `grovespec ratify` is still owed. Absent approved_by
    // is a legacy record — already decided per upstream, so neither bucket.
    const pendingApprovals = reviews
      .filter(awaitingApproval)
      .map((r) => ({ nodeId: r.nodeId, kind: r.kind }));
    const machineApprovedCount = reviews.filter((r) => r.approvedBy === 'machine').length;
    const followupsTotal = reviews.reduce((sum, r) => sum + (r.followupsCount ?? 0), 0);

    return {
      derived: {
        statusCounts,
        progress: { done: statusCounts.done, total: parsed.order.length },
        nodeCount: parsed.order.length,
        maxDepth,
        actionableIds,
        confirmGateIds,
        fixNeededIds,
        escalated,
        pendingApprovals,
        machineApprovedCount,
        followupsTotal,
      },
      errors,
    };
  }

  /**
   * Read the review-cycle state files under paths.review. Filenames map per the
   * contract (tree.verify.yaml → tree-verify, <id>.verify.yaml → verify,
   * <id>.review.yaml → review); anything else — e.g. a legacy `TASK-6.yaml` —
   * and unparseable YAML surface `source:'review'` parseErrors and are skipped.
   * The per-round `rounds[]` history is deliberately not carried (no display
   * plan; adding a field later is backward-compatible).
   */
  private async readReviews(
    projectRoot: string,
    reviewDir: string,
  ): Promise<{
    reviews: GrovespecReviewCycle[];
    /** recordPaths of records carrying the seal fields their gate requires (sealReady). */
    sealed: Set<string>;
    errors: GrovespecParseError[];
  }> {
    const reviews: GrovespecReviewCycle[] = [];
    const sealed = new Set<string>();
    const errors: GrovespecParseError[] = [];

    let files: string[];
    try {
      const entries = await fs.readdir(dirPath(projectRoot, reviewDir), { withFileTypes: true });
      files = entries.filter((e) => e.isFile()).map((e) => e.name);
    } catch (e) {
      // Absent = no review yet. Anything else (EACCES, a file where the
      // directory belongs) hides approvals and escalations — "evidence not read"
      // must not look like "no evidence".
      if (errnoCode(e) !== 'ENOENT') {
        errors.push({
          source: 'review',
          file: reviewDir,
          message: `review directory could not be listed (${errMessage(e)}) — review records are unknown, not absent`,
        });
      }
      return { reviews, sealed, errors };
    }
    // Test logs are found in the SAME listing (no extra I/O on the poll path).
    const fileSet = new Set(files);
    const names = files.filter((name) => /\.ya?ml$/i.test(name)).sort();

    for (const name of names) {
      const filePath = posixJoin(reviewDir, name);
      const match = name.match(REVIEW_FILE_RE);
      if (!match) {
        errors.push({
          source: 'review',
          file: filePath,
          message:
            'filename outside the review-state contract (tree.verify.yaml | <id>.verify.yaml | <id>.review.yaml) — skipped',
        });
        continue;
      }
      const nodeId = match[1];
      const kind: GrovespecReviewCycle['kind'] =
        nodeId === 'tree' && match[2] === 'verify' ? 'tree-verify' : (match[2] as 'verify' | 'review');

      const rawReview = await fs.readFile(path.join(projectRoot, reviewDir, name), 'utf-8').catch(() => undefined);
      if (rawReview === undefined) {
        errors.push({
          source: 'review',
          file: filePath,
          message: 'unreadable review-state file — skipped',
        });
        continue;
      }
      const logName = `${nodeId}.test.log`;
      const cycle = this.parseReviewCycle(rawReview, {
        nodeId,
        kind,
        filePath,
        testLogPath: fileSet.has(logName) ? posixJoin(reviewDir, logName) : undefined,
        errors,
      });
      if (cycle) {
        reviews.push(cycle);
        if (this.sealReady(rawReview, kind)) sealed.add(filePath);
      }
    }

    return { reviews, sealed, errors };
  }

  /**
   * Upstream project.mjs tree/spec/resultSealReady: a passed + pending record is
   * a gate only once the evidence binding it is on the record. A record from
   * before those fields existed is refused by `approve`, which asks for another
   * review instead — so it must not read as "your turn to approve" here.
   */
  private sealReady(rawReview: string, kind: GrovespecReviewCycle['kind']): boolean {
    const required =
      kind === 'tree-verify'
        ? ['tree_digest', 'source_scope_digest', 'tree_evidence_mode', 'tree_evidence_digest']
        : kind === 'verify'
          ? ['spec_digest', 'task_evidence_digest']
          : ['spec_digest', 'reviewed_commit', 'task_evidence_digest'];
    return required.every((key) => this.topValue(rawReview, key) !== '');
  }

  /**
   * Upstream core.mjs `topValue`: the first column-0 `key:` line's same-line
   * value, inline comment stripped, quotes KEPT. '' when absent.
   */
  private topValue(rawReview: string, key: string): string {
    const match = rawReview
      .replace(/^\uFEFF/, '')
      .match(new RegExp(`^${key}[ \\t\\v\\f\\r]*:[ \\t\\v\\f\\r]*(.*)$`, 'm'));
    return match ? this.stripInlineComment(match[1].replace(/\r$/, '')) : '';
  }

  /**
   * Re-read ONE node's code-review record for the on-demand evidence query
   * (Story BS-43) with the same parser the status response uses — the evidence
   * route never trusts a sha the client sends. `cycle` is null when there is no
   * readable record; `gated` is true when the format gate closed (contents are
   * not read, exactly as getStatus).
   */
  async readCodeReviewRecord(
    projectRoot: string,
    nodeId: string,
  ): Promise<{
    gated: boolean;
    /** The project's format — which target ids it reviews (TASK-N · WP-N). */
    format: '1' | '2';
    reviewDir: string;
    /** Where the node files are: paths.tasks (format 1) · paths.specs (format 2). */
    nodeDir: string;
    /** Format 2: paths.packages · paths.issues, and the package's members (its file's `nodes:`). */
    packagesDir?: string;
    issuesDir?: string;
    members?: string[];
    cycle: GrovespecReviewCycle | null;
  }> {
    const first = await this.loadConfig(projectRoot);
    const gate = this.gateFormatVersion(first.raw);
    if (gate.state === 'mismatch' || gate.state === 'ambiguous') {
      return { gated: true, format: '1', reviewDir: first.config.paths.review, nodeDir: first.config.paths.tasks, cycle: null };
    }
    const format = gate.declared === '2' ? '2' : '1';
    const v2Config = format === '2' ? await this.loadConfig(projectRoot, DEFAULT_PATHS_V2) : null;
    const reviewDir = (v2Config ?? first).config.paths.review;
    const nodeDir = v2Config === null ? first.config.paths.tasks : v2Config.config.paths.specs;
    const blocked = (v2Config ?? first).blocked as Set<string>;
    let v2: { packagesDir: string; issuesDir: string; members: string[] } | undefined;
    if (v2Config !== null) {
      const { paths } = v2Config.config;
      v2 = {
        packagesDir: paths.packages,
        issuesDir: paths.issues,
        members: blocked.has('packages') ? [] : await this.packageMembers(projectRoot, paths.packages, nodeId),
      };
    }
    const answer = { gated: false, format, reviewDir, nodeDir, ...v2 } as const;
    if (blocked.has('review')) return { ...answer, cycle: null };

    const filePath = posixJoin(reviewDir, `${nodeId}.review.yaml`);
    let rawReview: string;
    try {
      rawReview = await fs.readFile(path.join(projectRoot, filePath), 'utf-8');
    } catch {
      return { ...answer, cycle: null };
    }
    const logPath = posixJoin(reviewDir, `${nodeId}.test.log`);
    const logExists = await fs
      .stat(path.join(projectRoot, logPath))
      .then((s) => s.isFile())
      .catch(() => false);
    const cycle = this.parseReviewCycle(rawReview, {
      nodeId,
      kind: 'review',
      filePath,
      testLogPath: logExists ? logPath : undefined,
      errors: [],
    });
    return { ...answer, cycle: cycle ?? null };
  }

  /**
   * A package's members — its file's `nodes:` frontmatter line, the inline flow
   * list the runtime writes (`nodes: [SPEC-5, SPEC-6]`), `SPEC-N` tokens only.
   * [] when the file or the line is not there.
   */
  private async packageMembers(projectRoot: string, packagesDir: string, packageId: string): Promise<string[]> {
    let text: string;
    try {
      text = await fs.readFile(path.join(projectRoot, posixJoin(packagesDir, `${packageId}.md`)), 'utf-8');
    } catch {
      return [];
    }
    const fm = splitFrontmatter(text);
    if (fm === undefined) return [];
    return this.stripInlineComment(frontmatterValue(fm, 'nodes'))
      .replace(/[[\] ]/g, '')
      .split(',')
      .filter((t) => nodeIdRe('SPEC').test(t));
  }

  /**
   * Parse one review-state file into a cycle, or undefined (with a parseError)
   * when nothing usable is in it.
   */
  parseReviewCycle(
    rawReview: string,
    ctx: {
      nodeId: string;
      kind: GrovespecReviewCycle['kind'];
      filePath: string;
      testLogPath: string | undefined;
      errors: GrovespecParseError[];
    },
  ): GrovespecReviewCycle | undefined {
    const { nodeId, kind, filePath, errors } = ctx;
    let doc: unknown;
    try {
      doc = yaml.load(rawReview);
    } catch (e) {
      // Wild review files carry free-prose sections (`rounds`, `do_not_raise`)
      // whose markdown breaks strict YAML — `- **bold` is an alias error. The
      // cycle's contract fields live in their own clean top-level blocks, so
      // salvage those per-block instead of dropping the whole cycle (which
      // would hide a sealed approval gate behind one stray narrative line).
      const salvaged = this.salvageReviewContractBlocks(rawReview);
      if (salvaged === undefined) {
        errors.push({
          source: 'review',
          file: filePath,
          message: `review-state YAML parse failed (${errMessage(e)}) — skipped`,
        });
        return undefined;
      }
      if (salvaged.droppedKeys.length > 0) {
        errors.push({
          source: 'review',
          file: filePath,
          message: `review-state YAML sections did not parse — kept ${Object.keys(salvaged.doc).join(', ')}; dropped ${salvaged.droppedKeys.join(', ')}`,
        });
      }
      doc = salvaged.doc;
    }
    if (!isMapping(doc)) {
      errors.push({
        source: 'review',
        file: filePath,
        message: 'review-state file is not a YAML mapping — skipped',
      });
      return undefined;
    }

    // Project.treeGateKind reads the raw topValue, not YAML-decoded text:
    // an explicit reopened-tree question survives even when all nodes are done.
    const rawText = rawReview.replace(/^\uFEFF/, '');
    const modeMatch = rawText.match(/^tree_evidence_mode[ \t\v\f\r]*:[ \t\v\f\r]*(.*)$/m);
    const treeEvidenceMode = modeMatch ? this.stripInlineComment(modeMatch[1]) : undefined;
    // reviewed_commit the way cmd-diff reads it (topValue on the raw line) —
    // YAML would turn a digit-only sha into a number.
    const rcMatch = kind === 'review' ? rawText.match(/^reviewed_commit[ \t\v\f\r]*:[ \t\v\f\r]*(.*)$/m) : null;
    const reviewedCommit = rcMatch ? this.stripInlineComment(rcMatch[1]) : '';
    const lastTest = kind === 'review' ? this.pickLastTest(doc.last_test, filePath, errors) : undefined;
    // The verdict and the gate binding are read as the runtime reads them
    // (reviewStatus / approvedBy = topValue on the raw line): YAML would unwrap
    // `status: "passed"` / `approved_by: "pending"`, which the runtime keeps
    // quoted and therefore never treats as a gate.
    const recordStatus = this.topValue(rawText, 'status');
    const recordApprovedBy = this.topValue(rawText, 'approved_by');
    // A draft reopen's mark (runtime topValue spelling): until grow has run
    // since, `next` routes the draft to grow — readRuntimeState asks which.
    const reopenedSpec = kind === 'verify' && this.topValue(rawText, 'reopened_spec_digest') !== '';
    return {
      nodeId,
      kind,
      ...(typeof doc.round === 'number' && { round: doc.round }),
      ...(typeof doc.max_rounds === 'number' && { maxRounds: doc.max_rounds }),
      ...(typeof doc.consecutive_passes === 'number' && {
        consecutivePasses: doc.consecutive_passes,
      }),
      ...(typeof doc.status === 'string' && recordStatus !== '' && { status: recordStatus }),
      ...(typeof doc.approved_by === 'string' && recordApprovedBy !== '' && { approvedBy: recordApprovedBy }),
      ...(kind === 'tree-verify' && (treeEvidenceMode === 'fidelity' || treeEvidenceMode === 'decomposition') && { treeEvidenceMode }),
      // open_issues carries a visible blank row and drives the fix split, so
      // an undestructurable item is reported; adjudications are neither shown
      // (SM Decision 6) nor a signal, so they only need the count preserved.
      // `category` is the 0.13+ classification field; `severity` is its
      // pre-0.13 spelling, still read so decided legacy records render.
      openIssues: this.pickEntries(doc.open_issues, ['category', 'severity', 'where', 'what'], 'what', (i) =>
        errors.push({
          source: 'review',
          file: filePath,
          message: `open_issues[${i}] is neither a mapping nor a string — counted as unresolved but rendered blank`,
        }),
      ),
      adjudications: this.pickEntries(doc.adjudications, ['issue', 'verdict', 'reason'], 'issue'),
      // followups: only the COUNT matters (plan #N is due when finished trees
      // still carry parked work), so the items are never destructured — a
      // non-list value is treated like an absent key (openIssues idiom).
      ...(Array.isArray(doc.followups) && { followupsCount: doc.followups.length }),
      ...(reviewedCommit !== '' && { reviewedCommit }),
      ...(lastTest !== undefined && { lastTest }),
      ...(reopenedSpec && { reopenedSpec: true as const }),
      recordPath: filePath,
      ...(kind === 'review' && ctx.testLogPath !== undefined && { testLogPath: ctx.testLogPath }),
    };
  }

  /**
   * The `last_test` block (FORMATS.md, written by `grovespec test`): each field
   * kept only when it has the recorded type; a wrong one is dropped alone and
   * reported. `when` is a quoted ISO string upstream — an unquoted one YAML
   * read as a timestamp is turned back into ISO text.
   */
  private pickLastTest(
    value: unknown,
    filePath: string,
    errors: GrovespecParseError[],
  ): GrovespecReviewCycle['lastTest'] {
    if (value === undefined || value === null) return undefined;
    const report = (what: string) =>
      errors.push({ source: 'review', file: filePath, message: `last_test${what} — ignored` });
    if (!isMapping(value)) {
      report(' is not a mapping');
      return undefined;
    }
    const picked: NonNullable<GrovespecReviewCycle['lastTest']> = {};
    if (value.command !== undefined) {
      if (typeof value.command === 'string') picked.command = value.command;
      else report('.command is not a string');
    }
    if (value.exit !== undefined) {
      if (typeof value.exit === 'number' && Number.isInteger(value.exit)) picked.exit = value.exit;
      else report('.exit is not an integer exit code');
    }
    if (value.when !== undefined) {
      if (typeof value.when === 'string') picked.when = value.when;
      else if (value.when instanceof Date && !Number.isNaN(value.when.getTime())) picked.when = value.when.toISOString();
      else report('.when is not a timestamp');
    }
    if (value.commit !== undefined) {
      if (typeof value.commit === 'string') picked.commit = value.commit;
      else report('.commit is not a commit id string');
    }
    return picked;
  }

  /**
   * Per-block salvage for a review file strict YAML rejects as a whole.
   *
   * Split the raw text into top-level blocks (a column-0 `key:` line starts
   * one) and parse ONLY the blocks whose key the reader consumes, each
   * independently — one rotten narrative section then costs nothing, and a
   * rotten contract section costs exactly itself. The whitelist is the read
   * contract, not a list of known-bad sections: whatever prose section
   * grovespec adds next is dropped unread instead of breaking the cycle.
   * Returns undefined when nothing consumable was recovered (caller skips and
   * reports as before); `droppedKeys` names contract blocks that were present
   * but did not parse, so the caller can say what the response is missing.
   */
  private salvageReviewContractBlocks(
    raw: string,
  ): { doc: Record<string, unknown>; droppedKeys: string[] } | undefined {
    const CONTRACT_KEYS = new Set([
      'round',
      'max_rounds',
      'consecutive_passes',
      'status',
      'approved_by',
      'tree_evidence_mode',
      'open_issues',
      'adjudications',
      'followups',
      'reviewed_commit',
      'last_test',
    ]);
    const blocks = new Map<string, string[]>();
    let current: string[] | undefined;
    for (const line of raw.split(/\r?\n/)) {
      const key = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):/);
      if (key) {
        current = CONTRACT_KEYS.has(key[1]) ? [] : undefined;
        if (current) blocks.set(key[1], current);
      }
      current?.push(line);
    }

    const doc: Record<string, unknown> = {};
    const droppedKeys: string[] = [];
    for (const [key, lines] of blocks) {
      try {
        const parsed = yaml.load(lines.join('\n'));
        if (isMapping(parsed) && key in parsed) {
          doc[key] = parsed[key];
          continue;
        }
      } catch {
        // fall through to dropped
      }
      droppedKeys.push(key);
    }
    return Object.keys(doc).length > 0 ? { doc, droppedKeys } : undefined;
  }

  /**
   * Coerce a YAML list into entries holding the given string fields.
   *
   * Every list item yields exactly one entry, so the returned length always
   * equals the authored list length. That length is a signal in its own right —
   * the open-issue COUNT decides confirm gate vs `grovespec-fix` (Story BS-15) —
   * so an item whose shape we cannot destructure must still be counted instead
   * of silently vanishing, which would resurrect the very misclassification
   * BS-15 removed (QA-BS15-2). Mappings contribute their known string fields; a
   * bare string is read as `freeTextField` (`- token not refreshed` means the
   * text IS the issue); anything else yields an empty entry and is reported via
   * `onUnusable` so a blank row on screen has a stated reason.
   */
  private pickEntries<K extends string>(
    value: unknown,
    fields: K[],
    freeTextField: K,
    onUnusable?: (index: number) => void,
  ): Array<Partial<Record<K, string>>> {
    if (!Array.isArray(value)) return [];
    return value.map((entry, i) => {
      const picked: Partial<Record<K, string>> = {};
      if (isMapping(entry)) {
        for (const field of fields) {
          if (typeof entry[field] === 'string') picked[field] = entry[field] as string;
        }
      } else if (typeof entry === 'string') {
        picked[freeTextField] = entry;
      } else {
        onUnusable?.(i);
      }
      return picked;
    });
  }

  /**
   * Existence index for the spec / backlog documents (AC5). Absence is a normal
   * state (`exists: false`) — findings/restructuring are brownfield-optional by
   * contract ("created only when non-empty"). `ref.fileCount` counts files
   * recursively; frozen-label presentation is the 42.4 UI's concern.
   */
  private async buildSpecDocs(
    projectRoot: string,
    paths: GrovespecConfig['paths'],
    blocked: ReadonlySet<keyof GrovespecConfig['paths']>,
    tree: { exists: boolean; unreadable: boolean },
    taskFileCount: number,
  ): Promise<GrovespecSpecDocs> {
    const fileExists = async (rel: string): Promise<boolean> => {
      try {
        return (await fs.stat(path.join(projectRoot, rel))).isFile();
      } catch {
        return false;
      }
    };

    // Backlog documents carry their OPEN item count (upstream backlogItemCount:
    // unchecked `- [ ]` rows) — existence alone is not parked work, a fully
    // checked-off file is a finished backlog.
    const backlogDoc = async (
      rel: string,
    ): Promise<{ exists: boolean; path: string; openItemCount: number }> => {
      try {
        const text = await fs.readFile(path.join(projectRoot, rel), 'utf-8');
        const openItemCount = text
          .split(/\r?\n/)
          .filter((l) => /^[ \t]*- \[ \]/.test(l)).length;
        return { exists: true, path: rel, openItemCount };
      } catch {
        return { exists: false, path: rel, openItemCount: 0 };
      }
    };

    let refExists = false;
    let refFileCount = 0;
    if (!blocked.has('ref')) try {
      refExists = (await fs.stat(path.join(projectRoot, paths.ref))).isDirectory();
      if (refExists) refFileCount = await this.countFiles(path.join(projectRoot, paths.ref));
    } catch {
      refExists = false;
    }

    // A blocked location (loadConfig) reads as absent; its refusal is in parseErrors.
    const absent = { exists: false, openItemCount: 0 };
    return {
      brief: { exists: !blocked.has('brief') && (await fileExists(paths.brief)), path: paths.brief },
      conventions: {
        exists: !blocked.has('conventions') && (await fileExists(paths.conventions)),
        path: paths.conventions,
      },
      tree: { exists: tree.exists, path: paths.tree, ...(tree.unreadable && { unreadable: true as const }) },
      ref: { exists: refExists, path: paths.ref, fileCount: refFileCount },
      findings: blocked.has('findings') ? { ...absent, path: paths.findings } : await backlogDoc(paths.findings),
      restructuring: blocked.has('restructuring')
        ? { ...absent, path: paths.restructuring }
        : await backlogDoc(paths.restructuring),
      taskFileCount,
    };
  }

  /** Recursively count regular files under a directory (0 when unreadable). */
  async countFiles(dirPath: string): Promise<number> {
    let count = 0;
    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) count += await this.countFiles(path.join(dirPath, entry.name));
        else if (entry.isFile()) count++;
      }
    } catch {
      // unreadable subtree — count what we could
    }
    return count;
  }
}

export const grovespecStatusService = new GrovespecStatusService();

// Self-register on module load so importing this module wires the 'grovespec'
// provider into the methodology-status registry (Epic 43 seam, Story 42.1).
registerMethodologyStatusProvider(grovespecStatusService);
