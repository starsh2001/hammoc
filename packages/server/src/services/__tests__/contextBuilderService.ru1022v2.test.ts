/**
 * RU-10.2.2 v2 verdict regressions — context builder: a managed hook that shares its group
 * with user hooks (#17), the "recent commits" variable (#19), save/disable racing over the
 * entry (#20), shell metacharacters in the entry (#21), the entry following its checkout (#18), the runner's whole-run
 * budget (#22), an inline comment after devStoryLocation (#23) and a repository with no
 * commit yet (verify24 A).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { execFileSync, execSync } from 'node:child_process';
import {
  CONTEXT_BUILDER_RUNNER_MARKER,
  createDefaultContextBuilderManifest,
  type ContextBuilderManifest,
} from '@hammoc/shared';
import {
  CONTEXT_BUILDER_RUN_TIMEOUT_MS,
  contextBuilderEntryCommand,
  contextBuilderRunnerPath,
  contextBuilderService,
} from '../contextBuilderService.js';
import {
  CONTEXT_BUILDER_RUNNER_BUDGET_MS,
  buildContextBuilderRunner,
} from '../contextBuilderScriptTemplate.js';
import { projectService } from '../projectService.js';
import { guardedBaselineService } from '../guardedBaselineService.js';

let tmpParent: string;
let tmpProject: string;
let tmpHome: string;
let settingsPath: string;
let prevHome: string | undefined;

const VARS = createDefaultContextBuilderManifest().variables;

function makeManifest(overrides: Partial<ContextBuilderManifest> = {}): ContextBuilderManifest {
  return { ...createDefaultContextBuilderManifest(), enabled: true, ...overrides };
}

type Group = { matcher?: string; hooks?: Array<{ type?: string; command?: string }> };

async function groups(): Promise<Group[]> {
  const parsed = JSON.parse(await fs.readFile(settingsPath, 'utf-8')) as { hooks?: { SessionStart?: Group[] } };
  return parsed.hooks?.SessionStart ?? [];
}

const slash = (p: string) => path.resolve(p).replace(/\\/g, '/');

/** The Hammoc-managed entry's command in the current project's settings.json. */
async function managedCommand(): Promise<string> {
  return (await groups()).flatMap((g) => g.hooks ?? []).map((h) => h.command ?? '')
    .find((c) => c.includes(CONTEXT_BUILDER_RUNNER_MARKER))!;
}

/** The environment Claude Code gives a hook: CLAUDE_PROJECT_DIR = the session's checkout. */
function engineEnv(projectDir: string): NodeJS.ProcessEnv {
  return { ...process.env, CLAUDE_PROJECT_DIR: projectDir };
}

function runRunner(timeout?: number): string {
  return execFileSync(process.execPath, [contextBuilderRunnerPath(), tmpProject], { cwd: tmpProject, encoding: 'utf-8', timeout });
}

