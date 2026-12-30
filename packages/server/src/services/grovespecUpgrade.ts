/**
 * Story BS-52 — move a project onto a newer bundled GroveSpec.
 *
 * GroveSpec's own upgrade notes (README v1.0.0, "Migration") are the procedure:
 * finish, with the runtime that wrote it, anything of the old model still in
 * flight; put the new runtime in place; then, between steps, run
 * `grovespec migrate changelog`, `issues`, `packages` and `specs`, committing each
 * on its own — `packages` stamps config `version: 2`, `specs` renames the nodes
 * TASK-N → SPEC-N (Story BS-59). This module runs exactly that
 * and nothing else. The records are moved by GroveSpec's `migrate`, never edited
 * here, and the runtime that runs is the bundled one, never the project's copy
 * (a project's executable files are not trusted code — the readers' rule).
 *
 * The runtime swap is committed first, then each migration that moved anything.
 * A migration the runtime refuses (work in flight, an uncommitted record file, a
 * seal awaiting its decision) writes nothing; the commits made so far are then
 * undone with `git reset --keep`, which keeps every unrelated uncommitted change,
 * so the project is back on the runtime that can finish the work in flight.
 *
 * Light on purpose: the status reader imports the offer from here, so this module
 * reaches no session or runner state — the caller passes what is live.
 */

import fs from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import {
  GROVESPEC_UPGRADE_MIGRATIONS,
  type GrovespecUpgradeCommit,
  type GrovespecUpgradeMigration,
  type GrovespecUpgradeOffer,
  type GrovespecUpgradeRefused,
  type GrovespecUpgradeResult,
} from '@hammoc/shared';
import { bundledVersionDirs, compareBundleVersionsDesc, grovespecBundleFormat } from '../utils/bundledMethodology.js';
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
 * The `.grovespec/` entries a GroveSpec bundle owns. Every release so far ships
 * these (uninstall's runtime list plus the attribute file the runtime carries
 * for itself); the target bundle's own listing joins them at run time.
 * config.yaml, the gate records and the legacy ledgers are the project's and
 * are never touched.
 */
const RUNTIME_ENTRIES = ['.gitattributes', 'VERSION', 'bin', 'schema', 'templates'];
/** The attribution files: replaced where the project keeps them, never added where it left them out. */
const NOTICE_ENTRIES = ['LICENSE', 'NOTICE', 'TRADEMARK.md'];
/**
 * Never replaced. `.gitignore` follows GroveSpec's own rule — init's runtime step
 * recreates it from templates/gitignore when it is missing, never over an
 * existing one — and npm drops it from Hammoc's package, so a bundle may not
 * carry it at all (deleting the project's copy would let a stack-wide `bin/` or
 * `*.log` swallow the runtime and the review logs again).
 */
const KEPT_ENTRIES = new Set(['config.yaml', '.gitignore']);
const SKILL_HOSTS = ['.claude', '.agents'] as const;
const SKILL_PREFIX = 'grovespec-';
/** A migration reads every Task once; minutes would mean something is wrong. */
const MIGRATE_TIMEOUT_MS = 120_000;
/** Lines of a refusal kept for the answer. */
const MAX_LINES = 200;
/** `grovespec migrate` exits 2 when it refuses — and then it has written nothing. */
const MIGRATE_REFUSED = 2;
/**
 * The refusal every migrate step shares when files it moves hold uncommitted changes —
 * the move must be a commit of its own. Nothing of the old model is in flight then:
 * committing or setting those files aside is the whole answer, not finishing work.
 */
const UNCOMMITTED_REFUSAL = /^uncommitted changes .+ — commit or set them aside first\b/;
/**
 * GroveSpec's migrate ends a move with the subject to commit it under — after
 * `packages` followed by ` — then grovespec migrate specs`, the step that runs here next.
 */
const COMMIT_ADVICE = /^commit (?:them|it) as one change, apart from any step: (.+?)(?: — then .*)?$/m;

