/**
 * Story BS-54 — move a project onto a newer bundled WeaveDoc, and a schema-3
 * mine onto schema 4.
 *
 * WeaveDoc's own path (FORMATS.md, "A bundle replaced over a schema-3 mine")
 * is the procedure: put the new runtime in place, then run its `migrate v4`.
 * This module does that and nothing else. The mine is moved by WeaveDoc's
 * `migrate v4`, never edited here, and the runtime that runs is the bundled one,
 * never the project's copy (a project's executable files are not trusted code —
 * the readers' rule).
 *
 * Before anything is written, a schema-3 mine is asked `migrate v4 --check`: a
 * blocker (an unfinished truth apply or consecration, an open verify run…) is
 * answered with nothing changed, so the project stays on the runtime that can
 * finish that work. Then the runtime swap is committed, then the move. A move
 * that fails after the swap takes the branch back with `git reset --keep`,
 * which keeps every unrelated uncommitted change.
 *
 * Light on purpose: the status reader imports the offer from here, so this
 * module reaches no session or runner state — the caller passes what is live.
 */

import fs from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type {
  WeavedocUpgradeCommit,
  WeavedocUpgradeOffer,
  WeavedocUpgradeRefused,
  WeavedocUpgradeResult,
} from '@hammoc/shared';
import { bundledVersionDirs, compareBundleVersionsDesc } from '../utils/bundledMethodology.js';
import { createGit } from './gitService.js';
import {
  branchOf,
  commitPaths,
  copyTree,
  dirNames,
  gitWords,
  headOf,
  isGitFailure,
  restorePaths,
  rollBack,
  statusEntries,
  type StatusEntry,
} from './methodologyUpgradeGit.js';

const execFileAsync = promisify(execFile);

/**
 * The `.weavedoc/` entries a WeaveDoc bundle owns; the target bundle's own
 * listing joins them at run time. config.yaml is the mine's and is never
 * touched — nor is anything else of the mine's that sits there.
 */
const RUNTIME_ENTRIES = ['.gitattributes', 'VERSION', 'bin', 'schema', 'templates', 'FORMATS.md', 'READ.md', 'PARSER-MODEL.md'];
/** The attribution files: replaced where the project keeps them, never added where it left them out. */
const NOTICE_ENTRIES = ['LICENSE', 'NOTICE', 'TRADEMARK.md'];
const KEPT_ENTRIES = new Set(['config.yaml', '.gitignore']);
const SKILL_HOSTS = ['.claude', '.agents'] as const;
const SKILL_PREFIX = 'weavedoc-';
/** A real mine of ~3,200 cards moved in 20 s; ten minutes means something is wrong. */
const MIGRATE_TIMEOUT_MS = 600_000;
/** Lines of a refusal kept for the answer. */
const MAX_LINES = 200;
/** The schema `migrate v4` reads. */
const MIGRATES_FROM = 3;

