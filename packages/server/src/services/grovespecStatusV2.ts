/**
 * GroveSpec format 2 reader (GroveSpec 1.0) — the second reader behind the
 * GroveSpec status provider, chosen by the project's own `version:` once the
 * format gate opened (grovespecStatusService.getStatus).
 *
 * Most of the answer is the bundled 1.0 runtime's `status --json` (protocol
 * grovespec-status/v2): the packages, what waits on a person, and `next` — the
 * runtime's routing, shown as it is and never re-derived here. The files are
 * read only for what the runtime does not print: the tree's shape, each spec's
 * role and origin, the gate records' rounds, the version records.
 *
 * A run costs close to a second on a large project, so it is repeated only
 * when something it reads has changed — HEAD, a changed or untracked file, the
 * shared worktree state (claims, the step mark) — never on every poll.
 * Read-only, like every provider: nothing here writes a project file.
 */

import { execFile } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import {
  GROVESPEC_RECORD_STATUSES,
  type GrovespecBacklogV2,
  type GrovespecConfigV2,
  type GrovespecDecisionV2,
  type GrovespecFormatVersion,
  type GrovespecNextAnswer,
  type GrovespecPackageV2,
  type GrovespecParseError,
  type GrovespecRecordStatus,
  type GrovespecReleaseV2,
  type GrovespecReviewCycle,
  type GrovespecSpecDocsV2,
  type GrovespecStatusResponseV2,
} from '@hammoc/shared';
import { grovespecRuntimeDir } from '../utils/bundledMethodology.js';
import type { ParsedTree, TaskFileData } from './grovespecStatusService.js';

const execFileAsync = promisify(execFile);
/**
 * The poll runs every few seconds while the dashboard is open: it must not take git's optional
 * index lock, or a commit in flight (the person's, or the GroveSpec upgrade's) fails on it. The
 * server's own git calls (`gitService.createGit`) already run this way.
 */
const readOnlyGitEnv = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_OPTIONAL_LOCKS: '0' });

const CONFIG_FILE = '.grovespec/config.yaml';
const STATUS_PROTOCOL_V2 = 'grovespec-status/v2';
/** Per-run ceiling (the format-1 reader's). */
const STATUS_TIMEOUT_MS = 30_000;
/** Without git there is no change to watch: the run is reused this long. */
const NO_GIT_REUSE_MS = 15_000;
/** Past this many changed paths the per-file stamps cost more than they save. */
const MAX_STAMPED_PATHS = 2000;

/** Contract-default locations, format 2 (GroveSpec 1.0 templates/config.yaml). */
export const DEFAULT_PATHS_V2: GrovespecConfigV2['paths'] = {
  brief: 'docs/brief.md',
  tree: 'docs/tree.md',
  conventions: 'docs/conventions.md',
  specs: 'docs/specs/',
  ref: 'docs/ref/',
  issues: 'docs/issues/',
  packages: 'docs/packages/',
  review: '.grovespec/review/',
};

type PathKey = keyof GrovespecConfigV2['paths'];

/** How a format names its nodes: TASK-N (format 1) · SPEC-N under paths.specs (format 2, GroveSpec 1.0). */
export type GrovespecNodePrefix = 'TASK' | 'SPEC';

/** What the format-2 reader borrows from the format-1 provider (the shared artifact readers). */
export interface GrovespecArtifactReader {
  parseTree(projectRoot: string, treePath: string | null, prefix: GrovespecNodePrefix): Promise<ParsedTree>;
  readTaskFiles(
    projectRoot: string,
    tasksDir: string,
    prefix: GrovespecNodePrefix,
  ): Promise<{ tasks: Map<string, TaskFileData>; taskFileCount: number; errors: GrovespecParseError[] }>;
  mergeTasksIntoTree(
    parsed: ParsedTree,
    tasks: Map<string, TaskFileData>,
    tasksDir: string,
    prefix: GrovespecNodePrefix,
  ): GrovespecParseError[];
  parseReviewCycle(
    rawReview: string,
    ctx: {
      nodeId: string;
      kind: GrovespecReviewCycle['kind'];
      filePath: string;
      testLogPath: string | undefined;
      errors: GrovespecParseError[];
    },
  ): GrovespecReviewCycle | undefined;
  readRetroRecords(projectRoot: string, reviewDir: string | null): Promise<Array<{ n: number; path: string }>>;
  countFiles(dirPath: string): Promise<number>;
  stripInlineComment(s: string): string;
}

