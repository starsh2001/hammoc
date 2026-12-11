/**
 * Story 30.1 (Task 2.1): share-scope evaluator.
 *
 * Given a project slug and a set of project-relative POSIX paths, classify
 * each path as `shared` / `local` / `fullyIgnored` by whether git keeps it out
 * of the repository. Also derives the project-level Mode A / Mode B
 * classification by evaluating the virtual path `.claude/settings.json` (file
 * may not exist physically — both tests below are pattern tests, not stats).
 *
 * Source of truth: `git check-ignore` inside a git work tree; outside one,
 * `gitignoreFilter.loadGitignore` + `isIgnored` on the root `.gitignore`. No
 * direct `.gitignore` parsing. Inside a work tree a `shared` path also carries
 * the reason no `.gitignore` pattern can make it local (tracked / re-included),
 * when there is one.
 */

import path from 'path';
import fs from 'fs/promises';
import type { Ignore } from 'ignore';
import {
  HARNESS_ERRORS,
  type HarnessShareScopeResponse,
  type ShareScope,
  type ShareScopeSharedReason,
} from '@hammoc/shared';
import { projectService } from './projectService.js';
import { loadGitignore, isIgnored } from '../utils/gitignoreFilter.js';
import { resolveProjectGitignorePath } from '../utils/harnessPaths.js';
import { fileWatcherService } from './fileWatcherService.js';
import { createGit } from './gitService.js';

const CLAUDE_DIR = '.claude';
/**
 * Virtual path used for Mode A/B classification. The file may not exist on
 * disk — `isIgnored()` evaluates the pattern alone, so a brand-new project
 * with an empty `.claude/` still gets a deterministic mode verdict.
 */
const MODE_PROBE_PATH = `${CLAUDE_DIR}/settings.json`;
/**
 * Probe used to detect "directory itself ignored" patterns like `.claude/`
 * (which auto-propagates to descendants). When the directory itself is
 * matched, every leaf gets the `fullyIgnored` verdict.
 */
const FULL_IGNORE_PROBE_PATH = `${CLAUDE_DIR}/`;

export interface EvaluateShareScopeRequest {
  projectSlug: string;
  /** Project-relative POSIX paths. May include sibling files outside `.claude/` (e.g. `.mcp.json`). */
  relativePaths: string[];
}

class HarnessShareScopeService {
  /**
   * Evaluate share-scope for each path + the project-level mode in one
   * `.gitignore` load. Returns `cards: {}` if no paths were requested but
   * still computes `mode` (so a freshly mounted workbench can render the
   * banner before any file is asked about).
   */
  async evaluate(req: EvaluateShareScopeRequest): Promise<HarnessShareScopeResponse> {
    if (!req.projectSlug) {
      const err = new Error('projectSlug is required') as NodeJS.ErrnoException;
      err.code = HARNESS_ERRORS.HARNESS_ROOT_MISSING.code;
      throw err;
    }

    let projectRoot: string;
    try {
      projectRoot = await projectService.resolveOriginalPath(req.projectSlug);
    } catch (cause) {
      const wrapped = new Error(
        `Unable to resolve project root for "${req.projectSlug}": ${(cause as Error).message}`,
      ) as NodeJS.ErrnoException;
      wrapped.code = HARNESS_ERRORS.HARNESS_ROOT_MISSING.code;
      throw wrapped;
    }

    const posixPaths = req.relativePaths.map(toProjectRelativePath);
    const { ignored, sharedReason } = await resolveShareFacts(
      projectRoot,
      [MODE_PROBE_PATH, FULL_IGNORE_PROBE_PATH, ...posixPaths],
      posixPaths,
    );

    // Mode A/B verdict: probe `.claude/settings.json`. The file may be missing
    // — both git and the pattern test give the same verdict either way.
    const mode = ignored(MODE_PROBE_PATH) ? 'B' : 'A';

    // When `.claude/` itself is matched, the directory's children all become
    // `fullyIgnored` regardless of their own paths. We still evaluate each
    // requested path individually so callers can mix in sibling files
    // (e.g. `.mcp.json`) that escape the directory pattern.
    const claudeDirIgnored = ignored(FULL_IGNORE_PROBE_PATH);

    const cards: Record<string, ShareScope> = {};
    const sharedReasons: Record<string, ShareScopeSharedReason> = {};
    req.relativePaths.forEach((rel, i) => {
      cards[rel] = classifyPath(ignored, posixPaths[i], claudeDirIgnored);
      const reason = cards[rel] === 'shared' ? sharedReason(posixPaths[i]) : undefined;
      if (reason) sharedReasons[rel] = reason;
    });

    return Object.keys(sharedReasons).length > 0 ? { mode, cards, sharedReasons } : { mode, cards };
  }