/** What is live in the project right now — the caller reads it (sessions, chain, runners). */
export interface GrovespecUpgradeActivity {
  turns: number;
  chainItems: number;
  runners: number;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** The project's `.grovespec/VERSION`; null when it is absent or cannot be read. */
export async function installedGrovespecRuntime(projectRoot: string): Promise<string | null> {
  try {
    const v = (await fs.readFile(path.join(projectRoot, '.grovespec', 'VERSION'), 'utf-8')).trim();
    return v === '' ? null : v;
  } catch {
    return null;
  }
}

/**
 * The format a project declares — config `version:` (first top-level line); '1' without one.
 * null without a config: setup never ran, so there are no records to move (GroveSpec's
 * `migrate specs` refuses such a project; its init writes the new format itself).
 */
async function declaredFormat(projectRoot: string): Promise<string | null> {
  let text: string;
  try {
    text = await fs.readFile(path.join(projectRoot, '.grovespec', 'config.yaml'), 'utf-8');
  } catch (e) {
    // Unreadable is not absent: the migrations then run, and GroveSpec says what it finds.
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : '1';
  }
  const line = text.replace(/^\uFEFF/, '').split(/\r?\n/).find((l) => /^version[ \t]*:/.test(l));
  if (line === undefined) return '1';
  return line.replace(/^version[ \t]*:/, '').replace(/[ \t]#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2') || '1';
}

/**
 * The newer bundled GroveSpec a project could move onto, or undefined (nothing
 * installed, nothing newer, nothing bundled). `migrates` = the move crosses a
 * format, so the records are migrated too (a project without a config has none).
 */
export async function grovespecUpgradeOffer(projectRoot: string): Promise<GrovespecUpgradeOffer | undefined> {
  const from = await installedGrovespecRuntime(projectRoot);
  if (from === null) return undefined;
  const newest = (await bundledVersionDirs('grovespec'))[0];
  if (newest === undefined) return undefined;
  const to = path.basename(newest);
  if (compareBundleVersionsDesc(to, from) >= 0) return undefined;
  const declared = await declaredFormat(projectRoot);
  return { from, to, migrates: declared !== null && (await grovespecBundleFormat(newest)) !== declared };
}

// ---------------------------------------------------------------------------
// The runtime swap
// ---------------------------------------------------------------------------

/** What the swap replaces, project-relative: the runtime entries, and the GroveSpec skill folders of each host. */
interface SwapPlan {
  runtimeEntries: string[];
  /** Hosts whose skill folders are replaced — those that carry GroveSpec skills now (both when neither does). */
  hosts: string[];
}

async function planSwap(projectRoot: string, bundleDir: string): Promise<SwapPlan> {
  let bundled: string[] = [];
  try {
    bundled = await fs.readdir(path.join(bundleDir, '.grovespec'));
  } catch {
    // An unreadable bundle fails the copy below, which says so.
  }
  let own: string[] = [];
  try {
    own = await fs.readdir(path.join(projectRoot, '.grovespec'));
  } catch {
    // No .grovespec/ to read: the notice files are then absent too.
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
  if (plan.runtimeEntries.some((e) => p === `.grovespec/${e}` || p.startsWith(`.grovespec/${e}/`))) return true;
  return plan.hosts.some((h) => p.startsWith(`${h}/skills/${SKILL_PREFIX}`));
}

async function swapRuntime(projectRoot: string, bundleDir: string, plan: SwapPlan): Promise<void> {
  for (const entry of plan.runtimeEntries) {
    await fs.rm(path.join(projectRoot, '.grovespec', entry), { recursive: true, force: true });
  }
  for (const host of plan.hosts) {
    const skills = path.join(projectRoot, host, 'skills');
    for (const name of await dirNames(skills, (n) => n.startsWith(SKILL_PREFIX))) {
      await fs.rm(path.join(skills, name), { recursive: true, force: true });
    }
  }
  for (const entry of await fs.readdir(path.join(bundleDir, '.grovespec'), { withFileTypes: true })) {
    if (!plan.runtimeEntries.includes(entry.name)) continue;
    const from = path.join(bundleDir, '.grovespec', entry.name);
    const to = path.join(projectRoot, '.grovespec', entry.name);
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
// The upgrade
// ---------------------------------------------------------------------------

/** A version that is not bundled here — the caller's input problem (HTTP 400), not a refusal. */
export function noSuchGrovespecVersion(version: string): Error {
  const err = new Error(`GroveSpec ${version} is not bundled with this server.`);
  (err as NodeJS.ErrnoException).code = 'NO_METHODOLOGY_VERSION';
  return err;
}

function refused(
  reason: GrovespecUpgradeRefused['reason'],
  lines: string[],
  extra: Partial<GrovespecUpgradeRefused> = {},
): GrovespecUpgradeRefused {
  return { upgraded: false, reason, lines: lines.slice(0, MAX_LINES), ...extra };
}

/**
 * Move the project at `projectRoot` onto a newer bundled GroveSpec (`version`,
 * else the newest). The caller holds the project's methodology lock and has
 * checked that the project follows GroveSpec; `activity` is what is live in it.
 */
export async function runGrovespecUpgrade(
  projectRoot: string,
  version: string | undefined,
  activity: GrovespecUpgradeActivity,
): Promise<GrovespecUpgradeResult> {
  const from = await installedGrovespecRuntime(projectRoot);
  if (from === null) return refused('not-installed', ['.grovespec/VERSION is missing or unreadable — this project carries no GroveSpec runtime to upgrade']);

  const dirs = await bundledVersionDirs('grovespec');
  const bundleDir = version === undefined ? dirs[0] : dirs.find((d) => path.basename(d) === version);
  if (bundleDir === undefined) {
    if (version !== undefined) throw noSuchGrovespecVersion(version);
    return refused('up-to-date', ['no GroveSpec runtime is bundled with this server'], { from });
  }
  const to = path.basename(bundleDir);
  if (compareBundleVersionsDesc(to, from) >= 0) {
    return refused('up-to-date', [`GroveSpec ${from} is installed; ${to} is not newer`], { from, to });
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
  const dirtyRuntime = entries.map((e) => e.path).filter((p) => {
    const rel = ownRel(p);
    return rel !== null && swapTouches(plan, rel);
  });
  if (dirtyRuntime.length > 0) return refused('dirty-runtime', dirtyRuntime, { from, to });

  // 1. The runtime and the skills, as one commit.
  const commits: GrovespecUpgradeCommit[] = [];
  const swapped = async (): Promise<string[]> =>
    (await statusEntries(top)).map((e) => e.path).filter((p) => {
      const rel = ownRel(p);
      return rel !== null && swapTouches(plan, rel);
    });
  try {
    await swapRuntime(projectRoot, bundleDir, plan);
    // A Conventional Commits subject: projects that check subjects in a commit-msg hook accept it.
    commits.push(await commitPaths(top, await swapped(), `chore(grovespec): upgrade GroveSpec ${from} -> ${to} (runtime and skills)`));
  } catch (e) {
    const reason = isGitFailure(e) ? 'git' : 'files';
    try {
      await restorePaths(top, await swapped());
    } catch (r) {
      return refused(reason, [...gitWords(e), 'the old runtime could not be put back:', ...gitWords(r)], { from, to, rollback: 'failed', start });
    }
    return refused(reason, gitWords(e), { from, to });
  }

  // 2. The migrations, when the move crosses a format — a project without a config has no records to move.
  const declared = await declaredFormat(projectRoot);
  if (declared !== null && (await grovespecBundleFormat(bundleDir)) !== declared) {
    const cli = path.join(bundleDir, '.grovespec', 'bin', 'grovespec.mjs');
    for (const step of GROVESPEC_UPGRADE_MIGRATIONS) {
      let run: Awaited<ReturnType<typeof runMigrate>>;
      let moved: string[];
      try {
        const before = new Set((await statusEntries(top)).map((e) => e.path));
        run = await runMigrate(cli, projectRoot, step);
        moved = (await statusEntries(top)).map((e) => e.path).filter((p) => !before.has(p));
      } catch (e) {
        // git status failed around the step: what it wrote is unknown, so nothing is put back by path.
        return rollBack(top, start, startRef, commits, [], refused('git', gitWords(e), { step, from, to }));
      }
      if (!run.ok) {
        // A refusal (exit 2) writes nothing, so whatever changed meanwhile is someone
        // else's and stays; any other failure may have written part of its move.
        const written = run.exitCode === MIGRATE_REFUSED ? [] : moved;
        const reason =
          run.exitCode === MIGRATE_REFUSED && run.lines.some((l) => UNCOMMITTED_REFUSAL.test(l)) ? 'dirty-records' : 'migration';
        return rollBack(top, start, startRef, commits, written, refused(reason, run.lines, { step, from, to }));
      }
      if (moved.length === 0) continue; // nothing to move
      try {
        const subject = COMMIT_ADVICE.exec(run.lines.join('\n'))?.[1].trim() ?? `migrate: ${step} (GroveSpec ${to})`;
        commits.push(await commitPaths(top, moved, subject));
      } catch (e) {
        return rollBack(top, start, startRef, commits, moved, refused('git', gitWords(e), { step, from, to }));
      }
    }
  }

  return { upgraded: true, from, to, commits };
}

async function runMigrate(
  cli: string,
  cwd: string,
  step: GrovespecUpgradeMigration,
): Promise<{ ok: boolean; lines: string[]; exitCode?: number }> {
  const lines = (out: string | undefined): string[] =>
    (out ?? '').split(/\r?\n/).map((l) => l.trimEnd()).filter((l, i, all) => l !== '' || i < all.length - 1);
  try {
    const { stdout } = await execFileAsync(process.execPath, [cli, 'migrate', step], {
      cwd,
      timeout: MIGRATE_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, lines: lines(stdout) };
  } catch (e) {
    const { stdout, stderr, killed, code } = e as { stdout?: string; stderr?: string; killed?: boolean; code?: unknown };
    const said = [...lines(stdout), ...lines(stderr)].filter((l) => l !== '');
    if (killed) said.push(`grovespec migrate ${step} gave no answer within ${MIGRATE_TIMEOUT_MS / 1000} s`);
    return {
      ok: false,
      lines: said.length > 0 ? said : [e instanceof Error ? e.message : String(e)],
      ...(typeof code === 'number' && !killed && { exitCode: code }),
    };
  }
}

export const __testing = { declaredFormat, statusEntries, planSwap, swapTouches };