/** The loaded config, format 2's locations (grovespecStatusService.loadConfig). */
export interface LoadedConfigV2 {
  config: { language?: string; paths: GrovespecConfigV2['paths'] };
  data?: Record<string, unknown>;
  blocked: Set<PathKey>;
  errors: GrovespecParseError[];
}

// ---------------------------------------------------------------------------
// The runtime's answer
// ---------------------------------------------------------------------------

/** The part of `status --json` (grovespec-status/v2) this reader takes, after coercion. */
export interface RuntimeStatusV2 {
  stage: string | null;
  treeGate: GrovespecStatusResponseV2['treeGate'];
  step: GrovespecStatusResponseV2['step'];
  nodes: Array<{ id: string; drift: boolean; package: string | null }>;
  packages: Array<Omit<GrovespecPackageV2, 'filePath'>>;
  decisions: GrovespecDecisionV2[];
  problems: string[];
  drift: string | null;
  retro: { owed: boolean; n: number | null; anchor: string | null; broken: string | null };
  hotfixes: GrovespecStatusResponseV2['hotfixes'];
  backlog: GrovespecBacklogV2;
  planDue: boolean;
  next: GrovespecNextAnswer;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Take the runtime's JSON into the shapes this reader serves. Unknown fields
 * are dropped (additive changes stay harmless); a field of the wrong type
 * reads as empty rather than throwing. A wrong protocol, or no `next`, is the
 * one thing refused: a different protocol is a different contract.
 */
export function coerceRuntimeStatusV2(json: unknown): RuntimeStatusV2 {
  if (!isRecord(json)) throw new Error('status --json did not print a JSON object');
  if (json.protocol !== STATUS_PROTOCOL_V2) {
    throw new Error(`answered protocol '${String(json.protocol)}', expected ${STATUS_PROTOCOL_V2}`);
  }
  const next = json.next;
  if (!isRecord(next) || typeof next.runnable !== 'boolean' || typeof next.kind !== 'string') {
    throw new Error('status --json carried no next answer');
  }
  const tg = json.treeGate;
  const st = json.step;
  const retro = isRecord(json.retro) ? json.retro : {};
  const hf = isRecord(json.hotfixes) ? json.hotfixes : {};
  const bl = isRecord(json.backlog) ? json.backlog : {};
  return {
    stage: strOrNull(json.stage),
    treeGate: isRecord(tg)
      ? { kind: str(tg.kind), awaitingHuman: tg.awaitingHuman === true, escalated: tg.escalated === true }
      : null,
    step: isRecord(st) && typeof st.node === 'string' && typeof st.step === 'string'
      ? { node: st.node, step: st.step, since: str(st.since) }
      : null,
    nodes: (Array.isArray(json.nodes) ? json.nodes : []).filter(isRecord).map((n) => ({
      id: str(n.id),
      drift: n.drift === true,
      package: strOrNull(n.package),
    })),
    packages: (Array.isArray(json.packages) ? json.packages : []).filter(isRecord).map((p) => ({
      id: str(p.id),
      title: str(p.title),
      stage: str(p.stage),
      status: str(p.status),
      model: str(p.model),
      nodes: strList(p.nodes),
      after: strList(p.after),
      works: (Array.isArray(p.works) ? p.works : []).filter(isRecord).map((w) => ({
        id: str(w.id),
        title: str(w.title),
        status: str(w.status),
      })),
    })),
    decisions: (Array.isArray(json.decisions) ? json.decisions : []).filter(isRecord).map((d) => ({
      kind: str(d.kind),
      id: str(d.id),
      text: str(d.text),
    })),
    problems: strList(json.problems),
    drift: strOrNull(json.drift),
    retro: {
      owed: retro.owed === true,
      n: typeof retro.n === 'number' ? retro.n : null,
      anchor: strOrNull(retro.anchor),
      broken: strOrNull(retro.broken),
    },
    hotfixes: {
      owed: (Array.isArray(hf.owed) ? hf.owed : []).filter(isRecord).map((h) => ({ commit: str(h.commit), subject: str(h.subject) })),
      broken: strOrNull(hf.broken),
    },
    backlog: {
      issues: num(bl.issues),
      urgent: num(bl.urgent),
      total: num(bl.total),
      followups: num(bl.followups),
      findings: num(bl.findings),
      restructuring: num(bl.restructuring),
      requests: num(bl.requests),
    },
    planDue: json.planDue === true,
    next: {
      runnable: next.runnable,
      kind: next.kind,
      target: strOrNull(next.target),
      step: strOrNull(next.step),
      skill: strOrNull(next.skill),
      ...(typeof next.model === 'string' && { model: next.model }),
      lines: strList(next.lines),
    },
  };
}

/** Why a run failed: the first line it printed (the runtime says why on stdout), else the error. */
function runFailure(e: unknown): string {
  const { stdout, stderr, killed } = e as { stdout?: string; stderr?: string; killed?: boolean };
  if (killed) return `no answer within ${STATUS_TIMEOUT_MS / 1000} s`;
  const first = `${stdout ?? ''}\n${stderr ?? ''}`.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return first ?? (e instanceof Error ? e.message : String(e));
}

/**
 * The paths a `git status --porcelain=v2 -z` listing names (both sides of a
 * rename), repository-relative — the key stamps each one, so a second edit to
 * an already-changed file still changes the key.
 */
export function porcelainV2Paths(out: string): { head: string | null; paths: string[] } {
  const records = out.split('\0');
  let head: string | null = null;
  const paths: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec === '') continue;
    if (rec.startsWith('# branch.oid ')) {
      head = rec.slice('# branch.oid '.length);
      continue;
    }
    if (rec.startsWith('#')) continue;
    const fields = rec.split(' ');
    if (rec.startsWith('1 ')) paths.push(fields.slice(8).join(' '));
    else if (rec.startsWith('2 ')) {
      paths.push(fields.slice(9).join(' '));
      if (records[i + 1] !== undefined) paths.push(records[++i]); // the rename's origin
    } else if (rec.startsWith('u ')) paths.push(fields.slice(10).join(' '));
    else if (rec.startsWith('? ') || rec.startsWith('! ')) paths.push(rec.slice(2));
  }
  return { head, paths };
}