  /**
   * Story 30.7 (Task D.3): append `pattern` to `<projectRoot>/.gitignore`,
   * creating the file if missing. Idempotent: when the trimmed pattern
   * already appears as a non-comment line, the method returns
   * `{ appended: false }` without writing. Used by the client's
   * `SecretOnSharedDialog → Move to local` flow when the sibling pre-check
   * detects that `**\/.claude/**\/*.local.*` is missing.
   *
   * The target file sits outside the `.claude/` whitelist that
   * `harnessService.write` clamps to, so the method (a) resolves the
   * canonical path via `resolveProjectGitignorePath` (a defense-in-depth
   * helper that rejects traversal-bearing slugs) and (b) registers the
   * write with `fileWatcherService.noteLocalWrite` directly so the chokidar
   * watcher does not surface our own change as an external edit.
   */
  async appendGitignorePattern(
    projectSlug: string,
    pattern: string,
  ): Promise<{ success: true; appended: boolean }> {
    const trimmedPattern = pattern.trim();
    if (trimmedPattern.length === 0) {
      const err = new Error('pattern must be a non-empty string') as NodeJS.ErrnoException;
      err.code = HARNESS_ERRORS.HARNESS_PARSE_ERROR.code;
      throw err;
    }
    const { absolutePath } = await resolveProjectGitignorePath(projectSlug);

    let existing = '';
    try {
      existing = await fs.readFile(absolutePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
      // File missing → create it with just the pattern below.
    }
    // Idempotency check: scan non-comment, non-blank lines for an exact
    // match. Comments (lines starting with `#`) are skipped because
    // `# **/.claude/**/*.local.*` is not the same as the live pattern.
    const alreadyPresent = existing
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'))
      .some((l) => l === trimmedPattern);
    if (alreadyPresent) {
      return { success: true, appended: false };
    }

    const sep = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
    const next = `${existing}${sep}${trimmedPattern}\n`;
    try {
      await fs.writeFile(absolutePath, next, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EACCES') {
        const denied = new Error('permission denied on .gitignore') as NodeJS.ErrnoException;
        denied.code = HARNESS_ERRORS.HARNESS_FORBIDDEN.code;
        throw denied;
      }
      const wrapped = new Error('failed to write .gitignore') as NodeJS.ErrnoException;
      wrapped.code = HARNESS_ERRORS.HARNESS_WRITE_ERROR.code;
      throw wrapped;
    }
    fileWatcherService.noteLocalWrite(absolutePath);
    return { success: true, appended: true };
  }
}

/**
 * A requested path as the project-relative POSIX path both deciders take, or
 * `HARNESS_PATH_DENIED` (403, like every other harness route) when it is not
 * one. A path outside the project made `git check-ignore` fail ("outside
 * repository"), the fallback's `ignore` matcher then threw a `RangeError` on
 * it and the whole request — the valid paths with it — ended as a 500 "write
 * error" (RU-11.3 v2 verify11 #33).
 */
function toProjectRelativePath(rel: string): string {
  const posix = rel.replace(/\\/g, '/');
  const normalized = path.posix.normalize(posix);
  const escapes =
    posix.includes('\0') ||
    path.posix.isAbsolute(posix) ||
    /^[A-Za-z]:/.test(posix) ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../');
  if (escapes) {
    const err = new Error(`not a project-relative path: ${JSON.stringify(rel)}`) as NodeJS.ErrnoException;
    err.code = HARNESS_ERRORS.HARNESS_PATH_DENIED.code;
    throw err;
  }
  return normalized;
}

interface ShareFacts {
  /** "Is this path kept out of git?" */
  ignored: (posixPath: string) => boolean;
  /** Why a not-ignored path stays shared whatever pattern is added, when git says so. */
  sharedReason: (posixPath: string) => ShareScopeSharedReason | undefined;
}

/**
 * The git facts for one evaluation. Inside a git work tree git itself answers
 * (`git check-ignore`): it skips files git already tracks and honours nested
 * `.gitignore` files (including `!` re-includes), `.git/info/exclude` and the
 * global excludes — the root `.gitignore` patterns alone called a tracked
 * `.mcp.json` `local` and let plaintext secrets through the shared-file guard
 * (RU-10.2.1 #7). Outside a repository (or without git) the root `.gitignore`
 * patterns are the only signal there is, and there is no reason to give.
 *
 * Once git decides, "shared" no longer means "the pattern is missing": a
 * tracked file, or one a nested `!` rule re-includes, stays shared after the
 * workbench appends its pattern, and the "move to local" flow looped on that
 * advice (RU-10.2.1 신규-A). `check-ignore -v` names the rule that decided each
 * path (a `!` rule for a re-include) and `ls-files` names the tracked ones, so
 * callers can tell those apart from a plain missing pattern.
 */
async function resolveShareFacts(
  projectRoot: string,
  posixPaths: string[],
  cardPaths: string[],
): Promise<ShareFacts> {
  // The Git service's runtime: the operator's own git setup (global excludes through
  // GIT_CONFIG_GLOBAL and the like) answers here exactly as it does for that service.
  const git = createGit(projectRoot, { config: ['core.quotePath=false'] });
  let verbose: string;
  try {
    // Exit code 1 ("nothing ignored") comes with an empty stderr, which
    // simple-git does not treat as a failure; "not a git repository" does fail.
    verbose = await git.raw(['check-ignore', '-v', '--', ...posixPaths]);
  } catch {
    const matcher: Ignore = await loadGitignore(projectRoot);
    return { ignored: (p) => isIgnored(matcher, p), sharedReason: () => undefined };
  }

  // Row format: `<source>:<line>:<pattern>\t<path>`. The source may carry a
  // drive colon (global excludes), so the line number anchors the split.
  const ignoredSet = new Set<string>();
  const negated = new Map<string, ShareScopeSharedReason>();
  for (const row of verbose.split(/\r?\n/)) {
    const tab = row.lastIndexOf('\t');
    if (tab < 0) continue;
    const m = /^(.*?):(\d+):(.*)$/.exec(row.slice(0, tab));
    if (!m) continue;
    const [, source, line, pattern] = m;
    const target = normalizeGitPath(row.slice(tab + 1));
    if (!pattern.startsWith('!')) {
      ignoredSet.add(target);
    } else if (isWorkTreeGitignore(source)) {
      // A `!` rule in `.git/info/exclude` or the global excludes only decides
      // when no `.gitignore` matched at all — the project pattern still helps.
      negated.set(target, { kind: 'negated', source, line: Number(line), pattern });
    }
  }
  const ignored = (p: string) => ignoredSet.has(normalizeGitPath(p));

  const tracked = new Set<string>();
  const candidates = cardPaths.filter((p) => !ignored(p));
  if (candidates.length > 0) {
    try {
      const out = await git.raw(['--literal-pathspecs', 'ls-files', '-z', '--', ...candidates]);
      for (const p of out.split('\0')) if (p) tracked.add(normalizeGitPath(p));
    } catch {
      // No reason beats a wrong one — the verdict itself stands.
    }
  }

  return {
    ignored,
    sharedReason: (p) => {
      const key = normalizeGitPath(p);
      return tracked.has(key) ? { kind: 'tracked' } : negated.get(key);
    },
  };
}

function normalizeGitPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/$/, '');
}

