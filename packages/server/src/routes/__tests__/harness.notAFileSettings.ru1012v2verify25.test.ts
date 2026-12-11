/**
 * RU-10.1.2 v2 verify25 #33: a folder where a settings file goes (`.claude/settings.local.json`,
 * `.claude/settings.json`, `~/.claude/settings.json`) is a layer the engine passes over — it
 * says nothing and the other layers merge (measured with the bundled CLI's
 * `plugin list --json`: exit 0). The harness panels read it the same way: the hook, MCP,
 * command, plugin and output style lists answer 200 to the request the panel sends, the
 * plugin state comes from the other layers, the folder is named, and a write to it is refused.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(() => ({
    initializationResult: () => Promise.resolve({ output_style: 'default', available_output_styles: ['default'] }),
    return: async () => undefined,
  })),
}));
vi.mock('../../services/projectService.js', () => ({
  projectService: { resolveOriginalPath: vi.fn() },
}));
vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => ({ to: () => ({ emit: () => {} }) }),
}));

import harnessRoutes from '../harness.js';
import { projectService } from '../../services/projectService.js';
import { readAllPermissionSettings, patchPermissionSettings } from '../../services/harnessPermissionsService.js';

const KEY = 'p1@mk';
const PROJECT_KEY = 'p2@mk';
const SLUG = 'proj';

describe('RU-10.1.2 v2 verify25 #33 — a folder in a settings file place', () => {
  let app: express.Application;
  let tmpHome: string;
  let project: string;
  const projectSettings = () => path.join(project, '.claude', 'settings.json');
  const localSettings = () => path.join(project, '.claude', 'settings.local.json');
  const writeJson = async (file: string, data: unknown) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(data, null, 2), 'utf-8');
  };
  const get = (route: string) => request(app).get(`/api/harness/${route}`).query({ projectSlug: SLUG });
  const pluginCard = async (key: string) => {
    const res = await get('plugins');
    expect(res.status).toBe(200);
    return { body: res.body, card: res.body.cards.find((c: { key: string }) => c.key === key) };
  };

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'notafile-home-'));
    project = await fs.mkdtemp(path.join(os.tmpdir(), 'notafile-project-'));
    process.env.HAMMOC_HARNESS_HOME_OVERRIDE = tmpHome;
    vi.mocked(projectService.resolveOriginalPath).mockResolvedValue(project);
    // A user install of p1 and a project install of p2 — each with a plugin root.
    const p1 = path.join(tmpHome, 'plugins', 'cache', 'mk', 'p1', '1');
    const p2 = path.join(tmpHome, 'plugins', 'cache', 'mk', 'p2', '1');
    await writeJson(path.join(tmpHome, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {
        [KEY]: [{ scope: 'user', installPath: p1, version: '1' }],
        [PROJECT_KEY]: [{ scope: 'project', installPath: p2, version: '1', projectPath: project }],
      },
    });
    await writeJson(path.join(p1, '.claude-plugin', 'plugin.json'), { name: 'p1' });
    await writeJson(path.join(p2, '.claude-plugin', 'plugin.json'), { name: 'p2' });
    await writeJson(path.join(tmpHome, 'settings.json'), { enabledPlugins: { [KEY]: true } });
    // The folder where the local settings file goes.
    await fs.mkdir(localSettings(), { recursive: true });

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
    await fs.rm(tmpHome, { recursive: true, force: true });
    await fs.rm(project, { recursive: true, force: true });
  });

  it('the hook, MCP, command, plugin and output style lists all answer 200', async () => {
    await writeJson(projectSettings(), { enabledPlugins: {} });
    for (const route of ['hooks', 'mcps', 'commands', 'plugins', 'output-styles', 'transcript-retention']) {
      const res = await get(route);
      expect({ route, status: res.status }).toEqual({ route, status: 200 });
    }
    // The hook panel names the folder among the files it could not read.
    const hooks = await get('hooks');
    // Marked as a folder in structure, not only by the reason text (RU-11.3 v2 verify21 신규-A).
    expect(hooks.body.malformed).toContainEqual(expect.objectContaining({ absoluteFile: localSettings(), reason: 'not a file', notAFile: true }));
    // The plugin panel names it too.
    const { body } = await pluginCard(KEY);
    expect(body.notAFile).toEqual([localSettings()]);
  });

  it('the other layers decide the plugin — the project turning it off, then on (the measured two cases)', async () => {
    await writeJson(projectSettings(), { enabledPlugins: { [KEY]: false } });
    expect((await pluginCard(KEY)).card).toMatchObject({ enabled: false, settingsScope: 'project' });
    await writeJson(projectSettings(), { enabledPlugins: { [KEY]: true } });
    expect((await pluginCard(KEY)).card).toMatchObject({ enabled: true, settingsScope: 'project' });
  });

  it('with the project settings file a folder too, the user file decides and every list still renders', async () => {
    await fs.mkdir(projectSettings(), { recursive: true });
    for (const route of ['hooks', 'mcps', 'commands', 'plugins', 'output-styles', 'transcript-retention']) {
      expect((await get(route)).status).toBe(200);
    }
    const { body, card } = await pluginCard(KEY);
    expect(card).toMatchObject({ enabled: true, settingsScope: 'user' });
    expect(body.notAFile).toEqual([localSettings(), projectSettings()]);
    const perms = await readAllPermissionSettings(SLUG);
    expect(perms.find((f) => f.scope === 'local')).toMatchObject({ unreadable: true });
    expect(perms.find((f) => f.scope === 'project')).toMatchObject({ unreadable: true });
  });

  it('a write to the folder is refused, not made', async () => {
    await fs.mkdir(projectSettings(), { recursive: true });
    // The project install's card routes its toggle to the project settings file.
    const { card } = await pluginCard(PROJECT_KEY);
    expect(card).toMatchObject({ enabled: false, settingsScope: 'project' });
    const toggle = await request(app)
      .post('/api/harness/plugins/toggle')
      .query({ projectSlug: SLUG })
      .send({ key: card.key, enabled: true, expectedMtime: card.settingsMtime, expectedVersion: card.settingsVersion, settingsScope: card.settingsScope });
    expect(toggle.status).toBe(404);
    expect(toggle.body.error.code).toBe('HARNESS_NOT_A_FILE');

    const style = await request(app)
      .put('/api/harness/output-styles/active')
      .query({ projectSlug: SLUG })
      .send({ target: 'local', style: 'Concise' });
    expect(style.body.error?.code).toBe('HARNESS_NOT_A_FILE');

    await expect(patchPermissionSettings({ scope: 'local', projectSlug: SLUG, permissions: { allow: ['Bash(ls)'] } }))
      .rejects.toMatchObject({ code: 'HARNESS_NOT_A_FILE' });
    expect((await fs.stat(localSettings())).isDirectory()).toBe(true);
    expect((await fs.stat(projectSettings())).isDirectory()).toBe(true);
  });
});
