/**
 * Story BS-35 — the relocation end to end with the REAL bundled agent-repo-move.
 *
 * A temp project with a Claude project folder, a transcript, a paused runner instance
 * (meta.json with an old mtime = its pause episode) and two schedule reservations is
 * moved through the production service, then the move is undone. The home is the test
 * suite's sandbox (vitest.setup.ts); CODEX_HOME is pinned inside it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = os.homedir(); // the per-worker sandbox
process.env.CODEX_HOME = path.join(home, '.codex');
delete process.env.HAMMOC_HOME_OVERRIDE;

const { getProjectRelocationService } = await import('../projectRelocationService.js');
const { projectService } = await import('../projectService.js');
const { sharedScriptRunnerRegistry } = await import('../scriptRunner/scriptRunnerRegistry.js');
const { CheckpointStore } = await import('../scriptRunner/checkpointStore.js');
const { runnerInstanceEpisode } = await import('../../utils/runnerEpisode.js');
const { relocationGate } = await import('../projectRelocationGate.js');
const { encodeClaudeProjectSlug } = await import('../../utils/claudeProjectSlug.js');
const { dashboardService } = await import('../dashboardService.js');

const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'bs35-'));
const fromPath = path.join(base, 'Repos', 'MyApp');
const toPath = path.join(base, 'moved', 'my-app');
const fromSlug = encodeClaudeProjectSlug(fromPath);
const past = new Date('2026-01-02T03:04:05Z');
const ledgerFile = path.join(home, '.hammoc', 'prompt-schedule.json');

function readLedger(): { entries: Array<{ id: string; target: Record<string, unknown> }> } {
  return JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
}

beforeAll(async () => {
  fs.mkdirSync(fromPath, { recursive: true });
  fs.mkdirSync(path.dirname(toPath), { recursive: true });
  fs.writeFileSync(path.join(fromPath, 'a.txt'), 'hello\n');
  await projectService.createProject({ path: fromPath, methodology: 'none' });

  const slugDir = path.join(projectService.getClaudeProjectsDir(), fromSlug);
  const transcript = path.join(slugDir, 's1.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', cwd: fromPath, sessionId: 's1', message: { role: 'user', content: 'hi' } })}\n`);
  fs.utimesSync(transcript, past, past);

  const store = new CheckpointStore(fromSlug, 'inst1');
  store.init({ scriptName: null, displayName: 'ad-hoc #1', createdAt: past.toISOString(), state: 'created', initialSource: 'return 1;' });
  store.updateState('paused', 'paused by the user');
  const meta = path.join(home, '.hammoc', 'script-runner', fromSlug, 'inst1', 'meta.json');
  fs.utimesSync(meta, past, past);
  sharedScriptRunnerRegistry.restore(fromSlug);
  await getProjectRelocationService(); // warm the lazily wired service (dynamic imports)

  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  fs.writeFileSync(ledgerFile, JSON.stringify({
    entries: [
      { id: 'r1', prompt: 'x', target: { kind: 'runner-resume', projectSlug: fromSlug, instanceId: 'inst1', episode: Math.floor(past.getTime()) }, recurrence: { kind: 'once', at: Date.now() + 3_600_000 }, nextFireAt: Date.now() + 3_600_000, permissionMode: 'default', origin: 'user', status: 'active', createdAt: Date.now(), timezone: 'UTC' },
      { id: 's1', prompt: 'y', target: { kind: 'new-session', projectSlug: fromSlug, workingDirectory: fromPath }, recurrence: { kind: 'once', at: Date.now() + 3_600_000 }, nextFireAt: Date.now() + 3_600_000, permissionMode: 'default', origin: 'user', status: 'active', createdAt: Date.now(), timezone: 'UTC' },
    ],
  }, null, 2));
}, 120_000);

afterAll(() => {
  relocationGate.resetForTests();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('project relocation with the bundled tool', { timeout: 120_000 }, () => {
  let toSlug = '';
  let journalId = '';

  it('previews the move without changing anything', async () => {
    const service = await getProjectRelocationService();
    const res = await service.plan(fromSlug, toPath);
    expect(res.rejected).toBeUndefined();
    const plan = res.plan!;
    expect(plan.fromPath).toBe(fromPath);
    expect(plan.toPath).toBe(toPath);
    expect(plan.canApply).toBe(true);
    expect(plan.needsConfirmation).toBe(false);
    expect(plan.backupBytes).toBeGreaterThan(0);
    expect(plan.providers.map((p) => p.provider)).toEqual(expect.arrayContaining(['repo', 'claude', 'hammoc']));
    // Hammoc answers "a Hammoc server is running" for itself (AC4).
    expect(plan.notes.some((n) => n.code === 'HAMMOC_SERVER_RUNNING' || n.code === 'HAMMOC_RESTART_NEEDED')).toBe(false);
    expect(fs.existsSync(fromPath)).toBe(true);
    expect(fs.existsSync(toPath)).toBe(false);
    toSlug = plan.toSlug;
  });

  it('moves the folder and every record, and reloads the paused runner under the new slug', async () => {
    const service = await getProjectRelocationService();
    const episodeBefore = runnerInstanceEpisode(fromSlug, 'inst1');
    await dashboardService.getStatus(); // a screen read the dashboard status just before the move
    const started = await service.apply(fromSlug, { to: toPath });
    expect(started).toMatchObject({ started: true });
    const run = await service.waitFor(started.relocationId!, 60_000);
    expect(run?.status).toBe('succeeded');
    expect(run?.result?.toSlug).toBe(toSlug);
    journalId = run!.result!.journalId;

    // the project list shows the new path
    const projects = await projectService.scanProjects();
    expect(projects.some((p) => p.originalPath === toPath)).toBe(true);
    expect(projects.some((p) => p.originalPath === fromPath)).toBe(false);

    // RU-09.1.2 verify11 new-A: the screens re-read the dashboard status on `project:relocated` —
    // however soon after the read before the move, they get the moved set, not that snapshot.
    const cached = (dashboardService as unknown as { statusCache: { timestamp: number } | null }).statusCache;
    if (cached) cached.timestamp = Date.now(); // as if the move ended within the cache's 5 seconds
    const rows = (await dashboardService.getStatus()).projects;
    expect(rows.some((r) => r.projectSlug === toSlug)).toBe(true);
    expect(rows.some((r) => r.projectSlug === fromSlug)).toBe(false);

    // the paused runner is listed under the new slug with the same pause episode
    const listed = sharedScriptRunnerRegistry.list(toSlug);
    expect(listed.map((d) => [d.instanceId, d.state])).toEqual([['inst1', 'paused']]);
    expect(sharedScriptRunnerRegistry.list(fromSlug)).toEqual([]);
    expect(runnerInstanceEpisode(toSlug, 'inst1')).toBe(episodeBefore);

    // the reservations point at the new slug and path
    const ledger = readLedger();
    expect(ledger.entries.find((e) => e.id === 'r1')!.target).toMatchObject({ projectSlug: toSlug, instanceId: 'inst1' });
    expect(ledger.entries.find((e) => e.id === 's1')!.target).toMatchObject({ projectSlug: toSlug, workingDirectory: toPath });

    // the window is open again
    expect(relocationGate.isActive()).toBe(false);
  });

  it('reports the move as the last one of the project, and undoes it', async () => {
    const service = await getProjectRelocationService();
    const records = await service.list({ projectSlug: toSlug });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ journalId, fromPath, toPath, status: 'done', undoable: true });

    const started = await service.undo(journalId);
    expect(started).toMatchObject({ started: true });
    const run = await service.waitFor(started.relocationId!, 60_000);
    expect(run?.status).toBe('succeeded');
    expect(run?.result).toMatchObject({ kind: 'undo', toSlug: fromSlug, toPath: fromPath });

    expect(fs.existsSync(path.join(fromPath, 'a.txt'))).toBe(true);
    expect(fs.existsSync(toPath)).toBe(false);
    expect((await projectService.scanProjects()).some((p) => p.originalPath === fromPath)).toBe(true);
    expect(sharedScriptRunnerRegistry.list(fromSlug).map((d) => d.state)).toEqual(['paused']);
    expect(readLedger().entries.find((e) => e.id === 's1')!.target).toMatchObject({ projectSlug: fromSlug, workingDirectory: fromPath });
    expect(relocationGate.isActive()).toBe(false);
  });
});