/** What is live in the project right now — the caller reads it (sessions, chain, runners). */
export interface WeavedocUpgradeActivity {
  turns: number;
  chainItems: number;
  runners: number;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** The project's `.weavedoc/VERSION`; null when it is absent or cannot be read. */
export async function installedWeavedocRuntime(projectRoot: string): Promise<string | null> {
  try {
    const v = (await fs.readFile(path.join(projectRoot, '.weavedoc', 'VERSION'), 'utf-8')).trim();
    return v === '' ? null : v;
  } catch {
    return null;
  }
}

/** A `version:` value as the runtime reads it: a canonical integer, else null. */
function schemaOf(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const v = raw.replace(/[ \t]#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2');
  return /^(0|[1-9][0-9]*)$/.test(v) ? Number(v) : null;
}

/** The first top-level `version:` line of a YAML text (frontmatter or file). */
function versionLine(text: string): string | undefined {
  const line = text.replace(/^\uFEFF/, '').split(/\r?\n/).find((l) => /^version[ \t]*:/.test(l));
  return line?.replace(/^version[ \t]*:/, '');
}

/**
 * The schema the mine declares, when its two records agree (project.md
 * frontmatter and config.yaml); null when either is absent, unreadable or they
 * disagree — those mines are not moved here (the dashboard's gate says why).
 */
async function mineSchema(projectRoot: string): Promise<number | null> {
  let config: string;
  let project: string;
  try {
    config = await fs.readFile(path.join(projectRoot, '.weavedoc', 'config.yaml'), 'utf-8');
    project = await fs.readFile(path.join(projectRoot, 'project.md'), 'utf-8');
  } catch {
    return null;
  }
  const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(project)?.[1];
  const cv = schemaOf(versionLine(config));
  const pv = front === undefined ? null : schemaOf(versionLine(front));
  return cv !== null && cv === pv ? cv : null;
}

/**
 * The newer bundled WeaveDoc a project could move onto — or the newest bundle
 * when the mine is still schema 3 and the project carries no newer runtime of
 * its own — else undefined. A schema-1/2 mine gets nothing: only the pinned
 * bridge runtimes reach schema 3, and Hammoc does not carry them.
 */
export async function weavedocUpgradeOffer(projectRoot: string): Promise<WeavedocUpgradeOffer | undefined> {
  const from = await installedWeavedocRuntime(projectRoot);
  if (from === null) return undefined;
  const newest = (await bundledVersionDirs('weavedoc'))[0];
  if (newest === undefined) return undefined;
  const to = path.basename(newest);
  const schema = await mineSchema(projectRoot);
  if (schema !== null && schema < MIGRATES_FROM) return undefined;
  const migrates = schema === MIGRATES_FROM;
  const order = compareBundleVersionsDesc(to, from);
  if (order > 0 || (order === 0 && !migrates)) return undefined;
  return { from, to, migrates };
}

// ---------------------------------------------------------------------------
// The runtime swap
// ---------------------------------------------------------------------------

/** What the swap replaces, project-relative: the runtime entries, and the WeaveDoc skill folders of each host. */
interface SwapPlan {
  runtimeEntries: string[];
  /** Hosts whose skill folders are replaced — those that carry WeaveDoc skills now (both when neither does). */
  hosts: string[];
}

async function planSwap(projectRoot: string, bundleDir: string): Promise<SwapPlan> {
  let bundled: string[] = [];
  try {
    bundled = await fs.readdir(path.join(bundleDir, '.weavedoc'));
  } catch {
    // An unreadable bundle fails the copy below, which says so.
  }
  let own: string[] = [];
  try {
    own = await fs.readdir(path.join(projectRoot, '.weavedoc'));
  } catch {
    // No .weavedoc/ to read: the notice files are then absent too.
  }
  const runtimeEntries = [...new Set([...RUNTIME_ENTRIES, ...NOTICE_ENTRIES, ...bundled])].filter(
    (n) => !KEPT_ENTRIES.has(n) && (!NOTICE_ENTRIES.includes(n) || own.includes(n)),
  );
  const hosts: string[] = [];
  for (const host of SKILL_HOSTS) {
    if ((await dirNames(path.join(projectRoot, host, 'skills'), (n) => n.startsWith(SKILL_PREFIX))).length > 0) hosts.push(host);
  }
  return { runtimeEntries, hosts: hosts.length > 0 ? hosts : [...SKILL_HOSTS] };
}

/** Whether a project-relative path is one the swap replaces. */
function swapTouches(plan: SwapPlan, rel: string): boolean {
  const p = rel.replace(/\\/g, '/');
  if (plan.runtimeEntries.some((e) => p === `.weavedoc/${e}` || p.startsWith(`.weavedoc/${e}/`))) return true;
  return plan.hosts.some((h) => p.startsWith(`${h}/skills/${SKILL_PREFIX}`));
}

async function swapRuntime(projectRoot: string, bundleDir: string, plan: SwapPlan): Promise<void> {
  for (const entry of plan.runtimeEntries) {
    await fs.rm(path.join(projectRoot, '.weavedoc', entry), { recursive: true, force: true });
  }
  for (const host of plan.hosts) {
    const skills = path.join(projectRoot, host, 'skills');
    for (const name of await dirNames(skills, (n) => n.startsWith(SKILL_PREFIX))) {
      await fs.rm(path.join(skills, name), { recursive: true, force: true });
    }
  }
  for (const entry of await fs.readdir(path.join(bundleDir, '.weavedoc'), { withFileTypes: true })) {
    if (!plan.runtimeEntries.includes(entry.name)) continue;
    const from = path.join(bundleDir, '.weavedoc', entry.name);
    const to = path.join(projectRoot, '.weavedoc', entry.name);
    if (entry.isDirectory()) await copyTree(from, to);
    else if (entry.isFile()) await fs.copyFile(from, to);
  }
  for (const host of plan.hosts) {
    const src = path.join(bundleDir, host, 'skills');
    for (const name of await dirNames(src, (n) => n.startsWith(SKILL_PREFIX))) {
      await copyTree(path.join(src, name), path.join(projectRoot, host, 'skills', name));
    }
  }
}

// ---------------------------------------------------------------------------
// The bundled runtime's `migrate v4`
// ---------------------------------------------------------------------------

interface RuntimeRun {
  exitCode: number | null;
  stdout: string;
  lines: string[];
}

/** Run the bundled runtime on the project: no retrieval, the mine named by --root and nothing else. */
async function runRuntime(bundleDir: string, projectRoot: string, args: string[]): Promise<RuntimeRun> {
  const env: NodeJS.ProcessEnv = { ...process.env, WEAVEDOC_RETRIEVAL: 'off' };
  delete env.WEAVEDOC_RETRIEVAL_CONFIG;
  delete env.WEAVEDOC_ROOT;
  const cli = path.join(bundleDir, '.weavedoc', 'bin', 'weavedoc.mjs');
  const lines = (out: string | undefined): string[] => (out ?? '').split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l !== '');
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cli, '--root', projectRoot, ...args], {
      cwd: projectRoot,
      env,
      timeout: MIGRATE_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    return { exitCode: 0, stdout, lines: [...lines(stdout), ...lines(stderr)] };
  } catch (e) {
    const { stdout, stderr, killed, code } = e as { stdout?: string; stderr?: string; killed?: boolean; code?: unknown };
    const said = [...lines(stdout), ...lines(stderr)];
    if (killed) said.push(`weavedoc ${args.join(' ')} gave no answer within ${MIGRATE_TIMEOUT_MS / 1000} s`);
    return {
      exitCode: typeof code === 'number' && !killed ? code : null,
      stdout: stdout ?? '',
      lines: said.length > 0 ? said : [e instanceof Error ? e.message : String(e)],
    };
  }
}

