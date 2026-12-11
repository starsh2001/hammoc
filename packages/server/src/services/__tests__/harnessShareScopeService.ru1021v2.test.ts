/**
 * RU-10.2.1 v2 #7 — share scope follows git's own answer: a file git already
 * tracks is shared even when `.gitignore` names it, and a nested `.gitignore`
 * `!` re-include makes a file shared again.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { execFileSync } from 'child_process';
import { harnessShareScopeService } from '../harnessShareScopeService.js';
import { projectService } from '../projectService.js';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

describe('harnessShareScopeService — RU-10.2.1 v2 #7', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1021-scope-'));
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 't@t');
    git(repo, 'config', 'user.name', 't');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(repo);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('a tracked file stays shared after .gitignore names it', async () => {
    await fs.writeFile(path.join(repo, '.mcp.json'), '{}');
    git(repo, 'add', '.mcp.json');
    git(repo, 'commit', '-qm', 'init');
    await fs.writeFile(path.join(repo, '.gitignore'), '.mcp.json\n');
    const res = await harnessShareScopeService.evaluate({ projectSlug: 'p', relativePaths: ['.mcp.json'] });
    expect(res.cards['.mcp.json']).toBe('shared');
  });

  it('a nested .gitignore re-include makes the file shared again', async () => {
    await fs.mkdir(path.join(repo, '.claude'));
    await fs.writeFile(path.join(repo, '.gitignore'), '.claude/*.local.json\n');
    await fs.writeFile(path.join(repo, '.claude', '.gitignore'), '!settings.local.json\n');
    const res = await harnessShareScopeService.evaluate({
      projectSlug: 'p',
      relativePaths: ['.claude/settings.local.json', '.claude/other.local.json'],
    });
    expect(res.cards['.claude/settings.local.json']).toBe('shared');
    expect(res.cards['.claude/other.local.json']).toBe('local');
  });
});

describe('harnessShareScopeService — RU-16 verify6 new-B: the operator git setup reaches git', () => {
  let repo: string;
  const saved = process.env.GIT_CONFIG_GLOBAL;

  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'ru16-scope-'));
    git(repo, 'init', '-q');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(repo);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = saved;
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('honours the global excludes named by an inherited GIT_CONFIG_GLOBAL', async () => {
    const home = path.join(repo, '.home');
    await fs.mkdir(home);
    const excludes = path.join(home, 'excludes');
    await fs.writeFile(excludes, '.claude/settings.local.json\n');
    const config = path.join(home, 'gitconfig');
    await fs.writeFile(config, `[core]\n\texcludesFile = ${excludes.replace(/\\/g, '/')}\n`);
    process.env.GIT_CONFIG_GLOBAL = config;

    const res = await harnessShareScopeService.evaluate({
      projectSlug: 'p',
      relativePaths: ['.claude/settings.local.json'],
    });
    expect(res.cards['.claude/settings.local.json']).toBe('local');
  });
});