/**
 * One `status --json` run per change of what it reads. The key is HEAD, every
 * changed or untracked file with its mtime and size, the shared worktree state
 * under `<git-common-dir>/grovespec/` (claims, issued ids, the step mark), and
 * the runtime bundle itself. Overlapping polls share one run; a run's answer is
 * kept under the key read BEFORE it started, so a change during the run makes
 * the next poll run again.
 */
class RuntimeStatusCacheV2 {
  /** The last answer per project — a refusal too: the same input gets the same refusal. */
  private readonly kept = new Map<string, { key: string; status?: RuntimeStatusV2; failure?: unknown }>();
  private readonly running = new Map<string, Promise<RuntimeStatusV2>>();
  private readonly repoDirs = new Map<string, { top: string; common: string }>();

  async status(projectRoot: string): Promise<RuntimeStatusV2> {
    const cwd = path.resolve(projectRoot);
    const runtime = await grovespecRuntimeDir('2');
    if (runtime === null) throw new Error('no GroveSpec runtime is bundled with this server (resources/grovespec is empty)');
    const key = `${runtime}\n${await this.changeKey(cwd)}`;
    const kept = this.kept.get(cwd);
    if (kept?.key === key) {
      if (kept.status !== undefined) return kept.status;
      throw kept.failure;
    }
    const inFlight = this.running.get(cwd);
    if (inFlight) return inFlight;
    const run = (async () => {
      try {
        const { stdout } = await execFileAsync(process.execPath, [path.join(runtime, '.grovespec', 'bin', 'grovespec.mjs'), 'status', '--json'], {
          cwd,
          // A poll must not take git's optional index lock (see the change key below).
          env: readOnlyGitEnv(),
          timeout: STATUS_TIMEOUT_MS,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
        });
        const status = coerceRuntimeStatusV2(JSON.parse(stdout));
        this.kept.set(cwd, { key, status });
        return status;
      } catch (e) {
        // A run that ran out of time says nothing about the input: ask again next poll.
        if ((e as { killed?: boolean }).killed) this.kept.delete(cwd);
        else this.kept.set(cwd, { key, failure: e });
        throw e;
      }
    })().finally(() => this.running.delete(cwd));
    this.running.set(cwd, run);
    return run;
  }

