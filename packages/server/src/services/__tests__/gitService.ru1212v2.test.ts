/**
 * RU-12.1.2 v2 verdict regressions that only real git can show (Story 65.4).
 *
 * Every case runs the real `git` binary against throwaway repositories; the global and
 * system git config are pointed away so the machine's own hooks path, autocrlf or
 * credential helper cannot leak in.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { gitService } from '../gitService.js';

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'EDITOR', 'GIT_EDITOR', 'GIT_ASKPASS', 'SSH_ASKPASS',
  'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1',
];
let sandbox: string;
let base: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function makeRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  return dir;
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function commitAll(dir: string, message = 'c'): void {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ru1212-git-'));
  const emptyConfig = path.join(sandbox, 'empty.gitconfig');
  fs.writeFileSync(emptyConfig, '');
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
  base = fs.mkdtempSync(path.join(sandbox, 'case-'));
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe('#1 project that is a subfolder of a larger repository', () => {
  it('stages, unstages and diffs the status paths it reports', async () => {
    const mono = makeRepo(path.join(base, 'mono'));
    const project = path.join(mono, 'packages', 'app');
    write(path.join(project, 'src', 'x.ts'), 'one\n');
    commitAll(mono);
    write(path.join(project, 'src', 'x.ts'), 'two\n');

    const status = await gitService.getStatus(project);
    const changed = status.unstaged!.map((f) => f.path);
    expect(changed).toEqual(['packages/app/src/x.ts']);

    const diff = await gitService.getDiff(project, changed[0]);
    expect(diff.before).toBe('one\n');
    expect(diff.after).toBe('two\n');

    await gitService.stage(project, changed);
    expect((await gitService.getStatus(project)).staged!.map((f) => f.path)).toEqual(changed);

    await gitService.unstage(project, changed);
    const after = await gitService.getStatus(project);
    expect(after.staged).toEqual([]);
    expect(after.unstaged!.map((f) => f.path)).toEqual(changed);
  });
});

describe('#6 file arguments are literal paths', () => {
  it('stages a file named like an option without reading it as one', async () => {
    const repo = makeRepo(path.join(base, 'r'));
    write(path.join(repo, 'seed.txt'), 's');
    commitAll(repo);
    write(path.join(repo, '-A'), 'dash');
    write(path.join(repo, 'other.txt'), 'o');

    await gitService.stage(repo, ['-A']);

    const status = await gitService.getStatus(repo);
    expect(status.staged!.map((f) => f.path)).toEqual(['-A']);
    expect(status.untracked).toEqual(['other.txt']);
  });

  // A leading ':' starts pathspec magic (":x.txt" means "x.txt"). Windows forbids ':' in
  // file names, so this case can only exist — and only runs — elsewhere.
  it.skipIf(process.platform === 'win32')('stages and unstages a file whose name starts with a colon', async () => {
    const repo = makeRepo(path.join(base, 'r'));
    write(path.join(repo, 'seed.txt'), 's');
    commitAll(repo);
    write(path.join(repo, ':x.txt'), 'colon');
    write(path.join(repo, 'x.txt'), 'x');

    await gitService.stage(repo, [':x.txt']);
    let status = await gitService.getStatus(repo);
    expect(status.staged!.map((f) => f.path)).toEqual([':x.txt']);
    expect(status.untracked).toEqual(['x.txt']);

    git(repo, 'add', 'x.txt');
    await gitService.unstage(repo, [':x.txt']);
    status = await gitService.getStatus(repo);
    expect(status.staged!.map((f) => f.path)).toEqual(['x.txt']);
  });
});

describe('#7 staged rename', () => {
  it('unstaging the new path also restores the old one', async () => {
    const repo = makeRepo(path.join(base, 'r'));
    write(path.join(repo, 'a.ts'), 'content\n');
    commitAll(repo);
    git(repo, 'mv', 'a.ts', 'b.ts');
    expect((await gitService.getStatus(repo)).staged).toEqual([{ path: 'b.ts', index: 'R', working_dir: ' ' }]);

    await gitService.unstage(repo, ['b.ts']);

    expect((await gitService.getStatus(repo)).staged).toEqual([]);
  });

  it('staged diff compares against the old path, not an empty file', async () => {
    const repo = makeRepo(path.join(base, 'r'));
    write(path.join(repo, 'a.ts'), 'content\n');
    commitAll(repo);
    git(repo, 'mv', 'a.ts', 'b.ts');

    const diff = await gitService.getDiff(repo, 'b.ts', true);

    expect(diff.before).toBe('content\n');
    expect(diff.after).toBe('content\n');
  });
});

describe('#8 nothing to commit', () => {
  it('rejects with GIT_NOTHING_TO_COMMIT instead of reporting success', async () => {
    const repo = makeRepo(path.join(base, 'r'));
    write(path.join(repo, 'seed.txt'), 's');
    commitAll(repo);
    write(path.join(repo, 'untracked.txt'), 'u');
    const head = git(repo, 'rev-parse', 'HEAD');

    await expect(gitService.commit(repo, 'msg')).rejects.toMatchObject({ code: 'GIT_NOTHING_TO_COMMIT' });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
  });
});

describe('#3 git runs without any prompt', () => {
  it('commits with prompts disabled even when the server env carries an editor and askpass', async () => {
    process.env.EDITOR = 'some-editor';
    process.env.GIT_EDITOR = 'some-editor';
    process.env.GIT_ASKPASS = 'some-askpass';
    process.env.SSH_ASKPASS = 'some-askpass';
    const repo = makeRepo(path.join(base, 'r'));
    const seen = path.join(base, 'hook-env.txt').replace(/\\/g, '/');
    write(
      path.join(repo, '.git', 'hooks', 'pre-commit'),
      `#!/bin/sh\necho "prompt=$GIT_TERMINAL_PROMPT gcm=$GCM_INTERACTIVE askpass=$GIT_ASKPASS" > "${seen}"\n`,
    );
    fs.chmodSync(path.join(repo, '.git', 'hooks', 'pre-commit'), 0o755);
    write(path.join(repo, 'f.txt'), 'f');
    git(repo, 'add', 'f.txt');

    await gitService.commit(repo, 'msg');

    expect(fs.readFileSync(seen, 'utf8').trim()).toBe('prompt=0 gcm=never askpass=');
  });
});

describe('#17 status poll takes no optional index lock', () => {
  it('does not rewrite the index while refreshing stat data', async () => {
    const repo = makeRepo(path.join(base, 'r'));
    write(path.join(repo, 'a.txt'), 'a');
    commitAll(repo);
    // Same content, new mtime: a refreshing status would rewrite the index's stat data.
    const future = new Date(Date.now() + 120_000);
    fs.utimesSync(path.join(repo, 'a.txt'), future, future);
    const index = path.join(repo, '.git', 'index');
    const before = fs.readFileSync(index);

    await gitService.getStatus(repo);

    expect(fs.readFileSync(index).equals(before)).toBe(true);
  });
});

describe('#5 push follows the branch upstream', () => {
  function bare(name: string): string {
    const dir = path.join(base, name);
    fs.mkdirSync(dir);
    git(dir, 'init', '-q', '--bare', '-b', 'main');
    return dir;
  }

  it('pushes to the tracked remote ref under push.default=upstream and leaves the tracking setting alone', async () => {
    const work = bare('work.git');
    const origin = bare('origin.git');
    const repo = makeRepo(path.join(base, 'r'));
    write(path.join(repo, 'a.txt'), 'a');
    commitAll(repo);
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'remote', 'add', 'work', work);
    git(repo, 'push', '-q', 'work', 'main:trunk');
    git(repo, 'branch', '-q', '--set-upstream-to=work/trunk');
    git(repo, 'config', 'push.default', 'upstream');
    write(path.join(repo, 'b.txt'), 'b');
    commitAll(repo);

    await gitService.push(repo);

    expect(git(work, 'rev-parse', 'trunk')).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(git(origin, 'for-each-ref', '--format=%(refname)')).toBe('');
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'main@{u}').trim()).toBe('work/trunk');
  });

  // verify v2 new-A: a work branch cut from a remote branch tracks that branch under
  // another name. git's default push refuses this; Push must not publish onto it.
  it('does not publish a branch cut from origin/main onto the remote main', async () => {
    const origin = bare('origin.git');
    const repo = makeRepo(path.join(base, 'r'));
    write(path.join(repo, 'a.txt'), 'a');
    commitAll(repo);
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'push', '-q', 'origin', 'main');
    git(repo, 'checkout', '-q', '-b', 'feat', 'origin/main');
    write(path.join(repo, 'b.txt'), 'b');
    commitAll(repo, 'feature-work');
    const remoteMain = git(origin, 'rev-parse', 'main');

    await expect(gitService.push(repo)).rejects.toThrow('Git push failed');

    expect(git(origin, 'rev-parse', 'main')).toBe(remoteMain);
    expect(git(origin, 'for-each-ref', '--format=%(refname)').trim()).toBe('refs/heads/main');
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'feat@{u}').trim()).toBe('origin/main');
  });

  it('pulls the upstream with the non-interactive options (#3)', async () => {
    const origin = bare('origin.git');
    const repo = makeRepo(path.join(base, 'r'));
    write(path.join(repo, 'a.txt'), 'a');
    commitAll(repo);
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'push', '-q', '-u', 'origin', 'main');
    const other = path.join(base, 'other');
    git(base, 'clone', '-q', origin, other);
    git(other, 'config', 'user.email', 'test@example.com');
    git(other, 'config', 'user.name', 'Test');
    write(path.join(other, 'b.txt'), 'b');
    commitAll(other);
    git(other, 'push', '-q', 'origin', 'main');

    await gitService.pull(repo);

    expect(git(repo, 'rev-parse', 'HEAD')).toBe(git(other, 'rev-parse', 'HEAD'));
  });

  it('publishes a branch with no upstream to origin and tracks it', async () => {
    const origin = bare('origin.git');
    const repo = makeRepo(path.join(base, 'r'));
    write(path.join(repo, 'a.txt'), 'a');
    commitAll(repo);
    git(repo, 'remote', 'add', 'origin', origin);

    await gitService.push(repo);

    expect(git(origin, 'rev-parse', 'main')).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'main@{u}').trim()).toBe('origin/main');
  });
});

describe('verify v2 new-B: git config injected through the environment', () => {
  it('runs with GIT_CONFIG_KEY_<n> settings simple-git treats as unsafe, and git applies them', async () => {
    const repo = makeRepo(path.join(base, 'r'));
    const hooks = path.join(base, 'hooks');
    const seen = path.join(base, 'hook-ran.txt').replace(/\\/g, '/');
    write(path.join(hooks, 'pre-commit'), `#!/bin/sh\necho ran > "${seen}"\n`);
    fs.chmodSync(path.join(hooks, 'pre-commit'), 0o755);
    process.env.GIT_CONFIG_COUNT = '2';
    process.env.GIT_CONFIG_KEY_0 = 'credential.helper';
    process.env.GIT_CONFIG_VALUE_0 = '';
    process.env.GIT_CONFIG_KEY_1 = 'core.hooksPath';
    process.env.GIT_CONFIG_VALUE_1 = hooks.replace(/\\/g, '/');
    try {
      await expect(gitService.getStatus(repo)).resolves.toMatchObject({ initialized: true });
      write(path.join(repo, 'f.txt'), 'f');
      git(repo, 'add', 'f.txt');
      await gitService.commit(repo, 'msg');
    } finally {
      for (const key of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1']) {
        delete process.env[key];
      }
    }

    expect(fs.readFileSync(seen, 'utf8').trim()).toBe('ran');
  });
});

describe('RU-16 verify6 new-B: simple-git 4 environment guard', () => {
  it('status and commit run with the operator git variables and the fixed prompt/lock switches', async () => {
    // GIT_CONFIG_GLOBAL / GIT_CONFIG_NOSYSTEM come from beforeAll; GIT_SSH_COMMAND is one more
    // guarded variable an operator commonly sets.
    const saved = process.env.GIT_SSH_COMMAND;
    process.env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
    try {
      const repo = makeRepo(path.join(base, 'repo'));
      write(path.join(repo, 'f.txt'), 'x\n');
      const status = await gitService.getStatus(repo);
      expect(status.untracked).toContain('f.txt');
      git(repo, 'add', 'f.txt');
      await gitService.commit(repo, 'msg');
      expect(git(repo, 'log', '-1', '--format=%s').trim()).toBe('msg');
    } finally {
      if (saved === undefined) delete process.env.GIT_SSH_COMMAND;
      else process.env.GIT_SSH_COMMAND = saved;
    }
  });

  it('server pins @simple-git/argv-parser to the exact version simple-git itself uses', () => {
    // gitService allows exactly what simple-git's own check finds; that only holds when both
    // run the same copy of the parser.
    const require = createRequire(import.meta.url);
    const simpleGitPkg = JSON.parse(fs.readFileSync(
      path.join(path.dirname(require.resolve('simple-git')), '..', 'package.json'), 'utf8'));
    const serverPkg = JSON.parse(fs.readFileSync(
      path.resolve(import.meta.dirname, '../../../package.json'), 'utf8'));
    expect(serverPkg.dependencies['@simple-git/argv-parser'])
      .toBe(simpleGitPkg.dependencies['@simple-git/argv-parser']);
  });
});

describe('#9 diff size limit', () => {
  const big = 'x'.repeat(1024 * 1024) + '\n';

  it('leaves both sides unread when the working copy is over the limit', async () => {
    const repo = makeRepo(path.join(base, 'repo'));
    write(path.join(repo, 'log.txt'), 'small\n');
    commitAll(repo);
    write(path.join(repo, 'log.txt'), big);

    const diff = await gitService.getDiff(repo, 'log.txt');

    expect(diff).toMatchObject({ initialized: true, tooLarge: true, isBinary: false, before: '', after: '' });
  });

  it('leaves both sides unread when the HEAD side of a staged change is over the limit', async () => {
    const repo = makeRepo(path.join(base, 'repo'));
    write(path.join(repo, 'dump.csv'), big);
    commitAll(repo);
    write(path.join(repo, 'dump.csv'), 'small\n');
    git(repo, 'add', 'dump.csv');

    const diff = await gitService.getDiff(repo, 'dump.csv', true);

    expect(diff).toMatchObject({ tooLarge: true, before: '', after: '' });
  });

  it('still diffs a file right at the limit', async () => {
    const repo = makeRepo(path.join(base, 'repo'));
    const atLimit = 'y'.repeat(1024 * 1024);
    write(path.join(repo, 'a.txt'), 'small\n');
    commitAll(repo);
    write(path.join(repo, 'a.txt'), atLimit);

    const diff = await gitService.getDiff(repo, 'a.txt');

    expect(diff.tooLarge).toBeFalsy();
    expect(diff.before).toBe('small\n');
    expect(diff.after).toBe(atLimit);
  });
});

function hook(repo: string, name: string, script: string): void {
  const file = path.join(repo, '.git', 'hooks', name);
  write(file, `#!/bin/sh\n${script}\n`);
  fs.chmodSync(file, 0o755);
}

describe("verify4 #19 git's reason travels with the failure", () => {
  async function failedCommit(script: string): Promise<Error & { code?: string; details?: string }> {
    const repo = makeRepo(path.join(base, 'r'));
    hook(repo, 'pre-commit', script);
    write(path.join(repo, 'f.txt'), 'f');
    git(repo, 'add', 'f.txt');
    return gitService.commit(repo, 'msg').then(
      () => { throw new Error('commit should have failed'); },
      (error) => error,
    );
  }

  it("carries a rejecting hook's output, without the service prefix", async () => {
    const error = await failedCommit('echo "eslint: src/x.ts:3 no-unused-vars" >&2\nexit 1');

    expect(error.message).toMatch(/^Git commit failed: /);
    expect(error.details).toBe('eslint: src/x.ts:3 no-unused-vars');
  });

  it('keeps only the final state of a progress line and masks credentials in URLs', async () => {
    const error = await failedCommit(
      "printf 'Counting objects:  20%% (1/5)\\rCounting objects: 100%% (5/5), done.\\r\\n' >&2\n" +
      "echo 'remote: see https://alice:ghp_secret@example.com/x.git' >&2\nexit 1",
    );

    expect(error.details).toBe('Counting objects: 100% (5/5), done.\nremote: see https://***@example.com/x.git');
  });

  it('cuts a very long reason to a readable length', async () => {
    const error = await failedCommit(`printf '%05000d%05000d' 0 0 >&2\nexit 1`);

    expect(error.details).toHaveLength(4097);
    expect(error.details!.endsWith('…')).toBe(true);
  });

  it("carries push's own reason (detached HEAD)", async () => {
    const repo = makeRepo(path.join(base, 'r'));
    write(path.join(repo, 'f.txt'), 'f');
    commitAll(repo);
    git(repo, 'checkout', '-q', '--detach');

    const error = await gitService.push(repo).catch((e) => e);

    expect(error.details).toBe('Cannot push a detached HEAD — check out a branch first');
  });
});

describe('verify4 new-C: a write command that exits non-zero fails even with empty stderr', () => {
  it('pull stopped by a merge conflict on already-fetched commits rejects as a conflict', async () => {
    const origin = path.join(base, 'origin.git');
    fs.mkdirSync(origin);
    git(origin, 'init', '-q', '--bare', '-b', 'main');
    const repo = makeRepo(path.join(base, 'repo'));
    write(path.join(repo, 'f.txt'), 'base\n');
    commitAll(repo);
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'push', '-q', '-u', 'origin', 'main');
    const other = path.join(base, 'other');
    git(base, 'clone', '-q', origin, other);
    git(other, 'config', 'user.email', 'test@example.com');
    git(other, 'config', 'user.name', 'Test');
    write(path.join(other, 'f.txt'), 'theirs\n');
    commitAll(other);
    git(other, 'push', '-q', 'origin', 'main');
    write(path.join(repo, 'f.txt'), 'ours\n');
    commitAll(repo);
    git(repo, 'config', 'pull.rebase', 'false');
    // Fetched beforehand: the pull then transfers nothing and git reports the conflict on stdout only.
    git(repo, 'fetch', '-q');

    const error = await gitService.pull(repo).catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/CONFLICT \(content\)/);
    expect(error.details).toMatch(/CONFLICT \(content\): Merge conflict in f\.txt/);
  });

  it('a commit blocked by a hook that prints nothing is a failure, not "nothing to commit"', async () => {
    const repo = makeRepo(path.join(base, 'r'));
    hook(repo, 'pre-commit', 'exit 1');
    write(path.join(repo, 'f.txt'), 'f');
    git(repo, 'add', 'f.txt');

    const error = await gitService.commit(repo, 'msg').catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error.code).not.toBe('GIT_NOTHING_TO_COMMIT');
    expect(error.details).toBe('git exited with code 1');
  });
});

describe('verify12 new-A: the project folder no longer exists', () => {
  it('every read and write rejects with DIRECTORY_NOT_FOUND, not a git failure', async () => {
    const gone = makeRepo(path.join(base, 'moved'));
    fs.rmSync(gone, { recursive: true, force: true });

    const calls: Array<[string, () => Promise<unknown>]> = [
      ['probeRepository', () => gitService.probeRepository(gone)],
      ['isRepository', () => gitService.isRepository(gone)],
      ['getStatus', () => gitService.getStatus(gone)],
      ['getLog', () => gitService.getLog(gone)],
      ['getBranches', () => gitService.getBranches(gone)],
      ['getDiff', () => gitService.getDiff(gone, 'a.txt')],
      ['stage', () => gitService.stage(gone, ['a.txt'])],
      ['commit', () => gitService.commit(gone, 'msg')],
      ['pull', () => gitService.pull(gone)],
      ['createBranch', () => gitService.createBranch(gone, 'feat')],
    ];
    for (const [name, call] of calls) {
      const error = await call().then(
        () => { throw new Error(`${name} resolved`); },
        (e: NodeJS.ErrnoException & { details?: string }) => e,
      );
      expect({ name, code: error.code }).toEqual({ name, code: 'DIRECTORY_NOT_FOUND' });
      expect(error.details).toBeUndefined();
    }
  });
});
