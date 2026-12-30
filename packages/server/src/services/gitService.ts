/**
 * Git Service
 * Wraps simple-git to provide Git read and write operations for projects.
 * [Source: Story 16.1 - Task 3, Story 16.2 - Task 2]
 */

import { promises as fs } from 'fs';
import path from 'path';
import { simpleGit, GitConstructError, type SimpleGit, type SimpleGitOptions } from 'simple-git';
import { parseEnv } from '@simple-git/argv-parser';
import type {
  GitStatusResponse,
  GitLogResponse,
  GitBranchesResponse,
  GitDiffResponse,
  GitFileStatus,
} from '@hammoc/shared';
import { FILE_SYSTEM_ERRORS } from '@hammoc/shared';
import { isBinaryFile, MAX_FILE_SIZE } from '../utils/pathUtils.js';

type UnsafeFlag = keyof NonNullable<SimpleGitOptions['unsafe']>;

/**
 * Inherited variables that only drive an interactive program (credential prompt, editor,
 * pager). A server-side git can never show one to the user — a GUI askpass would sit on the
 * server's desktop and hold the request open — so they are not passed on.
 */
const INTERACTIVE_ENV_KEYS = new Set([
  'git_askpass', 'ssh_askpass', 'editor', 'visual', 'git_editor', 'git_sequence_editor', 'pager',
  'git_pager',
]);

/**
 * Push/pull give up after this long without any output from git. Prompts are switched off,
 * so this only catches what still waits on something nobody can answer (an SSH host-key
 * question on the server console); `--progress` keeps a live transfer producing output.
 */
const NETWORK_STALL_TIMEOUT_MS = 5 * 60_000;

/**
 * Environment and simple-git options every Git command runs with: no prompt of any kind
 * (a credential failure comes back at once as an auth error), and no optional index lock —
 * the 30-second status poll must not hold `.git/index.lock` against a stage/commit or an
 * agent's own git command.
 */
function gitRuntime(): {
  env: Record<string, string>;
  unsafe: NonNullable<SimpleGitOptions['unsafe']>;
  allowEnvironment: string[];
} {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (INTERACTIVE_ENV_KEYS.has(key.toLowerCase())) continue;
    env[key] = value;
  }
  // simple-git checks an explicit environment against its unsafe list (variables such as
  // GIT_SSH_COMMAND, and config keys injected through GIT_CONFIG_KEY_<n>). What is left here
  // is the operator's own git setup, inherited exactly as before the environment was made
  // explicit — so whatever simple-git's own check finds in it is allowed, nothing more.
  const unsafe: NonNullable<SimpleGitOptions['unsafe']> = {};
  for (const { category } of parseEnv(env).vulnerabilities) unsafe[category as UnsafeFlag] = true;
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';
  env.GIT_OPTIONAL_LOCKS = '0';
  // simple-git 4 also guards the variables themselves (every GIT_*, EDITOR, PAGER, PREFIX…):
  // one passed explicitly is refused unless listed here, one inherited without `.env()` is
  // dropped. Every key of this environment is meant to reach git, so all are listed — the
  // unsafe check above still decides what they may do.
  return { env, unsafe, allowEnvironment: Object.keys(env) };
}

/**
 * A simple-git instance with the runtime above. Every server-side git call goes through it,
 * so the operator's git setup reaches each one the same way.
 */
export function createGit(baseDir: string, options: Partial<SimpleGitOptions> = {}): SimpleGit {
  const { env, unsafe, allowEnvironment } = gitRuntime();
  return simpleGit({ baseDir, unsafe, allowEnvironment, ...options }).env(env);
}

/**
 * simple-git only treats a command as failed when it exits non-zero AND wrote to stderr.
 * Commands that change the repository are judged by exit code alone: a pull that stops on
 * a merge conflict after an earlier fetch reports it on stdout only, and a hook that fails
 * without output writes nothing at all — both would otherwise read as success.
 */
const failOnExitCode: SimpleGitOptions['errors'] = (error, result) => {
  if (error || !result.exitCode) return error;
  const output = Buffer.concat([...result.stdOut, ...result.stdErr]);
  return output.length > 0 ? output : Buffer.from(`git exited with code ${result.exitCode}`);
};

/**
 * A simple-git instance for commands that change the repository, outside the Git panel's
 * routes (Story BS-52's upgrade commits and rollback): the runtime above, judged by exit code.
 */
export function createWriteGit(baseDir: string): SimpleGit {
  return createGit(baseDir, { errors: failOnExitCode });
}