  /** Forget a project's kept answer (tests; a project removed). */
  forget(projectRoot: string): void {
    const cwd = path.resolve(projectRoot);
    this.kept.delete(cwd);
    this.repoDirs.delete(cwd);
  }

  private async changeKey(cwd: string): Promise<string> {
    const dirs = await this.repoDirsOf(cwd);
    if (dirs === null) return `nogit:${Math.floor(Date.now() / NO_GIT_REUSE_MS)}`;
    let listing: string;
    try {
      ({ stdout: listing } = await execFileAsync(
        'git',
        ['-c', 'core.quotepath=false', 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'],
        { cwd, env: readOnlyGitEnv(), timeout: STATUS_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      ));
    } catch {
      return `nogit:${Math.floor(Date.now() / NO_GIT_REUSE_MS)}`;
    }
    const { head, paths } = porcelainV2Paths(listing);
    const hash = createHash('sha1');
    hash.update(`${head ?? ''}\0`);
    if (paths.length > MAX_STAMPED_PATHS) {
      hash.update(`many:${listing.length}:${Math.floor(Date.now() / NO_GIT_REUSE_MS)}`);
    } else {
      const stamps = await Promise.all(paths.map((p) => stampOf(path.join(dirs.top, p))));
      paths.forEach((p, i) => hash.update(`${p}\0${stamps[i]}\0`));
    }
    const stateDir = path.join(dirs.common, 'grovespec');
    try {
      const names = (await fs.readdir(stateDir)).sort();
      const stamps = await Promise.all(names.map((n) => stampOf(path.join(stateDir, n))));
      names.forEach((n, i) => hash.update(`state:${n}\0${stamps[i]}\0`));
    } catch {
      // No shared state yet.
    }
    return hash.digest('hex');
  }

  /** The repository toplevel and git common dir, asked once per project; null outside a repository. */
  private async repoDirsOf(cwd: string): Promise<{ top: string; common: string } | null> {
    const known = this.repoDirs.get(cwd);
    if (known !== undefined) return known;
    let dirs: { top: string; common: string } | null = null;
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel', '--git-common-dir'], {
        cwd, timeout: STATUS_TIMEOUT_MS, windowsHide: true,
      });
      const [top, common] = stdout.split(/\r?\n/);
      if (top && common) dirs = { top, common: path.resolve(cwd, common) };
    } catch {
      dirs = null;
    }
    // A failed answer is asked again next time (git may come back); a good one is kept.
    if (dirs !== null) this.repoDirs.set(cwd, dirs);
    return dirs;
  }
}

