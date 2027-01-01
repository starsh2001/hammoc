/**
 * Story 66.3 (AC 7): a project move — done, then undone — is seen by the very next list read of
 * a project service that remembered the project before the move. The move runs through the
 * production relocation service with the REAL bundled agent-repo-move (as
 * projectRelocationService.bundled.test.ts); the home is the worker's sandbox (vitest.setup.ts).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const home = os.homedir(); // the per-worker sandbox
process.env.CODEX_HOME = path.join(home, '.codex');
delete process.env.HAMMOC_HOME_OVERRIDE;

const { getProjectRelocationService } = await import('../projectRelocationService.js');
const { projectService } = await import('../projectService.js');
const { relocationGate } = await import('../projectRelocationGate.js');
const { encodeClaudeProjectSlug } = await import('../../utils/claudeProjectSlug.js');
const { resetSessionsIndexCacheForTests } = await import('../../utils/sessionsIndexCache.js');

type Service = typeof projectService;

const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'scan-reuse-move-'));
const fromPath = path.join(base, 'Repos', 'MyApp');
const toPath = path.join(base, 'moved', 'my-app');
const fromSlug = encodeClaudeProjectSlug(fromPath);

let restSeq = 0;
async function restTree(p: string): Promise<void> {
  let st;
  try {
    st = await fsp.lstat(p);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) for (const name of await fsp.readdir(p)) await restTree(path.join(p, name));
  const at = new Date(Date.UTC(2025, 0, 1) + ++restSeq * 1000);
  await fsp.utimes(p, at, at);
}

/** The disk at rest — trusted stamps, so what the list makes is remembered. */
async function rest(): Promise<void> {
  for (const top of [base, projectService.getClaudeProjectsDir(), path.join(home, '.hammoc'), path.join(home, '.agent-repo-move')]) await restTree(top);
}

async function freshList() {
  resetSessionsIndexCacheForTests();
  return new (projectService.constructor as new () => Service)().scanProjects();
}

beforeAll(async () => {
  fs.mkdirSync(fromPath, { recursive: true });
  fs.mkdirSync(path.dirname(toPath), { recursive: true });
  fs.writeFileSync(path.join(fromPath, 'a.txt'), 'hello\n');
  await projectService.createProject({ path: fromPath, methodology: 'none' });
  const transcript = path.join(projectService.getClaudeProjectsDir(), fromSlug, 's1.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', cwd: fromPath, sessionId: 's1', message: { role: 'user', content: 'hi' } })}\n`);
  await getProjectRelocationService(); // warm the lazily wired service (dynamic imports)
}, 120_000);

afterAll(() => {
  vi.restoreAllMocks();
  relocationGate.resetForTests();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('Story 66.3 — a move and its undo are seen by the next list read (AC 7)', { timeout: 120_000 }, () => {
  let journalId = '';
  let toSlug = '';

  it('the list remembered the project before the move', async () => {
    await rest();
    await projectService.scanProjects();
    await rest();
    await projectService.scanProjects();
    const made = vi.spyOn(projectService, 'parseSessionsIndex');
    const listed = await projectService.scanProjects();
    expect(made).not.toHaveBeenCalled();
    made.mockRestore();
    expect(listed.some((p) => p.originalPath === fromPath)).toBe(true);
  });

  it('after the move: the new path, not the old one — as a new instance lists it', async () => {
    const service = await getProjectRelocationService();
    const started = await service.apply(fromSlug, { to: toPath });
    expect(started).toMatchObject({ started: true });
    const run = await service.waitFor(started.relocationId!, 60_000);
    expect(run?.status).toBe('succeeded');
    journalId = run!.result!.journalId;
    toSlug = run!.result!.toSlug;

    const listed = await projectService.scanProjects();
    expect(listed.some((p) => p.originalPath === toPath)).toBe(true);
    expect(listed.some((p) => p.originalPath === fromPath)).toBe(false);
    expect(listed).toEqual(await freshList());
    expect((await projectService.resolveProjectInfo(toSlug))?.originalPath).toBe(toPath);
    expect(await projectService.resolveProjectInfo(fromSlug)).toBeNull();
  });

  it('after the undo: the old path again — as a new instance lists it', async () => {
    const service = await getProjectRelocationService();
    const started = await service.undo(journalId);
    expect(started).toMatchObject({ started: true });
    const run = await service.waitFor(started.relocationId!, 60_000);
    expect(run?.status).toBe('succeeded');

    const listed = await projectService.scanProjects();
    expect(listed.some((p) => p.originalPath === fromPath)).toBe(true);
    expect(listed.some((p) => p.originalPath === toPath)).toBe(false);
    expect(listed).toEqual(await freshList());
    expect(await projectService.resolveOriginalPath(fromSlug)).toBe(fromPath);
  });
});
