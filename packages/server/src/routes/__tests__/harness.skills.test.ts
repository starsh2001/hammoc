/**
 * Story 28.2: supertest integration for /api/harness/skills routes.
 * Covers the 200 / 400 / 403 / 404 / 409 envelopes for the 5 endpoint family.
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
const PLUGIN_KEY = 'demo-plugin@market';

async function writeSkill(
  root: string,
  name: string,
  options: { description?: string; body?: string; bundle?: Record<string, string> } = {},
): Promise<void> {
  const dir = path.join(root, 'skills', name);
  await fs.mkdir(dir, { recursive: true });
  const fm = `name: ${name}\ndescription: ${options.description ?? `Skill ${name}`}\n`;
  const content = `---\n${fm}---\n${options.body ?? `# ${name}\n`}`;
  await fs.writeFile(path.join(dir, 'SKILL.md'), content, 'utf-8');
  if (options.bundle) {
    for (const [rel, body] of Object.entries(options.bundle)) {
      const abs = path.join(dir, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, body);
    }
  }
}

async function writeInstalledPluginsCatalog(userRoot: string, installPath: string): Promise<void> {
  const file = path.join(userRoot, 'plugins', 'installed_plugins.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
    JSON.stringify(
      {
        version: 2,
        plugins: {
          [PLUGIN_KEY]: [
            {
              scope: 'user',
              installPath,
              version: 'a',
              gitCommitSha: 'a',
              installedAt: '2026-04-01T00:00:00Z',
              lastUpdated: '2026-04-01T00:00:00Z',
            },
          ],
        },
      },
      null,
      2,
    ),
    'utf-8',
  );
}

describe('Harness skill routes (supertest)', () => {
  let app: express.Application;
  let userRoot: string;
  let projectRoot: string;
  let pluginRoot: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    userRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'h-skill-user-'));
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'h-skill-proj-'));
    pluginRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'h-skill-plug-'));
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
    await fs.rm(pluginRoot, { recursive: true, force: true });
  });

  it('GET /skills returns merged sources from all 3 scopes', async () => {
    await writeSkill(path.join(projectRoot, '.claude'), 'shared');
    await writeSkill(userRoot, 'shared');
    await writeInstalledPluginsCatalog(userRoot, pluginRoot);
    await writeSkill(pluginRoot, 'shared');

    const res = await request(app).get('/api/harness/skills').query({ projectSlug: 'slug' });

    expect(res.status).toBe(200);
    const card = res.body.cards.find((c: { name: string }) => c.name === 'shared');
    expect(card.sources).toHaveLength(3);
    expect(card.activeScope).toBe('project');
  });

  it('GET /skills/:name returns body and bundle entries', async () => {
    await writeSkill(userRoot, 'demo', { bundle: { 'references/notes.md': 'notes' } });

    const res = await request(app)
      .get('/api/harness/skills/demo')
      .query({ scope: 'user' });

    expect(res.status).toBe(200);
    expect(res.body.frontmatter.name).toBe('demo');
    expect(res.body.bundleEntries.find((e: { relativePath: string }) => e.relativePath === 'references/notes.md')).toBeDefined();
  });

  it('GET /skills/:name → 404 SKILL_NOT_FOUND when missing', async () => {
    const res = await request(app)
      .get('/api/harness/skills/ghost')
      .query({ scope: 'user' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('HARNESS_SKILL_NOT_FOUND');
  });

  it('PUT /skills/:name → 200 success on body-only update', async () => {
    await writeSkill(userRoot, 'demo');
    const read = await request(app).get('/api/harness/skills/demo').query({ scope: 'user' });

    const put = await request(app)
      .put('/api/harness/skills/demo')
      .query({ scope: 'user' })
      .send({ body: '# new body\n', expectedMtime: read.body.skillMdMtime });
    expect(put.status).toBe(200);
    expect(put.body.success).toBe(true);
  });

  it('PUT /skills/:name → 409 STALE_WRITE with details.currentMtime', async () => {
    await writeSkill(userRoot, 'demo');
    const put = await request(app)
      .put('/api/harness/skills/demo')
      .query({ scope: 'user' })
      .send({ body: '# new\n', expectedMtime: '1999-01-01T00:00:00.000Z' });
    expect(put.status).toBe(409);
    expect(put.body.error.code).toBe('HARNESS_STALE_WRITE');
    expect(typeof put.body.error.details.currentMtime).toBe('string');
  });

  it('POST /skills/copy → 200 with file count and finalName', async () => {
    await writeSkill(userRoot, 'src', { bundle: { 'references/a.md': 'a' } });
    const res = await request(app)
      .post('/api/harness/skills/copy')
      .send({
        sourceScope: 'user',
        sourceName: 'src',
        targetScope: 'project',
        targetProjectSlug: 'slug',
        targetName: 'src',
        onConflict: 'overwrite',
      });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.copied).toBeGreaterThan(0);
  });

  it('POST /skills/copy → 400 when targetScope=plugin', async () => {
    const res = await request(app)
      .post('/api/harness/skills/copy')
      .send({
        sourceScope: 'user',
        sourceName: 'src',
        targetScope: 'plugin',
        targetName: 'src',
        onConflict: 'overwrite',
      });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  it('POST /skills/copy → 400 on reserved-character name', async () => {
    await writeSkill(userRoot, 'src');
    const res = await request(app)
      .post('/api/harness/skills/copy')
      .send({
        sourceScope: 'user',
        sourceName: 'src',
        targetScope: 'user',
        targetName: 'inva|lid',
        onConflict: 'overwrite',
      });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  it('POST /skills/copy → 409 when rename mode collides too', async () => {
    await writeSkill(userRoot, 'src');
    await writeSkill(path.join(projectRoot, '.claude'), 'src-renamed');
    const res = await request(app)
      .post('/api/harness/skills/copy')
      .send({
        sourceScope: 'user',
        sourceName: 'src',
        targetScope: 'project',
        targetProjectSlug: 'slug',
        targetName: 'src-renamed',
        onConflict: 'rename',
      });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HARNESS_SKILL_NAME_CONFLICT');
  });

  it('GET /skills/:name → 403 PATH_DENIED on reserved-char name', async () => {
    // %7C decodes to '|', which RESERVED_NAME_RE blocks as a Windows-reserved
    // character. This guards against the same family of risks as path
    // traversal — a name that escapes the skill root or encodes OS-illegal
    // segments.
    const res = await request(app)
      .get('/api/harness/skills/foo%7Cbar')
      .query({ scope: 'user' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('HARNESS_PATH_DENIED');
  });

  it('PUT /skills/:name → 403 PATH_DENIED on reserved-char name', async () => {
    const res = await request(app)
      .put('/api/harness/skills/foo%7Cbar')
      .query({ scope: 'user' })
      .send({ body: 'x', expectedMtime: '2026-01-01T00:00:00Z' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('HARNESS_PATH_DENIED');
  });

  it('PUT /skills/:name with scope=plugin is rejected at validation (Zod editableScope)', async () => {
    const res = await request(app)
      .put('/api/harness/skills/demo')
      .query({ scope: 'plugin' })
      .send({ body: 'no' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });

  it('GET /skills/:name/bundle/* reads a text bundle file', async () => {
    await writeSkill(userRoot, 'demo', { bundle: { 'references/a.md': 'hello' } });
    const res = await request(app)
      .get('/api/harness/skills/demo/bundle/references/a.md')
      .query({ scope: 'user' });
    expect(res.status).toBe(200);
    expect(res.body.content).toBe('hello');
  });

  it('PUT /skills/:name/bundle/* writes a text bundle file with mtime guard', async () => {
    await writeSkill(userRoot, 'demo', { bundle: { 'references/a.md': 'hello' } });
    const read = await request(app)
      .get('/api/harness/skills/demo/bundle/references/a.md')
      .query({ scope: 'user' });
    const res = await request(app)
      .put('/api/harness/skills/demo/bundle/references/a.md')
      .query({ scope: 'user' })
      .send({ content: 'updated', expectedMtime: read.body.mtime });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  // RU-15.1 v2 #3: a same-tick external write on a coarse-mtime volume keeps the mtime.
  it('RU-15.1 v2 #3: PUT /skills/:name and its bundle files refuse a same-mtime external write by expectedVersion', async () => {
    await writeSkill(userRoot, 'demo', { bundle: { 'references/a.md': 'hello' } });
    const skillMd = path.join(userRoot, 'skills', 'demo', 'SKILL.md');
    const bundleFile = path.join(userRoot, 'skills', 'demo', 'references', 'a.md');
    const read = await request(app).get('/api/harness/skills/demo').query({ scope: 'user' });
    const readFile = await request(app).get('/api/harness/skills/demo/bundle/references/a.md').query({ scope: 'user' });
    expect(read.body.skillMdVersion).toMatch(/^\d+:[0-9a-f]{32}$/);
    expect(readFile.body.version).toMatch(/^\d+:[0-9a-f]{32}$/);
    const external = '---\nname: demo\ndescription: external\n---\n# external\n';
    await fs.writeFile(skillMd, external, 'utf-8');
    await fs.utimes(skillMd, new Date(read.body.skillMdMtime), new Date(read.body.skillMdMtime));
    await fs.writeFile(bundleFile, 'external');
    await fs.utimes(bundleFile, new Date(readFile.body.mtime), new Date(readFile.body.mtime));
    const now = await request(app).get('/api/harness/skills/demo').query({ scope: 'user' });
    expect(now.body.skillMdMtime).toBe(read.body.skillMdMtime);

    const put = await request(app).put('/api/harness/skills/demo').query({ scope: 'user' })
      .send({ body: '# mine\n', expectedMtime: read.body.skillMdMtime, expectedVersion: read.body.skillMdVersion });
    expect(put.status).toBe(409);
    expect(put.body.error.details).toEqual({ currentMtime: read.body.skillMdMtime, currentVersion: now.body.skillMdVersion });
    expect(await fs.readFile(skillMd, 'utf-8')).toBe(external);

    const bundlePut = await request(app).put('/api/harness/skills/demo/bundle/references/a.md').query({ scope: 'user' })
      .send({ content: 'mine', expectedMtime: readFile.body.mtime, expectedVersion: readFile.body.version });
    expect(bundlePut.status).toBe(409);
    expect(bundlePut.body.error.details.currentVersion).toEqual(expect.any(String));
    expect(await fs.readFile(bundleFile, 'utf-8')).toBe('external');

    const saved = await request(app).put('/api/harness/skills/demo').query({ scope: 'user' })
      .send({ body: '# mine\n', expectedMtime: now.body.skillMdMtime, expectedVersion: now.body.skillMdVersion });
    expect(saved.status).toBe(200);
    expect(saved.body.version).toBe((await request(app).get('/api/harness/skills/demo').query({ scope: 'user' })).body.skillMdVersion);
  });

  // ----- Story 40.6 (AC5): POST /skills/bundled-toggle ---------------------

  describe('POST /skills/bundled-toggle', () => {
    let bundledSrc: string;

    beforeEach(async () => {
      bundledSrc = await fs.mkdtemp(path.join(os.tmpdir(), 'h-skill-bsrc-'));
      process.env.HAMMOC_BUNDLED_SKILLS_DIR = bundledSrc;
      const dir = path.join(bundledSrc, 'bskill');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, 'SKILL.md'),
        '---\nname: bskill\ndescription: bundled fixture\n---\nBody.\n',
        'utf-8',
      );
    });

    afterEach(async () => {
      delete process.env.HAMMOC_BUNDLED_SKILLS_DIR;
      await fs.rm(bundledSrc, { recursive: true, force: true });
    });

    it('200 — disables and re-enables a bundled skill', async () => {
      const off = await request(app)
        .post('/api/harness/skills/bundled-toggle')
        .send({ name: 'bskill', disabled: true });
      expect(off.status).toBe(200);
      expect(off.body.success).toBe(true);
      expect(typeof off.body.mtime).toBe('string');

      const on = await request(app)
        .post('/api/harness/skills/bundled-toggle')
        .send({ name: 'bskill', disabled: false, expectedMtime: off.body.mtime });
      expect(on.status).toBe(200);
      expect(on.body.success).toBe(true);
    });

    it('400 — zod rejects missing/invalid fields', async () => {
      const res = await request(app)
        .post('/api/harness/skills/bundled-toggle')
        .send({ name: 'bskill' }); // disabled missing
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');

      const res2 = await request(app)
        .post('/api/harness/skills/bundled-toggle')
        .send({ name: '../escape', disabled: true });
      expect(res2.status).toBe(400);
    });

    it('404 — non-bundled skill name is rejected', async () => {
      const res = await request(app)
        .post('/api/harness/skills/bundled-toggle')
        .send({ name: 'not-bundled', disabled: true });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('HARNESS_SKILL_NOT_FOUND');
    });

    it('RU-15.1 v2 #3: 409 — a same-mtime settings.json write is refused by expectedVersion', async () => {
      const settings = path.join(userRoot, 'settings.json');
      await fs.writeFile(settings, '{ "model": "opus" }', 'utf-8');
      const list = await request(app).get('/api/harness/skills');
      expect(list.body.settingsVersion).toMatch(/^\d+:[0-9a-f]{32}$/);
      await fs.writeFile(settings, '{ "model": "sonnet" }', 'utf-8');
      await fs.utimes(settings, new Date(list.body.settingsMtime), new Date(list.body.settingsMtime));
      const res = await request(app)
        .post('/api/harness/skills/bundled-toggle')
        .send({ name: 'bskill', disabled: true, expectedMtime: list.body.settingsMtime, expectedVersion: list.body.settingsVersion });
      expect(res.status).toBe(409);
      expect(res.body.error.details).toEqual({
        currentMtime: list.body.settingsMtime,
        currentVersion: (await request(app).get('/api/harness/skills')).body.settingsVersion,
      });
      expect(await fs.readFile(settings, 'utf-8')).toBe('{ "model": "sonnet" }');
    });

    it('409 — stale expectedMtime raises HARNESS_STALE_WRITE', async () => {
      await fs.writeFile(path.join(userRoot, 'settings.json'), '{}', 'utf-8');
      const res = await request(app)
        .post('/api/harness/skills/bundled-toggle')
        .send({ name: 'bskill', disabled: true, expectedMtime: '1999-01-01T00:00:00.000Z' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('HARNESS_STALE_WRITE');
    });
  });
});