async function stampOf(file: string): Promise<string> {
  try {
    const s = await fs.stat(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'gone';
  }
}

export const runtimeStatusCacheV2 = new RuntimeStatusCacheV2();

// ---------------------------------------------------------------------------
// File reads the runtime does not print
// ---------------------------------------------------------------------------

const posixJoin = (dir: string, name: string): string => `${dir.replace(/\/+$/, '')}/${name}`;
const dirOf = (projectRoot: string, dir: string): string => path.join(projectRoot, dir.replace(/\/+$/, ''));

/** The runtime's packages, each with its project-relative file (`<paths.packages>/WP-N.md`). */
const withPackageFiles = (packages: RuntimeStatusV2['packages'], packagesDir: string): GrovespecPackageV2[] =>
  packages.map((p) => ({ ...p, filePath: posixJoin(packagesDir, `${p.id}.md`) }));

/**
 * Story BS-55: the packages alone, for the board — the same kept run the dashboard poll reads
 * (nothing runs again while nothing it reads changed). Throws when the runtime does not answer,
 * in the words of the overview's runtime notice.
 */
export async function readPackagesV2(projectRoot: string, packagesDir: string): Promise<GrovespecPackageV2[]> {
  let status: RuntimeStatusV2;
  try {
    status = await runtimeStatusCacheV2.status(projectRoot);
  } catch (e) {
    throw new Error(`status --json failed (${runFailure(e)})`);
  }
  return withPackageFiles(status.packages, packagesDir);
}
const errnoCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException)?.code;
const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** `<id>.(verify|review).yaml` — the gate-record filename contract. */
const REVIEW_FILE_RE = /^(.+)\.(verify|review)\.yaml$/;
/** `release-<kind>-<N>.md` — one version record (the attempt file is not one). */
const RELEASE_FILE_RE = /^release-([a-z]+)-([0-9]+)\.md$/;
const ISSUE_FILE_RE = /^ISSUE-[0-9]+\.md$/;

/**
 * The gate records, format 2: `WP-N.review.yaml` (a package's result cycle) and
 * `tree.verify.yaml`. Node records (`SPEC-N.verify.yaml` · `TASK-N.review.yaml` …)
 * are history — never evidence — and are passed over without a word; any other
 * yaml name is outside the contract and is said.
 */
async function readGateRecords(
  reader: GrovespecArtifactReader,
  projectRoot: string,
  reviewDir: string,
  errors: GrovespecParseError[],
): Promise<{ reviews: GrovespecReviewCycle[]; names: string[] }> {
  let names: string[];
  try {
    const entries = await fs.readdir(dirOf(projectRoot, reviewDir), { withFileTypes: true });
    names = entries.filter((e) => e.isFile()).map((e) => e.name);
  } catch (e) {
    if (errnoCode(e) !== 'ENOENT') {
      errors.push({
        source: 'review',
        file: reviewDir,
        message: `review directory could not be listed (${errMessage(e)}) — gate records are unknown, not absent`,
      });
    }
    return { reviews: [], names: [] };
  }
  const present = new Set(names);
  const reviews: GrovespecReviewCycle[] = [];
  for (const name of names.filter((n) => n.endsWith('.yaml')).sort()) {
    const filePath = posixJoin(reviewDir, name);
    const m = name.match(REVIEW_FILE_RE);
    const target = m?.[1];
    if (/^(?:SPEC|TASK)-[0-9]+\./.test(name)) continue; // a node record — history (the runtime's own skip)
    const kind: GrovespecReviewCycle['kind'] | null =
      target === 'tree' && m?.[2] === 'verify' ? 'tree-verify'
        : target !== undefined && /^WP-[0-9]+$/.test(target) && m?.[2] === 'review' ? 'review'
          : null;
    if (kind === null || target === undefined) {
      errors.push({
        source: 'review',
        file: filePath,
        message: 'filename outside the gate-record contract (tree.verify.yaml | WP-N.review.yaml) — skipped',
      });
      continue;
    }
    const raw = await fs.readFile(path.join(projectRoot, filePath), 'utf-8').catch(() => undefined);
    if (raw === undefined) {
      errors.push({ source: 'review', file: filePath, message: 'unreadable gate record — skipped' });
      continue;
    }
    const logName = `${target}.test.log`;
    const cycle = reader.parseReviewCycle(raw, {
      nodeId: target,
      kind,
      filePath,
      testLogPath: present.has(logName) ? posixJoin(reviewDir, logName) : undefined,
      errors,
    });
    if (cycle) reviews.push(cycle);
  }
  return { reviews, names };
}