function context(stdout: string): string {
  return (JSON.parse(stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
}

async function useProject(dirName: string): Promise<void> {
  tmpProject = path.join(tmpParent, dirName);
  await fs.mkdir(tmpProject, { recursive: true });
  settingsPath = path.join(tmpProject, '.claude', 'settings.json');
  vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(tmpProject);
}

/** Git Bash on Windows (what Claude Code runs hooks in), plain bash elsewhere. */
function findBash(): string | null {
  if (process.platform !== 'win32') return fsSync.existsSync('/bin/bash') ? '/bin/bash' : null;
  const candidates = [
    process.env.CLAUDE_CODE_GIT_BASH_PATH,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
  ].filter((p): p is string => !!p);
  return candidates.find((p) => fsSync.existsSync(p)) ?? null;
}

beforeEach(async () => {
  tmpParent = await fs.mkdtemp(path.join(os.tmpdir(), 'ctxb-ru1022-'));
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ctxb-ru1022-home-'));
  prevHome = process.env.HAMMOC_HOME_OVERRIDE;
  process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
  await useProject('proj');
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = prevHome;
  await fs.rm(tmpParent, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  await fs.rm(tmpHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

describe('RU-10.2.2 v2 #17 — a group shared with user hooks', () => {
  it('save and disable touch only the managed hook; the user hook and the matcher stay', async () => {
    await contextBuilderService.writeManifest('slug', makeManifest());
    const managed = (await groups())[0].hooks![0].command!;
    await fs.writeFile(settingsPath, JSON.stringify({
      hooks: { SessionStart: [{ matcher: 'startup', hooks: [
        { type: 'command', command: 'echo user-before' },
        { type: 'command', command: managed },
        { type: 'command', command: 'echo user-after' },
      ] }] },
    }, null, 2), 'utf-8');

    const current = await contextBuilderService.readManifest('slug');
    await contextBuilderService.writeManifest('slug', makeManifest({ variables: { ...VARS, today: true } }), current.mtime);
    let g = await groups();
    expect(g).toHaveLength(1);
    expect(g[0].matcher).toBe('startup');
    expect(g[0].hooks!.map((h) => h.command)).toEqual(['echo user-before', contextBuilderEntryCommand(), 'echo user-after']);

    await contextBuilderService.disable('slug');
    g = await groups();
    expect(g).toHaveLength(1);
    expect(g[0].matcher).toBe('startup');
    expect(g[0].hooks!.map((h) => h.command)).toEqual(['echo user-before', 'echo user-after']);
  });

  it('a group holding only the managed hook is still removed whole', async () => {
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo foreign' }] }] },
    }), 'utf-8');
    await contextBuilderService.writeManifest('slug', makeManifest());
    expect(await groups()).toHaveLength(2);
    await contextBuilderService.disable('slug');
    expect((await groups()).map((x) => x.hooks![0].command)).toEqual(['echo foreign']);
  });
});

describe('RU-10.2.2 v2 #19 — recent commits', () => {
  it('lists the commits instead of "(git unavailable)"', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: tmpProject, stdio: 'ignore' });
    git('init', '-q');
    await fs.writeFile(path.join(tmpProject, 'a.txt'), 'a', 'utf-8');
    git('add', 'a.txt');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'ru1022 first commit');

    await contextBuilderService.writeManifest('slug', makeManifest({
      variables: { ...VARS, recentCommits: true },
      recentCommitsCount: 1,
    }));
    const ctx = context(runRunner());
    expect(ctx).toContain('ru1022 first commit');
    expect(ctx).not.toContain('(git unavailable)');
  });
});

describe('RU-10.2.2 v2 verify24 A — a repository with no commit yet', () => {
  /** Runs the runner with git kept from looking above the temp folder for a repository. */
  function runIsolated(): string {
    return execFileSync(process.execPath, [contextBuilderRunnerPath(), tmpProject], {
      cwd: tmpProject,
      encoding: 'utf-8',
      env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpParent },
    });
  }

  async function enableGitVars(): Promise<void> {
    await contextBuilderService.writeManifest('slug', makeManifest({
      variables: { ...VARS, gitBranch: true, recentCommits: true },
      recentCommitsCount: 3,
    }));
  }

  it('names the branch and says "(no commits yet)" instead of "(git unavailable)"', async () => {
    execFileSync('git', ['init', '-q', '-b', 'ru1022-fresh'], { cwd: tmpProject, stdio: 'ignore' });
    await enableGitVars();
    const ctx = context(runIsolated());
    expect(ctx).toContain('## Current git branch\n\nru1022-fresh');
    expect(ctx).toContain('## Recent 3 commit(s)\n\n(no commits yet)');
    expect(ctx).not.toContain('(git unavailable)');
  });

  it('a folder that is not a repository still says "(git unavailable)"', async () => {
    await enableGitVars();
    const ctx = context(runIsolated());
    expect(ctx).toContain('## Current git branch\n\n(git unavailable)');
    expect(ctx).toContain('## Recent 3 commit(s)\n\n(git unavailable)');
  });

  it('a detached HEAD still prints "HEAD" as the branch', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: tmpProject, stdio: 'ignore' });
    git('init', '-q');
    await fs.writeFile(path.join(tmpProject, 'a.txt'), 'a', 'utf-8');
    git('add', 'a.txt');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'ru1022 detached');
    git('checkout', '-q', '--detach');
    await enableGitVars();
    const ctx = context(runIsolated());
    expect(ctx).toContain('## Current git branch\n\nHEAD');
    expect(ctx).toContain('ru1022 detached');
  });
});

