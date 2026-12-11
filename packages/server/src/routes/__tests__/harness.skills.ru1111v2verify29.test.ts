/**
 * RU-11.1.1 v2 verify29 신규-A (verdict #44): a skill folder the list reports as
 * malformed (no card) must be removable through the product — DELETE /skills/:name
 * removes one project / user skill folder, refuses plugin skills and folders that
 * are not skills, and takes only the link (never its target) when the folder is a link.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';

vi.mock('../../services/projectService.js', () => ({
  projectService: {
    resolveOriginalPath: vi.fn(),
  },
}));
vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
}));

import harnessRoutes from '../harness.js';
import { projectService } from '../../services/projectService.js';

const mockResolve = vi.mocked(projectService.resolveOriginalPath);

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** A skill folder whose SKILL.md has no frontmatter (listed as malformed), plus one bundle file. */
async function seedMalformedSkill(skillsDir: string, name: string): Promise<string> {
  const root = path.join(skillsDir, name);
  await fs.mkdir(path.join(root, 'references'), { recursive: true });
  await fs.writeFile(path.join(root, 'SKILL.md'), '# s\n', 'utf-8');
  await fs.writeFile(path.join(root, 'references', 'note.md'), 'note', 'utf-8');
  return root;
}

describe('DELETE /api/harness/skills/:name (RU-11.1.1 v2 verify29 신규-A)', () => {
  let app: express.Application;
  let userRoot: string;
  let projectRoot: string;
  let outside: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'h-sk-del-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'h-sk-del-proj-'));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'h-sk-del-out-'));
    await fs.mkdir(path.join(projectRoot, '.claude', 'skills'), { recursive: true });
    await fs.mkdir(path.join(userRoot, 'skills'), { recursive: true });
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = userRoot;
    mockResolve.mockResolvedValue(projectRoot);

    app = express();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => {
      req.t = (key: string) => key;
      req.language = 'en';
      next();
    });
    app.use('/api/harness', harnessRoutes);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HARNESS_HOME_OVERRIDE;
    await fs.rm(userRoot, { recursive: true, force: true });
    await fs.rm(projectRoot, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('removes a malformed user-scope skill folder with its files; the next list has no malformed entry', async () => {
    const root = await seedMalformedSkill(path.join(userRoot, 'skills'), 's1');
    const before = await request(app).get('/api/harness/skills');
    expect(before.body.malformed.map((m: { absoluteRoot: string }) => m.absoluteRoot)).toContain(root);

    const res = await request(app).delete('/api/harness/skills/s1?scope=user');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(await exists(root)).toBe(false);

    const after = await request(app).get('/api/harness/skills');
    expect(after.body.malformed).toEqual([]);
  });

  it('removes a malformed project-scope skill folder', async () => {
    const root = await seedMalformedSkill(path.join(projectRoot, '.claude', 'skills'), 'p1');
    const res = await request(app).delete('/api/harness/skills/p1?scope=project&projectSlug=slug');
    expect(res.status).toBe(200);
    expect(await exists(root)).toBe(false);
  });

  it('refuses a project-scope delete without a projectSlug (400)', async () => {
    const root = await seedMalformedSkill(path.join(projectRoot, '.claude', 'skills'), 'p1');
    const res = await request(app).delete('/api/harness/skills/p1?scope=project');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
    expect(await exists(root)).toBe(true);
  });

  it('refuses plugin scope (400) — plugin skills are read-only', async () => {
    const res = await request(app).delete('/api/harness/skills/s1?scope=plugin&pluginKey=x%40y');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  it('refuses a folder with no SKILL.md (404) and leaves it in place', async () => {
    const root = path.join(userRoot, 'skills', 'notaskill');
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, 'README.md'), 'x', 'utf-8');
    const res = await request(app).delete('/api/harness/skills/notaskill?scope=user');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('HARNESS_SKILL_NOT_FOUND');
    expect(await exists(root)).toBe(true);
  });

  it('404 for a skill that does not exist', async () => {
    const res = await request(app).delete('/api/harness/skills/missing?scope=user');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('HARNESS_SKILL_NOT_FOUND');
  });

  it('refuses traversal and separators in the name and removes nothing', async () => {
    await seedMalformedSkill(path.join(userRoot, 'skills'), 's1');
    // A literal `..` segment never reaches the route — URL clients fold it away — so the
    // screen is checked with names that do arrive: encoded separators, a trailing dot
    // (`..` / `.` end with one), an OS-reserved character.
    for (const name of ['a%2Fb', 'a%5Cb', 'x.', 'foo%7Cbar']) {
      const res = await request(app).delete(`/api/harness/skills/${name}?scope=user`);
      expect({ name, status: res.status, code: res.body?.error?.code })
        .toEqual({ name, status: 403, code: 'HARNESS_PATH_DENIED' });
    }
    expect(await exists(path.join(userRoot, 'skills', 's1', 'SKILL.md'))).toBe(true);
    expect(await exists(path.join(userRoot, 'skills'))).toBe(true);
  });

  it('a user-scope skill that is a link: only the link goes, the folder it points to and its files stay', async () => {
    const target = await seedMalformedSkill(outside, 'real');
    const link = path.join(userRoot, 'skills', 'linked');
    // A junction on Windows (the kind that once took its target with it), a dir symlink elsewhere.
    await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');

    const res = await request(app).delete('/api/harness/skills/linked?scope=user');
    expect(res.status).toBe(200);
    expect(await exists(link)).toBe(false);
    expect(await exists(path.join(target, 'SKILL.md'))).toBe(true);
    expect(await exists(path.join(target, 'references', 'note.md'))).toBe(true);
  });
});
