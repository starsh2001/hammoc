/**
 * RU-09.1.2 v2 verify36 new-A — a project move on a server whose Claude config folder is not set
 * apart by CLAUDE_CONFIG_DIR (the default). The engine keeps its global config `.claude.json` in
 * the home there, so the bundled agent-repo-move must rekey that file's project entry (local MCP
 * servers, allowed tools, the trust answer) to the new path. Naming `<home>/.claude` to the tool
 * as its config folder sends it looking inside that folder instead. Real tool, real services; the
 * home is the suite's sandbox (vitest.setup.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = os.homedir(); // the per-worker sandbox
delete process.env.CLAUDE_CONFIG_DIR;
process.env.CODEX_HOME = path.join(home, '.codex');
delete process.env.HAMMOC_HOME_OVERRIDE;

const { getProjectRelocationService } = await import('../projectRelocationService.js');
const { projectService } = await import('../projectService.js');
const { relocationGate } = await import('../projectRelocationGate.js');
const { encodeClaudeProjectSlug } = await import('../../utils/claudeProjectSlug.js');
const { productionHomes } = await import('../../utils/hammocSelfRoots.js');

const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ru0912-36a-'));
const fromPath = path.join(base, 'Repos', 'MyApp');
const toPath = path.join(base, 'moved', 'my-app');
const fromSlug = encodeClaudeProjectSlug(fromPath);
const past = new Date('2026-01-02T03:04:05Z');
const engineConfig = path.join(home, '.claude.json');
const entry = { mcpServers: { local: { command: 'node', args: ['server.js'] } }, allowedTools: ['Bash(ls)'], hasTrustDialogAccepted: true };

beforeAll(async () => {
  fs.mkdirSync(fromPath, { recursive: true });
  fs.mkdirSync(path.dirname(toPath), { recursive: true });
  fs.writeFileSync(path.join(fromPath, 'a.txt'), 'hello\n');
  await projectService.createProject({ path: fromPath, methodology: 'none' });
  const dir = path.join(projectService.getClaudeProjectsDir(), fromSlug);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 's1.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', cwd: fromPath, sessionId: 's1', message: { role: 'user', content: 'hi' } })}\n`);
  fs.utimesSync(file, past, past);
  fs.writeFileSync(engineConfig, JSON.stringify({ projects: { [fromPath]: entry } }, null, 2));
  await getProjectRelocationService(); // warm the lazily wired service (dynamic imports)
}, 120_000);

afterAll(() => {
  relocationGate.resetForTests();
  fs.rmSync(engineConfig, { force: true });
  fs.rmSync(base, { recursive: true, force: true });
});

describe('RU-09.1.2 v2 verify36 new-A — the move rekeys ~/.claude.json on a default server', { timeout: 120_000 }, () => {
  it('names no Claude config folder while CLAUDE_CONFIG_DIR is unset, and the set one when it is', () => {
    expect(productionHomes()).not.toHaveProperty('claudeHome');
    process.env.CLAUDE_CONFIG_DIR = path.join(home, 'claude-alt');
    try {
      expect(productionHomes().claudeHome).toBe(path.join(home, 'claude-alt'));
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
  });

  it('a move carries the project entry of ~/.claude.json to the new path', async () => {
    const service = await getProjectRelocationService();
    const started = await service.apply(fromSlug, { to: toPath });
    expect(started).toMatchObject({ started: true });
    const run = await service.waitFor(started.relocationId!, 60_000);
    expect(run?.status).toBe('succeeded');

    const projects = (JSON.parse(fs.readFileSync(engineConfig, 'utf8')) as { projects: Record<string, unknown> }).projects;
    expect(projects[toPath]).toEqual(entry);
    expect(projects).not.toHaveProperty([fromPath]);
    expect(fs.existsSync(path.join(home, '.claude', '.claude.json'))).toBe(false);
  });
});