function parsePacket(stdout: string): { ok?: unknown; blockers?: unknown; files?: unknown } | null {
  try {
    const v: unknown = JSON.parse(stdout);
    return v !== null && typeof v === 'object' ? (v as { ok?: unknown; blockers?: unknown; files?: unknown }) : null;
  } catch {
    return null;
  }
}

/** `migrate v4 --check --json`: ready with the mine-relative files `--apply` writes, or the lines that refuse it. */
async function checkMigration(bundleDir: string, projectRoot: string): Promise<{ ready: true; files: string[] } | { ready: false; lines: string[] }> {
  const run = await runRuntime(bundleDir, projectRoot, ['migrate', 'v4', '--check', '--json']);
  // Not a packet (an unfinished migration answers in words): its lines say why.
  const packet = parsePacket(run.stdout);
  if (packet?.ok === true && run.exitCode === 0 && Array.isArray(packet.files)) {
    const files = (packet.files as Array<{ path?: unknown }>).map((f) => f.path).filter((p): p is string => typeof p === 'string');
    return { ready: true, files };
  }
  const blockers = Array.isArray(packet?.blockers) ? (packet.blockers as unknown[]).filter((b): b is string => typeof b === 'string') : [];
  return { ready: false, lines: blockers.length > 0 ? blockers.map((b) => `blocker: ${b}`) : run.lines };
}

