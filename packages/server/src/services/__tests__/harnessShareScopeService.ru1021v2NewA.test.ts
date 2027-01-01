/**
 * RU-10.2.1 v2 신규-A — a `shared` verdict carries the reason no `.gitignore`
 * pattern can make the path local (git tracks it / a nested `!` rule
 * re-includes it), so the "move to local" flow stops offering the workbench
 * pattern as the fix. A plain missing pattern carries no reason.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { execFileSync } from 'child_process';
import { HARNESS_REQUIRED_LOCAL_PATTERN } from '@hammoc/shared';
import { harnessShareScopeService } from '../harnessShareScopeService.js';
import { projectService } from '../projectService.js';

const SIBLING = '.claude/settings.local.json';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

describe('harnessShareScopeService — RU-10.2.1 v2 신규-A', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'ru1021-newa-'));
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 't@t');
    git(repo, 'config', 'user.name', 't');
    // Every case here is about the repo's own rules, so keep the machine's global
    // excludes out: Claude Code itself adds `**/.claude/settings.local.json` to
    // `~/.config/git/ignore`, which would decide each case before these rules do.
    git(repo, 'config', 'core.excludesFile', path.join(repo, '.git', 'no-global-excludes').replace(/\\/g, '/'));
    await fs.mkdir(path.join(repo, '.claude'));
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(repo);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('a tracked sibling stays shared with the workbench pattern in place — reason "tracked"', async () => {
    await fs.writeFile(path.join(repo, SIBLING), '{}');
    git(repo, 'add', SIBLING);
    git(repo, 'commit', '-qm', 'init');
    await fs.writeFile(path.join(repo, '.gitignore'), `${HARNESS_REQUIRED_LOCAL_PATTERN}\n`);

    const res = await harnessShareScopeService.evaluate({ projectSlug: 'p', relativePaths: [SIBLING] });

    expect(res.cards[SIBLING]).toBe('shared');
    expect(res.sharedReasons?.[SIBLING]).toEqual({ kind: 'tracked' });
  });

  it('a nested `!` re-include beats the workbench pattern — reason names the rule', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), `${HARNESS_REQUIRED_LOCAL_PATTERN}\n`);
    await fs.writeFile(path.join(repo, '.claude', '.gitignore'), '# keep\n!settings.local.json\n');

    const res = await harnessShareScopeService.evaluate({
      projectSlug: 'p',
      relativePaths: [SIBLING, '.claude/other.local.json'],
    });

    expect(res.cards[SIBLING]).toBe('shared');
    expect(res.sharedReasons?.[SIBLING]).toEqual({
      kind: 'negated',
      source: '.claude/.gitignore',
      line: 2,
      pattern: '!settings.local.json',
    });
    expect(res.cards['.claude/other.local.json']).toBe('local');
    expect(res.sharedReasons?.['.claude/other.local.json']).toBeUndefined();
  });

  it('a plain missing pattern carries no reason, and adding the pattern makes it local', async () => {
    const before = await harnessShareScopeService.evaluate({ projectSlug: 'p', relativePaths: [SIBLING] });
    expect(before.cards[SIBLING]).toBe('shared');
    expect(before.sharedReasons).toBeUndefined();

    await fs.writeFile(path.join(repo, '.gitignore'), `${HARNESS_REQUIRED_LOCAL_PATTERN}\n`);
    const after = await harnessShareScopeService.evaluate({ projectSlug: 'p', relativePaths: [SIBLING] });
    expect(after.cards[SIBLING]).toBe('local');
  });
});