describe('RU-10.2.2 v2 #20 — save and disable racing', () => {
  it('a disable arriving while a save is still registering its entry cannot leave "off" with an entry', async () => {
    // Widen the window between the save's manifest write and its entry registration.
    const realEnsureRunner = contextBuilderService.ensureRunner.bind(contextBuilderService);
    vi.spyOn(contextBuilderService, 'ensureRunner').mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 400));
      return realEnsureRunner();
    });

    const save = contextBuilderService.writeManifest('slug', makeManifest());
    await new Promise((r) => setTimeout(r, 100));
    const off = contextBuilderService.disable('slug');
    await Promise.all([save, off]);

    const record = await guardedBaselineService.read(tmpProject, 'context-builder');
    expect(record?.accepted?.enabled).toBe(false);
    expect((await contextBuilderService.readManifest('slug')).entryRegistered).toBe(false);
  });
});

describe('RU-10.2.2 v2 #21 — shell metacharacters in the project path', () => {
  const bash = findBash();

  it('quotes a runner path holding $(…) and a backtick so the hook shell passes it through literally', () => {
    process.env.HAMMOC_HOME_OVERRIDE = path.join(os.tmpdir(), 'cb $(echo pwned) `echo x`');
    expect(contextBuilderEntryCommand()).toBe(`node '${contextBuilderRunnerPath().replace(/\\/g, '/')}'`);
    process.env.HAMMOC_HOME_OVERRIDE = path.join(os.tmpdir(), 'plain home');
    expect(contextBuilderEntryCommand()).toMatch(/^node "[^"]+plain home[^"]+"$/);
  });

  it.skipIf(!bash)('the entry, run in bash as Claude Code runs hooks, reaches the runner with the real path', async () => {
    await useProject("cb $(echo pwned) `echo x` it's");
    await fs.writeFile(path.join(tmpProject, 'present.md'), 'MARKER-RU1022-21', 'utf-8');
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['present.md'] }));
    const out = execFileSync(bash!, ['-c', await managedCommand()], { cwd: tmpProject, encoding: 'utf-8', env: engineEnv(tmpProject) });
    expect(context(out)).toContain('MARKER-RU1022-21');
  });

  it('an entry written in the old double-quoted form for such a path is rewritten before Claude starts', async () => {
    await useProject('cb $HOME proj');
    await contextBuilderService.writeManifest('slug', makeManifest());
    const old = `node "${slash(contextBuilderRunnerPath())}" "${slash(path.resolve(tmpProject))}"`;
    await fs.writeFile(settingsPath, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: old }] }] } }), 'utf-8');

    await contextBuilderService.prepareProject(tmpProject);
    expect((await groups())[0].hooks![0].command).toBe(contextBuilderEntryCommand());
  });
});