/** A `.gitignore` inside the work tree — git reports those repository-relative. */
function isWorkTreeGitignore(source: string): boolean {
  return (
    path.posix.basename(source.replace(/\\/g, '/')) === '.gitignore' &&
    !path.isAbsolute(source) &&
    !/^[A-Za-z]:/.test(source) &&
    !source.startsWith('~')
  );
}

function classifyPath(
  ignored: (posixPath: string) => boolean,
  posix: string,
  claudeDirIgnored: boolean,
): ShareScope {
  const fileIgnored = ignored(posix);

  if (!fileIgnored) {
    return 'shared';
  }

  // The path is ignored. If `.claude/` itself is the source of the rule, treat
  // the verdict as the project-wide `fullyIgnored` state so Mode B projects
  // get a coherent badge across every harness file.
  if (claudeDirIgnored && isUnderClaudeDir(posix)) {
    return 'fullyIgnored';
  }

  return 'local';
}

function isUnderClaudeDir(posixPath: string): boolean {
  return posixPath === CLAUDE_DIR || posixPath.startsWith(`${CLAUDE_DIR}/`);
}

export const harnessShareScopeService = new HarnessShareScopeService();

// Re-export so consumers (e.g. the .gitignore append fallback in Task 6.4)
// can also resolve the standard project-root path the matcher was built from.
export async function getProjectRootForShareScope(projectSlug: string): Promise<string> {
  const root = await projectService.resolveOriginalPath(projectSlug);
  return path.resolve(root);
}
