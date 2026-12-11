/**
 * RU-09.1.2 v2 #55 (verify35, owner answer Q3 ⓐ) — a project move on a server whose Claude config
 * folder is set apart by CLAUDE_CONFIG_DIR. The engine writes the conversations under that folder
 * and Hammoc reads them there, so the bundled agent-repo-move (0.5.11 — `claudeHome`) must rename
 * that folder's conversation history, not `<home>/.claude/projects`; and a forgotten unfinished
 * move's cleanup must find the tool's history renames in the same folder. Real tool, real
 * services; the home is the suite's sandbox (vitest.setup.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = os.homedir(); // the per-worker sandbox
const configDir = path.join(home, 'claude-alt');
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_CONFIG_DIR = configDir;
process.env.CODEX_HOME = path.join(home, '.codex');
delete process.env.HAMMOC_HOME_OVERRIDE;

const { getProjectRelocationService } = await import('../projectRelocationService.js');
const { projectService } = await import('../projectService.js');
const { relocationGate } = await import('../projectRelocationGate.js');
const { encodeClaudeProjectSlug } = await import('../../utils/claudeProjectSlug.js');
const { gatherForgottenMoveRecords } = await import('../../utils/slugRecordAside.js');

const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ru0912-55-'));
const fromPath = path.join(base, 'Repos', 'MyApp');
const toPath = path.join(base, 'moved', 'my-app');
const fromSlug = encodeClaudeProjectSlug(fromPath);
const toSlug = encodeClaudeProjectSlug(toPath);
const past = new Date('2026-01-02T03:04:05Z');
const histories = path.join(configDir, 'projects');

function writeTranscript(dir: string, cwd: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 's1.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', cwd, sessionId: 's1', message: { role: 'user', content: 'hi' } })}\n`);
  fs.utimesSync(file, past, past);
}

beforeAll(async () => {
  fs.mkdirSync(fromPath, { recursive: true });
  fs.mkdirSync(path.dirname(toPath), { recursive: true });
  fs.writeFileSync(path.join(fromPath, 'a.txt'), 'hello\n');
  await projectService.createProject({ path: fromPath, methodology: 'none' });
  expect(projectService.getClaudeProjectsDir()).toBe(histories);
  writeTranscript(path.join(histories, fromSlug), fromPath);
  await getProjectRelocationService(); // warm the lazily wired service (dynamic imports)
}, 120_000);

afterAll(() => {
  relocationGate.resetForTests();
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  fs.rmSync(base, { recursive: true, force: true });
});

describe('RU-09.1.2 v2 #55 — the move follows CLAUDE_CONFIG_DIR', { timeout: 120_000 }, () => {
  it('a move renames the conversation history under the config folder, and the project keeps its conversations', async () => {
    const service = await getProjectRelocationService();
    const started = await service.apply(fromSlug, { to: toPath });
    expect(started).toMatchObject({ started: true });
    const run = await service.waitFor(started.relocationId!, 60_000);
    expect(run?.status).toBe('succeeded');
    expect(run?.result?.toSlug).toBe(toSlug);

    expect(fs.existsSync(path.join(histories, toSlug, 's1.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(histories, fromSlug))).toBe(false);
    expect(fs.existsSync(path.join(home, '.claude', 'projects', toSlug))).toBe(false);
    // The project list (read from the config folder) shows the moved project with its conversation.
    const listed = (await projectService.scanProjects()).find((p) => p.originalPath === toPath);
    expect(listed).toBeDefined();
    expect(listed!.sessionCount).toBeGreaterThan(0);
  });

  it('a forgotten move’s rename of a conversation history under the config folder is gathered to the project’s side', async () => {
    const from = path.join(base, 'work', 'p');
    const to = path.join(base, 'work', 'q');
    const pSlug = encodeClaudeProjectSlug(from);
    const qSlug = encodeClaudeProjectSlug(to);
    // The tool renamed `<config>/projects/<p>` to `<q>`; the project folder is back at `from`.
    writeTranscript(path.join(histories, qSlug), from);
    const m = {
      id: 'forgotten-1',
      from,
      to,
      slugPairs: [{ from: pSlug, to: qSlug }],
      steps: [{ type: 'rename' as const, from: path.join(histories, pSlug), to: path.join(histories, qSlug), state: 'done' as const, undone: false, sourceKept: false }],
      backupForgotten: true,
    };

    expect(await gatherForgottenMoveRecords(m, 'from')).toBeNull();
    expect(fs.existsSync(path.join(histories, pSlug, 's1.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(histories, qSlug))).toBe(false);
  });
});