describe('RU-10.2.2 v2 #18 — the entry follows the checkout it runs in (owner decision ②)', () => {
  /** A checkout with an accepted manifest that injects `marker`; returns its root. */
  async function checkout(dirName: string, marker: string): Promise<string> {
    await useProject(dirName);
    await fs.writeFile(path.join(tmpProject, 'present.md'), marker, 'utf-8');
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['present.md'] }));
    return tmpProject;
  }

  it('the entry names no project, so the original and its clone or worktree commit the same line', async () => {
    const main = await checkout('main', 'MARKER-MAIN');
    const mainCommand = await managedCommand();
    await checkout('worktree', 'MARKER-WORKTREE');
    expect(await managedCommand()).toBe(mainCommand);
    expect(mainCommand).not.toContain(slash(main));
    expect(mainCommand).toBe(contextBuilderEntryCommand());
  });

  it('a clone holding the committed settings.json injects its own accepted context, not the original checkout\'s', async () => {
    const main = await checkout('main', 'MARKER-MAIN');
    const committed = await fs.readFile(path.join(main, '.claude', 'settings.json'), 'utf-8');
    const clone = await checkout('clone', 'MARKER-CLONE');
    await fs.writeFile(settingsPath, committed, 'utf-8'); // the clone checks out the original's file

    const out = execSync(await managedCommand(), { cwd: clone, encoding: 'utf-8', env: engineEnv(clone) });
    expect(context(out)).toContain('MARKER-CLONE');
    expect(context(out)).not.toContain('MARKER-MAIN');
  });

  // RU-09.1.1 v2 #41: the engine works in the real folder, so the runner gets the real path for a
  // project registered through a link — and finds the record under the engine's name all the same.
  it('a project registered through a link gets its context from the path the engine works in', async () => {
    const real = fsSync.realpathSync.native(await checkout('real_place', 'MARKER-LINK'));
    await fs.rm(path.join(real, '.claude'), { recursive: true, force: true });
    const link = path.join(path.dirname(real), 'the_link');
    fsSync.symlinkSync(real, link, 'junction');
    tmpProject = link;
    settingsPath = path.join(link, '.claude', 'settings.json');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(link);
    await contextBuilderService.writeManifest('slug', makeManifest({ files: ['present.md'] }));
    try {
      for (const dir of [real, link]) {
        const out = execFileSync(process.execPath, [contextBuilderRunnerPath(), dir], { cwd: real, encoding: 'utf-8' });
        expect(context(out)).toContain('MARKER-LINK');
      }
    } finally {
      fsSync.rmSync(link, { force: true, recursive: false });
    }
  });

  it('an entry still pinning another checkout\'s path is rewritten to the path-free form before Claude starts', async () => {
    const main = await checkout('main', 'MARKER-MAIN');
    const worktree = await checkout('worktree', 'MARKER-WORKTREE');
    const pinned = `node "${slash(contextBuilderRunnerPath())}" "${slash(main)}"`;
    await fs.writeFile(settingsPath, JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo user-hook' }, { type: 'command', command: pinned }] }] },
    }), 'utf-8');

    await contextBuilderService.prepareProject(worktree);
    expect((await groups())[0].hooks!.map((h) => h.command)).toEqual(['echo user-hook', contextBuilderEntryCommand()]);
    const out = execSync(contextBuilderEntryCommand(), { cwd: worktree, encoding: 'utf-8', env: engineEnv(worktree) });
    expect(context(out)).toContain('MARKER-WORKTREE');
  });

  it('another user\'s runner entry is left alone (not this user\'s runner — nothing to rewrite)', async () => {
    await checkout('main', 'MARKER-MAIN');
    const foreign = 'node "/home/someone-else/.hammoc/bin/context-builder-runner.mjs" "/home/someone-else/proj"';
    await fs.writeFile(settingsPath, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: foreign }] }] } }), 'utf-8');
    await contextBuilderService.prepareProject(tmpProject);
    expect((await groups())[0].hooks![0].command).toBe(foreign);
  });

  // The hook shell Claude Code falls back to on Windows without Git Bash: `$CLAUDE_PROJECT_DIR`
  // written into the command would be an undefined PowerShell variable there, so the runner
  // reads the variable from its environment instead.
  it.skipIf(process.platform !== 'win32')('the entry run by PowerShell (the Windows fallback hook shell) reaches the runner too', async () => {
    const proj = await checkout('pwsh proj', 'MARKER-PWSH');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', await managedCommand()], {
      cwd: proj, encoding: 'utf-8', env: engineEnv(proj),
    });
    expect(context(out)).toContain('MARKER-PWSH');
  });
});