/** One frontmatter value the way the runtime's fmValue reads it (same line, one outer quote pair stripped). */
function frontmatterField(text: string, key: string): string {
  const body = text.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!body) return '';
  const line = body[1].split(/\r?\n/).find((l) => new RegExp(`^${key}[ \\t]*:`).test(l));
  if (line === undefined) return '';
  return line.replace(new RegExp(`^${key}[ \\t]*:[ \\t]*`), '').trim().replace(/^(['"])(.*)\1$/, '$2');
}

/** The version records under paths.review, oldest first (by date, then kind and number). */
async function readReleases(
  projectRoot: string,
  reviewDir: string,
  names: string[],
  errors: GrovespecParseError[],
): Promise<GrovespecReleaseV2[]> {
  const releases: GrovespecReleaseV2[] = [];
  for (const name of names) {
    const m = name.match(RELEASE_FILE_RE);
    if (!m) continue;
    const filePath = posixJoin(reviewDir, name);
    let text: string;
    try {
      text = await fs.readFile(path.join(projectRoot, filePath), 'utf-8');
    } catch (e) {
      errors.push({ source: 'releases', file: filePath, message: `unreadable version record (${errMessage(e)})` });
      continue;
    }
    releases.push({
      kind: frontmatterField(text, 'kind') || m[1],
      n: Number(m[2]),
      name: frontmatterField(text, 'name'),
      anchor: frontmatterField(text, 'anchor'),
      date: frontmatterField(text, 'date'),
      path: filePath,
    });
  }
  return releases.sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.n - b.n,
  );
}

async function buildSpecDocsV2(
  reader: GrovespecArtifactReader,
  projectRoot: string,
  paths: GrovespecConfigV2['paths'],
  blocked: ReadonlySet<PathKey>,
  tree: { exists: boolean; unreadable: boolean },
  taskFileCount: number,
  errors: GrovespecParseError[],
): Promise<GrovespecSpecDocsV2> {
  const isFile = async (key: PathKey): Promise<boolean> =>
    !blocked.has(key) && (await fs.stat(path.join(projectRoot, paths[key])).then((s) => s.isFile(), () => false));
  const isDir = async (key: PathKey): Promise<boolean> =>
    !blocked.has(key) && (await fs.stat(dirOf(projectRoot, paths[key])).then((s) => s.isDirectory(), () => false));

  const refExists = await isDir('ref');
  const issuesExists = await isDir('issues');
  let issueCount = 0;
  if (issuesExists) {
    try {
      issueCount = (await fs.readdir(dirOf(projectRoot, paths.issues), { withFileTypes: true }))
        .filter((e) => e.isFile() && ISSUE_FILE_RE.test(e.name)).length;
    } catch (e) {
      errors.push({ source: 'issues', file: paths.issues, message: `issues directory could not be listed (${errMessage(e)})` });
    }
  }
  return {
    brief: { exists: await isFile('brief'), path: paths.brief },
    conventions: { exists: await isFile('conventions'), path: paths.conventions },
    tree: { exists: tree.exists, path: paths.tree, ...(tree.unreadable && { unreadable: true as const }) },
    ref: {
      exists: refExists,
      path: paths.ref,
      fileCount: refExists ? await reader.countFiles(dirOf(projectRoot, paths.ref)) : 0,
    },
    issues: { exists: issuesExists, path: paths.issues, fileCount: issueCount },
    packages: { exists: await isDir('packages'), path: paths.packages },
    taskFileCount,
  };
}

// ---------------------------------------------------------------------------
// The reader
// ---------------------------------------------------------------------------

const EMPTY_BACKLOG: GrovespecBacklogV2 = {
  issues: 0, urgent: 0, total: 0, followups: 0, findings: 0, restructuring: 0, requests: 0,
};

export async function readGrovespecStatusV2(
  reader: GrovespecArtifactReader,
  projectRoot: string,
  formatVersion: GrovespecFormatVersion,
  loaded: LoadedConfigV2,
): Promise<GrovespecStatusResponseV2> {
  const { config: base, data, blocked } = loaded;
  const errors: GrovespecParseError[] = [...loaded.errors];
  const disposition = data?.disposition;
  const ask = typeof disposition === 'object' && disposition !== null && typeof (disposition as Record<string, unknown>).ask === 'string'
    ? ((disposition as Record<string, unknown>).ask as string)
    : undefined;
  const config: GrovespecConfigV2 = { ...base, ...(ask !== undefined && { ask }) };
  const { paths } = config;

  const [tree, taskRead, runtime] = await Promise.all([
    reader.parseTree(projectRoot, blocked.has('tree') ? null : paths.tree, 'SPEC'),
    blocked.has('specs')
      ? Promise.resolve({ tasks: new Map<string, TaskFileData>(), taskFileCount: 0, errors: [] as GrovespecParseError[] })
      : reader.readTaskFiles(projectRoot, paths.specs, 'SPEC'),
    runtimeStatusCacheV2.status(projectRoot).then(
      (status) => ({ status, problem: null as string | null }),
      (e: unknown) => ({ status: null, problem: `status --json failed (${runFailure(e)})` }),
    ),
  ]);
  errors.push(...tree.errors, ...taskRead.errors, ...reader.mergeTasksIntoTree(tree, taskRead.tasks, paths.specs, 'SPEC'));

  const rt = runtime.status;
  if (runtime.problem !== null) errors.push({ source: 'runtime', file: CONFIG_FILE, message: runtime.problem });

  // The runtime's per-node verdicts ride on the tree the files drew.
  const fromRuntime = new Map((rt?.nodes ?? []).map((n) => [n.id, n]));
  const recordCounts = Object.fromEntries(GROVESPEC_RECORD_STATUSES.map((s) => [s, 0])) as Record<GrovespecRecordStatus, number>;
  let maxDepth = 0;
  const driftIds: string[] = [];
  for (const id of tree.order) {
    const node = tree.byId.get(id)!;
    const verdict = fromRuntime.get(id);
    if (verdict !== undefined) {
      node.drift = verdict.drift;
      node.package = verdict.package;
      if (verdict.drift) driftIds.push(id);
    }
    if (node.status !== undefined && (GROVESPEC_RECORD_STATUSES as readonly string[]).includes(node.status)) {
      recordCounts[node.status as GrovespecRecordStatus]++;
    }
    maxDepth = Math.max(maxDepth, tree.depthOf.get(id) ?? 0);
  }

  const { reviews, names } = blocked.has('review')
    ? { reviews: [], names: [] as string[] }
    : await readGateRecords(reader, projectRoot, paths.review, errors);
  const [releases, retroRecords, specDocs] = await Promise.all([
    blocked.has('review') ? Promise.resolve([]) : readReleases(projectRoot, paths.review, names, errors),
    reader.readRetroRecords(projectRoot, blocked.has('review') ? null : paths.review),
    buildSpecDocsV2(reader, projectRoot, paths, blocked, tree, taskRead.taskFileCount, errors),
  ]);

  for (const problem of rt?.problems ?? []) errors.push({ source: 'packages', file: paths.packages, message: problem });
  if (rt?.hotfixes.broken) errors.push({ source: 'hotfixes', file: '.git', message: rt.hotfixes.broken });

  return {
    format: '2',
    formatVersion,
    config,
    tree: tree.roots,
    derived: {
      recordCounts,
      progress: { done: recordCounts.built, total: tree.order.length },
      nodeCount: tree.order.length,
      maxDepth,
      driftIds,
    },
    packages: withPackageFiles(rt?.packages ?? [], paths.packages),
    decisions: rt?.decisions ?? [],
    next: rt?.next ?? null,
    treeGate: rt?.treeGate ?? null,
    step: rt?.step ?? null,
    stage: rt?.stage ?? null,
    retro: {
      owed: rt?.retro.owed ?? false,
      n: rt?.retro.n ?? null,
      anchor: rt?.retro.anchor ?? null,
      broken: rt?.retro.broken ?? null,
      records: retroRecords,
    },
    hotfixes: rt?.hotfixes ?? { owed: [], broken: null },
    backlog: rt?.backlog ?? EMPTY_BACKLOG,
    planDue: rt?.planDue ?? false,
    packageProblems: rt?.problems ?? [],
    driftProblem: rt?.drift ?? null,
    reviews,
    releases,
    specDocs,
    ...(runtime.problem !== null && { runtimeProblem: runtime.problem }),
    ...(errors.length > 0 && { parseErrors: errors }),
  };
}
