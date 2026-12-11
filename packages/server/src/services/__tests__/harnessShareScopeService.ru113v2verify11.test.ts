/**
 * RU-11.3 v2 verify11 #33 — the share-scope API takes project-relative paths
 * only. A path outside the project (`../x`, absolute, a drive path) is refused
 * as 403 `HARNESS_PATH_DENIED` like every other harness route; it used to end
 * the whole request — valid paths included — as a 500 "write error" (git said
 * "outside repository", the `.gitignore` fallback's matcher then threw).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { execFileSync } from 'child_process';
import type { Request, Response } from 'express';
import { harnessShareScopeService } from '../harnessShareScopeService.js';
import { harnessShareScopeController } from '../../controllers/harnessShareScopeController.js';
import { projectService } from '../projectService.js';

function fakeRes() {
  const res = { statusCode: 200, body: undefined as unknown } as { statusCode: number; body: unknown } & Partial<Response>;
  res.status = ((code: number) => { res.statusCode = code; return res; }) as Response['status'];
  res.json = ((body: unknown) => { res.body = body; return res; }) as Response['json'];
  return res;
}

async function callEvaluate(paths: string) {
  const req = {
    query: { scope: 'project', projectSlug: 'p', paths },
    t: (k: string) => k,
  } as unknown as Request;
  const res = fakeRes();
  await harnessShareScopeController.evaluate(req, res as Response);
  return res;
}

describe.each([
  ['a git work tree', true],
  ['a folder outside git', false],
])('#33 — paths outside the project (%s)', (_label, isRepo) => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'ru113v11-scope-'));
    if (isRepo) execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    await fs.mkdir(path.join(root, '.claude'));
    await fs.writeFile(path.join(root, '.gitignore'), '**/.claude/**/*.local.*\n');
    vi.spyOn(projectService, 'resolveOriginalPath').mockResolvedValue(root);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each(['../etc/passwd', '/etc/passwd', 'C:/x', '.claude/../../x', '..'])('%s → 403 HARNESS_PATH_DENIED', async (bad) => {
    const res = await callEvaluate(bad);
    expect(res.statusCode).toBe(403);
    expect((res.body as { error: { code: string } }).error.code).toBe('HARNESS_PATH_DENIED');
  });

  it('one escaping path among valid ones is refused as 403, not 500', async () => {
    const res = await callEvaluate('.claude/settings.local.json,../.hammoc/settings.json');
    expect(res.statusCode).toBe(403);
  });

  it('valid project-relative paths still get their verdicts', async () => {
    const res = await harnessShareScopeService.evaluate({
      projectSlug: 'p',
      relativePaths: ['.claude/settings.local.json', 'CLAUDE.md', './.mcp.json'],
    });
    expect(res.cards).toEqual({
      '.claude/settings.local.json': 'local',
      'CLAUDE.md': 'shared',
      './.mcp.json': 'shared',
    });
  });
});