// ---------------------------------------------------------------------------
// The upgrade
// ---------------------------------------------------------------------------

/** A version that is not bundled here — the caller's input problem (HTTP 400), not a refusal. */
export function noSuchWeavedocVersion(version: string): Error {
  const err = new Error(`WeaveDoc ${version} is not bundled with this server.`);
  (err as NodeJS.ErrnoException).code = 'NO_METHODOLOGY_VERSION';
  return err;
}

function refused(
  reason: WeavedocUpgradeRefused['reason'],
  lines: string[],
  extra: Partial<WeavedocUpgradeRefused> = {},
): WeavedocUpgradeRefused {
  return { upgraded: false, reason, lines: lines.slice(0, MAX_LINES), ...extra };
}

/**
 * Move the project at `projectRoot` onto a bundled WeaveDoc (`version`, else
 * the newest) and, when its mine is schema 3, onto schema 4. The caller holds
 * the project's methodology lock and has checked that the project follows
 * WeaveDoc; `activity` is what is live in it.
 */
export async function runWeavedocUpgrade(
  projectRoot: string,
  version: string | undefined,
  activity: WeavedocUpgradeActivity,
): Promise<WeavedocUpgradeResult> {
  const from = await installedWeavedocRuntime(projectRoot);
  if (from === null) return refused('not-installed', ['.weavedoc/VERSION is missing or unreadable — this project carries no WeaveDoc runtime to upgrade']);

  const dirs = await bundledVersionDirs('weavedoc');
  const bundleDir = version === undefined ? dirs[0] : dirs.find((d) => path.basename(d) === version);
  if (bundleDir === undefined) {
    if (version !== undefined) throw noSuchWeavedocVersion(version);
    return refused('up-to-date', ['no WeaveDoc runtime is bundled with this server'], { from });
  }
  const to = path.basename(bundleDir);
  const schema = await mineSchema(projectRoot);
  if (schema !== null && schema < MIGRATES_FROM) {
    return refused(
      'needs-bridge',
      [`the mine is schema ${schema}: it reaches schema 3 only through the pinned bridge runtimes (v0.5.21 for v1, v0.6.14 for v2), which this server does not carry — the dashboard's migration banner lists the steps`],
      { from, to },
    );
  }
  const migrates = schema === MIGRATES_FROM;
  const order = compareBundleVersionsDesc(to, from);
  if (order > 0 || (order === 0 && !migrates)) {
    return refused('up-to-date', [`WeaveDoc ${from} is installed; ${to} is not newer`], { from, to });
  }

  const live: string[] = [];
  if (activity.turns > 0) live.push(`${activity.turns} turn(s) running`);
  if (activity.chainItems > 0) live.push(`${activity.chainItems} queued chain item(s)`);
  if (activity.runners > 0) live.push(`${activity.runners} script runner(s) running`);
  if (live.length > 0) return refused('busy', live, { from, to });

  // The repository, and where the project sits in it (git prints paths from the top).
  let top: string;
  let prefix: string;
  try {
    const git = createGit(projectRoot);
    top = (await git.revparse(['--show-toplevel'])).trim();
    prefix = (await git.revparse(['--show-prefix'])).trim();
  } catch (e) {
    return refused('not-a-repository', gitWords(e), { from, to });
  }
  let start: string;
  let startRef: string;
  try {
    start = await headOf(top);
    startRef = await branchOf(top);
  } catch (e) {
    return refused('no-commit', gitWords(e), { from, to });
  }

  const plan = await planSwap(projectRoot, bundleDir);
  let entries: StatusEntry[];
  try {
    entries = await statusEntries(top);
  } catch (e) {
    return refused('git', gitWords(e), { from, to });
  }
  const staged = entries.filter((e) => e.staged).map((e) => e.path);
  if (staged.length > 0) return refused('staged', staged, { from, to });
  const ownRel = (p: string): string | null => (p.startsWith(prefix) ? p.slice(prefix.length) : null);
  const dirty = entries.map((e) => e.path);
  const dirtyRuntime = dirty.filter((p) => {
    const rel = ownRel(p);
    return rel !== null && swapTouches(plan, rel);
  });
  if (dirtyRuntime.length > 0) return refused('dirty-runtime', dirtyRuntime, { from, to });

  // A schema-3 mine is asked first, with the bundled runtime: a blocker changes nothing.
  if (migrates) {
    const check = await checkMigration(bundleDir, projectRoot);
    if (!check.ready) return refused('migration', check.lines, { from, to });
    const writes = new Set(check.files.map((f) => f.replace(/\\/g, '/')));
    const dirtyMine = dirty.filter((p) => {
      const rel = ownRel(p);
      return rel !== null && writes.has(rel);
    });
    if (dirtyMine.length > 0) return refused('dirty-mine', dirtyMine, { from, to });
  }

  // 1. The runtime and the skills, as one commit (none when they are already this version).
  const commits: WeavedocUpgradeCommit[] = [];
  const swapped = async (): Promise<string[]> =>
    (await statusEntries(top)).map((e) => e.path).filter((p) => {
      const rel = ownRel(p);
      return rel !== null && swapTouches(plan, rel);
    });
  try {
    await swapRuntime(projectRoot, bundleDir, plan);
    const changed = await swapped();
    // A Conventional Commits subject: projects that check subjects in a commit-msg hook accept it.
    if (changed.length > 0) commits.push(await commitPaths(top, changed, `chore(weavedoc): upgrade WeaveDoc ${from} -> ${to} (runtime and skills)`));
  } catch (e) {
    const reason = isGitFailure(e) ? 'git' : 'files';
    try {
      await restorePaths(top, await swapped());
    } catch (r) {
      return refused(reason, [...gitWords(e), 'the old runtime could not be put back:', ...gitWords(r)], { from, to, rollback: 'failed', start });
    }
    return refused(reason, gitWords(e), { from, to });
  }
  if (!migrates) return { upgraded: true, from, to, migrated: false, commits };

  // 2. The move to schema 4 — structure only; its backup folder ignores itself.
  let run: RuntimeRun;
  let moved: string[];
  try {
    const before = new Set((await statusEntries(top)).map((e) => e.path));
    run = await runRuntime(bundleDir, projectRoot, ['migrate', 'v4', '--apply']);
    moved = (await statusEntries(top)).map((e) => e.path).filter((p) => !before.has(p));
  } catch (e) {
    // git status failed around the move: what it wrote is unknown, so nothing is put back by path.
    return rollBack(top, start, startRef, commits, [], refused('git', gitWords(e), { from, to }));
  }
  if (run.exitCode !== 0) {
    // A refusal (exit 2) writes nothing, so whatever changed meanwhile is someone else's and
    // stays; any other failure may have written part of the move — put back what it wrote.
    const written = run.exitCode === 2 ? [] : moved;
    return rollBack(top, start, startRef, commits, written, refused('migration', run.lines, { from, to }));
  }
  if (moved.length > 0) {
    try {
      commits.push(await commitPaths(top, moved, `chore(weavedoc): migrate v4 — the mine moves to schema 4, structure only (WeaveDoc ${to})`));
    } catch (e) {
      return rollBack(top, start, startRef, commits, moved, refused('git', gitWords(e), { from, to }));
    }
  }
  return { upgraded: true, from, to, migrated: true, commits };
}

export const __testing = { mineSchema, planSwap, swapTouches };