/** Longest git output passed on to the client with a failure. */
const MAX_FAILURE_DETAILS = 4096;

/** `<scheme>://<userinfo>@` — credentials written into a remote URL. */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;

/**
 * What git said when it refused, fit to show a person: progress lines redrawn with carriage
 * returns keep only their final state (otherwise they fill the length cap before the reason),
 * credentials in a URL are masked, and the text is cut to a readable length.
 */
function failureDetails(output: string): string {
  const text = output
    .split('\n')
    .map((line) => {
      const states = line.split('\r').filter((part) => part.trim() !== '');
      return states.length > 0 ? states[states.length - 1].trimEnd() : '';
    })
    .join('\n')
    .replace(URL_USERINFO, '$1***@')
    .trim();
  return text.length > MAX_FAILURE_DETAILS ? `${text.slice(0, MAX_FAILURE_DETAILS)}…` : text;
}

/** Pins a file argument as a literal path — no option parsing, no `:(top)`/`:!` magic. */
function literalPath(file: string): string {
  return `:(literal)${file}`;
}

/** Whether an error already carries the classification the routes answer with (see GitService.git). */
function isMissingDirectory(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code;
}

class GitService {
  /**
   * simple-git refuses to build an instance over a folder that does not exist (its only
   * construct-time error). A project whose folder is gone — a relocation still cleaning up,
   * an old slug — is the project's state, not a git failure: git never ran. It carries the
   * file-system code the routes answer with 404, and wrapError passes it through unchanged.
   */
  private git(baseDir: string, options: Partial<SimpleGitOptions> = {}): SimpleGit {
    try {
      return createGit(baseDir, options);
    } catch (error) {
      if (!(error instanceof GitConstructError)) throw error;
      const missing = new Error('Project folder does not exist') as NodeJS.ErrnoException;
      missing.code = FILE_SYSTEM_ERRORS.DIRECTORY_NOT_FOUND.code;
      throw missing;
    }
  }

  /** A Git instance for commands that change the repository: any non-zero exit is a failure. */
  private writeGit(baseDir: string, options: Partial<SimpleGitOptions> = {}): SimpleGit {
    return this.git(baseDir, { errors: failOnExitCode, ...options });
  }

  /**
   * Status paths are relative to the repository root, also when the project is a subfolder
   * of a larger repository. Commands that take those paths back (stage, unstage, diff) run
   * from the root so a path means the same file in both directions.
   */
  private async repoRoot(projectPath: string): Promise<string> {
    return (await this.git(projectPath).revparse(['--show-toplevel'])).trim();
  }

  /** Staged-rename sources of the given (new) paths, from the index's rename detection. */
  private async renameSources(git: SimpleGit, files: string[]): Promise<Map<string, string>> {
    const wanted = new Set(files);
    const sources = new Map<string, string>();
    for (const f of (await git.status()).files) {
      if (f.index === 'R' && f.from && wanted.has(f.path)) sources.set(f.path, f.from);
    }
    return sources;
  }

  /** Byte size of a blob (`HEAD:<path>`, `:<path>`) without reading it; 0 when that side has no blob. */
  private async blobSize(git: SimpleGit, ref: string): Promise<number> {
    try {
      return Number((await git.catFile(['-s', ref])).trim()) || 0;
    } catch {
      return 0;
    }
  }

  private isGitNotInstalled(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    // Only the spawn of the git binary itself failing. "not found" alone also appears in
    // a remote's "Repository not found" and a hook's "command not found".
    return /\bspawn\b.*\benoent\b/i.test(error.message);
  }