describe('RU-10.2.2 v2 #22 — the runner keeps to one budget for the whole run', () => {
  it('the budget sits below the server limit and is the one the runner uses', () => {
    expect(CONTEXT_BUILDER_RUNNER_BUDGET_MS).toBeLessThan(CONTEXT_BUILDER_RUN_TIMEOUT_MS);
    expect(buildContextBuilderRunner()).toContain(`const RUN_BUDGET_MS = ${CONTEXT_BUILDER_RUNNER_BUDGET_MS};`);
  });

  // The cases below start real processes (the runner, its shell, the commands, and taskkill —
  // seconds on a busy Windows machine), so each gets room for that. What they assert never
  // depends on how long anything took: the command cut short never ends on its own, and the
  // cut that has to come after a command's start waits for an explicit signal from it
  // (RU-10.2.2 v2 verify4 — they used to race 0.9s commands against a 1.2s budget and a
  // wall-clock bound).
  const PROCESS_CASE_MS = 30_000;
  // The runner is awaited synchronously, so a runner that never ends would block the worker
  // and the case limit with it; this bound turns it into a failure instead.
  const RUNNER_LIMIT_MS = 20_000;
  const HANG = 'node -e "setInterval(()=>{},1000)"';

  /**
   * A runner patch that makes each step's time-out wait, once due, until `file` exists. The
   * wait stops when the runner clears the time-out (the step ended first), as a real timer
   * would — otherwise it keeps the runner alive forever (RU-10.2.2 v2 verify5 new-1).
   */
  function timeoutWaitsFor(file: string): [string, string] {
    return [
      "import { fileURLToPath } from 'node:url';\n",
      "import { fileURLToPath } from 'node:url';\n" +
        'const realSetTimeout = setTimeout;\n' +
        'const realClearTimeout = clearTimeout;\n' +
        'globalThis.setTimeout = function (fn, ms) {\n' +
        '  const handle = { timer: null, cleared: false };\n' +
        `  function wait() { if (handle.cleared) return; if (fs.existsSync(${JSON.stringify(file)})) fn(); else handle.timer = realSetTimeout(wait, 20); }\n` +
        '  handle.timer = realSetTimeout(wait, ms);\n' +
        '  return handle;\n' +
        '};\n' +
        'globalThis.clearTimeout = function (handle) {\n' +
        "  if (handle && typeof handle === 'object' && 'cleared' in handle) { handle.cleared = true; realClearTimeout(handle.timer); } else realClearTimeout(handle);\n" +
        '};\n',
    ];
  }

  /** Installs the shared runner with a shrunk budget and the given text patches. */
  async function installRunner(budgetMs: number, patches: Array<[string, string]> = []): Promise<void> {
    let runner = buildContextBuilderRunner().replace(
      `const RUN_BUDGET_MS = ${CONTEXT_BUILDER_RUNNER_BUDGET_MS};`,
      `const RUN_BUDGET_MS = ${budgetMs};`,
    );
    for (const [from, to] of patches) {
      expect(runner).toContain(from);
      runner = runner.replace(from, to);
    }
    await fs.writeFile(contextBuilderRunnerPath(), runner, 'utf-8');
  }

  /** The text of the `## Command: <command>` block. */
  function commandBlock(ctx: string, command: string): string {
    const head = `## Command: ${command}\n\n`;
    const at = ctx.indexOf(head);
    expect(at).toBeGreaterThanOrEqual(0);
    return ctx.slice(at + head.length).split('\n\n## ')[0];
  }

  it('a command still running at the budget is cut short, the rest are skipped and what was gathered is still printed', async () => {
    await fs.writeFile(path.join(tmpProject, 'present.md'), 'MARKER-RU1022-22', 'utf-8');
    const later = `node -e "require('fs').writeFileSync('ran.txt','')"`;
    await contextBuilderService.writeManifest('slug', makeManifest({
      files: ['present.md'],
      customCommands: [{ command: HANG, acknowledged: true }, { command: later, acknowledged: true }],
    }));
    await installRunner(500);

    const ctx = context(runRunner(RUNNER_LIMIT_MS));
    expect(ctx).toContain('MARKER-RU1022-22');
    expect(commandBlock(ctx, HANG)).toMatch(/^\(command failed: timed out after \d+ms\)$/);
    expect(commandBlock(ctx, later)).toBe('(skipped: the context builder time budget is used up)');
    expect(fsSync.existsSync(path.join(tmpProject, 'ran.txt'))).toBe(false);
  }, PROCESS_CASE_MS);

  // verify v2: a timeout used to end only the shell (or the command), so what the command
  // had started kept running after the runner moved on.
  it('a command cut short by the budget ends with every process it started', async () => {
    const pidFile = path.join(tmpProject, 'grandchild.pid');
    await fs.writeFile(
      path.join(tmpProject, 'spawner.cjs'),
      [
        "const { spawn } = require('child_process');",
        "const g = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore' });",
        "require('fs').writeFileSync('grandchild.pid', String(g.pid));",
        'setTimeout(()=>{},60000);',
      ].join('\n'),
      'utf-8',
    );
    await contextBuilderService.writeManifest('slug', makeManifest({
      customCommands: [{ command: 'node spawner.cjs', acknowledged: true }],
    }));
    // The step's time-out waits until the grandchild exists, so the cut always comes after the
    // command has started everything it starts — however slowly the machine starts processes.
    await installRunner(300, [timeoutWaitsFor(pidFile)]);

    let pid = 0;
    const alive = (): boolean => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    try {
      const ctx = context(runRunner(RUNNER_LIMIT_MS));
      pid = Number(await fs.readFile(pidFile, 'utf-8'));
      expect(commandBlock(ctx, 'node spawner.cjs')).toMatch(/^\(command failed: timed out after \d+ms\)$/);
      expect(pid).toBeGreaterThan(0);
      const until = Date.now() + 3000;
      while (alive() && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
      expect(alive()).toBe(false);
    } finally {
      if (pid && alive()) process.kill(pid);
    }
  }, PROCESS_CASE_MS);

  // verify5 new-1: once the time-out was due, the wait above kept polling after the step had
  // ended on its own, so a command that never writes the file hung the runner (and the run).
  it('a step that ends while its time-out waits for the file lets the runner finish', async () => {
    const failing = 'node -e "setTimeout(()=>process.exit(3),1500)"';
    await contextBuilderService.writeManifest('slug', makeManifest({
      customCommands: [{ command: failing, acknowledged: true }],
    }));
    await installRunner(300, [timeoutWaitsFor(path.join(tmpProject, 'never-written.pid'))]);

    const ctx = context(runRunner(RUNNER_LIMIT_MS));
    expect(commandBlock(ctx, failing)).toBe('(command failed: exit 3)');
  }, PROCESS_CASE_MS);
});

describe('RU-10.2.2 v2 #23 — devStoryLocation with an inline comment', () => {
  it('finds the active story in the folder the value names', async () => {
    await fs.mkdir(path.join(tmpProject, '.bmad-core'), { recursive: true });
    await fs.writeFile(
      path.join(tmpProject, '.bmad-core', 'core-config.yaml'),
      'devStoryLocation: docs/my-stories # story folder\n',
      'utf-8',
    );
    await fs.mkdir(path.join(tmpProject, 'docs', 'my-stories'), { recursive: true });
    await fs.writeFile(
      path.join(tmpProject, 'docs', 'my-stories', '1.1.story.md'),
      '# Story 1.1: Thing\n\n## Status\n\nDraft\n',
      'utf-8',
    );
    await contextBuilderService.writeManifest('slug', makeManifest({ variables: { ...VARS, activeBmadStory: true } }));
    expect(context(runRunner())).toContain('Story 1.1: Thing (Status: Draft)');
  });

  it('a quoted value keeps a "#" that is part of it', async () => {
    await fs.mkdir(path.join(tmpProject, '.bmad-core'), { recursive: true });
    await fs.writeFile(path.join(tmpProject, '.bmad-core', 'core-config.yaml'), 'devStoryLocation: "docs/s #1" # note\n', 'utf-8');
    await fs.mkdir(path.join(tmpProject, 'docs', 's #1'), { recursive: true });
    await fs.writeFile(path.join(tmpProject, 'docs', 's #1', '2.1.story.md'), '# Story 2.1: Hash\n\n## Status\n\nDone\n', 'utf-8');
    await contextBuilderService.writeManifest('slug', makeManifest({ variables: { ...VARS, activeBmadStory: true } }));
    expect(context(runRunner())).toContain('Story 2.1: Hash (Status: Done)');
  });
});