  private isAuthError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const msg = error.message.toLowerCase();
    return (
      msg.includes('could not read username') ||
      msg.includes('could not read password') ||
      msg.includes('authentication failed') ||
      // SSH's "Permission denied (publickey)." and a forge's "Permission to x denied to y" —
      // not a local file's "...: Permission denied" (a locked file on checkout).
      msg.includes('permission denied (') ||
      /permission to .* denied/.test(msg) ||
      msg.includes('could not read from remote repository') ||
      msg.includes('invalid credentials') ||
      msg.includes('unauthorized') ||
      msg.includes('terminal prompts disabled') ||
      msg.includes('support for password authentication was removed')
    );
  }

  private wrapError(operation: string, error: unknown): Error {
    // Classified before git ran (see git()); wrapping it would turn it back into a git failure.
    if (isMissingDirectory(error)) return error as Error;
    if (this.isGitNotInstalled(error)) {
      const e = new Error('Git is not installed');
      (e as NodeJS.ErrnoException).code = 'GIT_NOT_INSTALLED';
      return e;
    }
    if (this.isAuthError(error)) {
      const e = new Error('Git authentication failed');
      (e as NodeJS.ErrnoException).code = 'GIT_AUTH_FAILED';
      return e;
    }
    const message = error instanceof Error ? error.message : String(error);
    const wrapped: Error & { details?: string } = new Error(`Git ${operation} failed: ${message}`);
    if (error instanceof Error) {
      wrapped.stack = error.stack;
    }
    // Git's own reason (a hook's output, a push rejection, a missing author), for the
    // client and the log next to the translated message.
    const details = failureDetails(message);
    if (details) wrapped.details = details;
    return wrapped;
  }

  /**
   * Story BS-29: repository check only — same `checkIsRepo` criterion as
   * `getStatus().initialized` (parent repositories count) without running
   * `git status`. Git not installed answers false; other failures throw.
   */
  async isRepository(projectPath: string): Promise<boolean> {
    try {
      return await this.git(projectPath).checkIsRepo();
    } catch (error) {
      if (this.isGitNotInstalled(error)) return false;
      throw this.wrapError('status', error);
    }
  }

  /**
   * Story 61.7: the not-installed / not-a-repository judgment `getStatus` answers with,
   * shared with the Git read MCP tools so they tell those cases apart the same way the
   * Git tab does. Other failures throw (wrapped as a status failure).
   */
  async probeRepository(projectPath: string): Promise<{ gitInstalled: boolean; initialized: boolean }> {
    try {
      const isRepo = await this.git(projectPath).checkIsRepo();
      return { gitInstalled: true, initialized: isRepo };
    } catch (error) {
      if (this.isGitNotInstalled(error)) {
        return { gitInstalled: false, initialized: false };
      }
      throw this.wrapError('status', error);
    }
  }

  async getStatus(projectPath: string): Promise<GitStatusResponse> {
    const git = this.git(projectPath);

    const probe = await this.probeRepository(projectPath);
    if (!probe.initialized) {
      return { initialized: false, gitInstalled: probe.gitInstalled };
    }

    try {
      const status = await git.status();

      // Map staged files from status.files where index indicates staging
      const staged: GitFileStatus[] = status.files
        .filter((f) => f.index !== ' ' && f.index !== '?')
        .map((f) => ({ path: f.path, index: f.index, working_dir: f.working_dir }));

      // Map unstaged files (modified or deleted in working directory, not untracked)
      const unstaged: GitFileStatus[] = status.files
        .filter((f) => f.working_dir !== ' ' && f.working_dir !== '?' && f.working_dir !== '')
        .map((f) => ({ path: f.path, index: f.index, working_dir: f.working_dir }));

      return {
        initialized: true,
        branch: status.current || undefined,
        ahead: status.ahead,
        behind: status.behind,
        staged,
        unstaged,
        untracked: status.not_added,
      };
    } catch (error) {
      throw this.wrapError('status', error);
    }
  }

  async getLog(projectPath: string, limit = 20, offset = 0): Promise<GitLogResponse> {
    const git = this.git(projectPath);

    try {
      const isRepo = await git.checkIsRepo();
      if (!isRepo) {
        return { commits: [] };
      }

      const logOptions: Record<string, unknown> = { maxCount: limit };
      if (offset > 0) {
        logOptions['--skip'] = offset;
      }

      const log = await git.log(logOptions);

      const commits = log.all.map((entry) => ({
        hash: entry.hash,
        message: entry.message,
        author: entry.author_name,
        date: entry.date,
      }));

      return { commits };
    } catch (error) {
      // git log exits with non-zero on repos with no commits yet — treat as empty
      const msg = error instanceof Error ? error.message : String(error);
      if (/does not have any commits yet|bad default revision|unknown revision/i.test(msg)) {
        return { commits: [] };
      }
      throw this.wrapError('log', error);
    }
  }

  async getBranches(projectPath: string): Promise<GitBranchesResponse> {
    const git = this.git(projectPath);

    try {
      const isRepo = await git.checkIsRepo();
      if (!isRepo) {
        return { current: '', local: [], remote: [] };
      }

      const localBranches = await git.branchLocal();
      const remoteBranches = await git.branch(['-r']);

      return {
        current: localBranches.current,
        local: localBranches.all,
        remote: remoteBranches.all,
      };
    } catch (error) {
      throw this.wrapError('branches', error);
    }
  }

  async getDiff(projectPath: string, file: string, staged = false): Promise<GitDiffResponse> {
    try {
      const isRepo = await this.git(projectPath).checkIsRepo();
      if (!isRepo) {
        return { initialized: false };
      }

      const root = await this.repoRoot(projectPath);
      const git = this.git(root);
      const absolutePath = path.join(root, file);

      // Staged view: compare HEAD blob (before) against index blob (after).
      // Unstaged view: compare index blob (before) against working copy (after).
      // A staged rename's HEAD side lives under its old path.
      const beforeRef = staged
        ? `HEAD:${(await this.renameSources(git, [file])).get(file) ?? file}`
        : `:${file}`;
      const afterRef = `:${file}`;

      // Measure both sides before anything reads them (RU-12.1.2 v2 #9): a side over the
      // file viewer's limit is neither diffed nor read, and the panel shows a notice instead.
      const sizes = await Promise.all([
        this.blobSize(git, beforeRef),
        staged ? this.blobSize(git, afterRef) : fs.stat(absolutePath).then((s) => s.size, () => 0),
      ]);
      if (sizes.some((size) => size > MAX_FILE_SIZE)) {
        let isBinary = false;
        try {
          isBinary = await isBinaryFile(absolutePath);
        } catch {
          // Working copy missing (deleted file).
        }
        return { initialized: true, before: '', after: '', file, staged, isBinary, tooLarge: true };
      }

      // Run without --binary so git emits "Binary files … differ" for binary
      // paths. The --binary flag causes git to output a "GIT binary patch" block
      // instead, which breaks the "Binary files" regex below.
      const args = staged
        ? ['--cached', '--', literalPath(file)]
        : ['--', literalPath(file)];
      const diff = await git.diff(args);

      // Detect binary via the standard git marker.
      let isBinary = /^Binary files .* differ$/m.test(diff);

      // Untracked or newly added files never appear in `git diff`, so the
      // output is empty regardless of binary status. Fall back to reading the
      // file directly (covers .zip/.pdf and friends via the extension
      // allowlist in pathUtils.isBinaryFile).
      if (!isBinary && !diff.trim()) {
        try {
          isBinary = await isBinaryFile(absolutePath);
        } catch {
          // File may not exist (e.g. deleted). Leave isBinary=false.
        }
      }

      let before = '';
      let after = '';
      if (!isBinary) {
        // Any `git show` failure (missing blob — new/untracked file) collapses to ''.
        try {
          before = await git.show([beforeRef]);
        } catch {
          before = '';
        }
        if (staged) {
          try {
            after = await git.show([afterRef]);
          } catch {
            after = '';
          }
        } else {
          try {
            after = await fs.readFile(absolutePath, 'utf8');
          } catch {
            // Deleted file — working copy missing.
            after = '';
          }
        }
      }

      return {
        initialized: true,
        before,
        after,
        file,
        staged,
        isBinary,
      };
    } catch (error) {
      throw this.wrapError('diff', error);
    }
  }

  // ── Write operations (Story 16.2) ──

  private throwNotInitialized(): never {
    const error = new Error('Project is not a Git repository') as NodeJS.ErrnoException;
    error.code = 'GIT_NOT_INITIALIZED';
    throw error;
  }

  private throwNothingToCommit(): never {
    const error = new Error('Nothing to commit') as NodeJS.ErrnoException;
    error.code = 'GIT_NOTHING_TO_COMMIT';
    throw error;
  }

  async init(projectPath: string): Promise<void> {
    const git = this.writeGit(projectPath);
    try {
      await git.init();
    } catch (error) {
      throw this.wrapError('init', error);
    }
  }

  async stage(projectPath: string, files: string[]): Promise<void> {
    const isRepo = await this.git(projectPath).checkIsRepo();
    if (!isRepo) {
      this.throwNotInitialized();
    }
    try {
      const git = this.writeGit(await this.repoRoot(projectPath));
      await git.add(['--', ...files.map(literalPath)]);
    } catch (error) {
      throw this.wrapError('stage', error);
    }
  }

  async unstage(projectPath: string, files: string[]): Promise<void> {
    const isRepo = await this.git(projectPath).checkIsRepo();
    if (!isRepo) {
      this.throwNotInitialized();
    }
    try {
      const git = this.writeGit(await this.repoRoot(projectPath));
      // Unstaging a rename also restores its old path — otherwise the old path's
      // deletion stays staged on its own.
      const sources = await this.renameSources(git, files);
      const paths = [...files, ...sources.values()];
      await git.reset(['--', ...paths.map(literalPath)]);
    } catch (error) {
      throw this.wrapError('unstage', error);
    }
  }

  async commit(projectPath: string, message: string): Promise<void> {
    const git = this.writeGit(projectPath);
    const isRepo = await git.checkIsRepo();
    if (!isRepo) {
      this.throwNotInitialized();
    }
    try {
      // Judged by exit code (writeGit): "nothing to commit" exits 1 with its notice on
      // stdout, so it arrives here as an error, not as a success without a commit.
      await git.commit(message);
    } catch (error) {
      // git's notices: "nothing to commit", "nothing added to commit but untracked files
      // present", "no changes added to commit".
      const msg = error instanceof Error ? error.message : String(error);
      if (/\b(nothing (added )?to commit|no changes added to commit)\b/i.test(msg)) {
        this.throwNothingToCommit();
      }
      throw this.wrapError('commit', error);
    }
  }

  async push(projectPath: string): Promise<void> {
    // `git config <unset key>` exits 1 without output — a plain "not set", so the tracking
    // lookup runs outside writeGit's exit-code rule.
    const config = this.git(projectPath);
    const git = this.writeGit(projectPath, { timeout: { block: NETWORK_STALL_TIMEOUT_MS } });
    if (!await git.checkIsRepo()) {
      this.throwNotInitialized();
    }
    try {
      const branch = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
      if (branch === 'HEAD') {
        throw new Error('Cannot push a detached HEAD — check out a branch first');
      }
      const remote = (await config.getConfig(`branch.${branch}.remote`)).value;
      const merge = (await config.getConfig(`branch.${branch}.merge`)).value;
      if (remote && merge) {
        // A branch that tracks something pushes exactly as `git push` would in this repository:
        // git's own push settings (push.default, pushRemote) pick the destination, and the
        // tracking setting is left alone. Under the default `simple`, git refuses when the
        // tracked branch has another name (a `feat` cut from `origin/main`) rather than
        // publishing the work onto that branch.
        await git.push(['--progress']);
        return;
      }
      // First push of a branch that tracks nothing: publish it under its own name and track it.
      const remotes = (await git.getRemotes()).map((r) => r.name);
      const target = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null;
      if (!target) {
        throw new Error(
          remotes.length === 0
            ? 'No remote is configured'
            : `No upstream is set and none of the remotes is "origin" (${remotes.join(', ')})`,
        );
      }
      await git.push(['--set-upstream', target, branch, '--progress']);
    } catch (error) {
      throw this.wrapError('push', error);
    }
  }

  async pull(projectPath: string): Promise<void> {
    const git = this.writeGit(projectPath, { timeout: { block: NETWORK_STALL_TIMEOUT_MS } });
    const isRepo = await git.checkIsRepo();
    if (!isRepo) {
      this.throwNotInitialized();
    }
    try {
      await git.pull(['--progress']);
    } catch (error) {
      throw this.wrapError('pull', error);
    }
  }

  async checkout(projectPath: string, branch: string): Promise<void> {
    const git = this.writeGit(projectPath);
    const isRepo = await git.checkIsRepo();
    if (!isRepo) {
      this.throwNotInitialized();
    }
    // A name that is not a branch must ERROR, never degrade into something
    // else: a bare `git checkout docs` with no `docs` branch restores the
    // `docs/` DIRECTORY (uncommitted changes gone), and a leading `-` would
    // read as a flag. The trailing `--` pins the argument as a ref; the guard
    // rejects flag-shaped names outright.
    if (branch.startsWith('-')) {
      const err = new Error(`Invalid branch name: ${branch}`);
      (err as NodeJS.ErrnoException).code = 'GIT_INVALID_BRANCH';
      throw err;
    }
    try {
      await git.checkout([branch, '--']);
    } catch (error) {
      throw this.wrapError('checkout', error);
    }
  }

  async createBranch(projectPath: string, name: string, startPoint?: string): Promise<void> {
    const git = this.writeGit(projectPath);
    const isRepo = await git.checkIsRepo();
    if (!isRepo) {
      this.throwNotInitialized();
    }
    try {
      const args: string[] = startPoint ? ['-b', name, startPoint] : ['-b', name];
      await git.checkout(args);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.toLowerCase().includes('already exists')) {
        const branchError = new Error('Branch already exists') as NodeJS.ErrnoException;
        branchError.code = 'GIT_BRANCH_EXISTS';
        throw branchError;
      }
      throw this.wrapError('createBranch', error);
    }
  }
}

export const gitService = new GitService();
