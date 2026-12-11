/**
 * RU-09.1.1 v2 #38 — a long path's records under the name Hammoc wrote before it shortened long
 * names like the engine. Claude Code names a project folder whose slug is over 200 characters
 * "first 200 + '-' + hash"; Hammoc used to write the whole slug. After the rule change Hammoc
 * reads the engine's name, so what it kept under the old one — its Claude project folder (the
 * sessions index with Codex entries), runner records, schedules, guarded baseline — is brought to
 * the engine's name by the bundled tool's records-only move (agent-repo-move 0.5.3). Real tool,
 * real services; the home is the suite's sandbox (vitest.setup.ts).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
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
const { relocationGate } = await import('../projectRelocationGate.js');
const { guardedBaselineService } = await import('../guardedBaselineService.js');
const { ptyService } = await import('../ptyService.js');
const { encodeClaudeProjectSlug, legacyClaudeProjectSlugs, projectSlugKey } = await import('../../utils/claudeProjectSlug.js');
const { localBackupDir, resolveMethodologyArchiveRoot } = await import('../../utils/harnessPaths.js');
const { forgottenMoveSettlesIdle } = await import('../../utils/slugRecordAside.js');
const { loadAgentRepoMove } = await import('../agentRepoMoveBundle.js');
const { productionHomes } = await import('../../utils/hammocSelfRoots.js');

const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'slug38-'));
const projectPath = path.join(base, 'Repos', 'a'.repeat(60), 'b'.repeat(60), 'c'.repeat(60), 'App');
const engineSlug = encodeClaudeProjectSlug(projectPath);
const [legacySlug] = legacyClaudeProjectSlugs(projectPath);
const past = new Date('2026-01-02T03:04:05Z');
const projectsDir = () => projectService.getClaudeProjectsDir();
const ledgerFile = path.join(home, '.hammoc', 'prompt-schedule.json');

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

/** A finished move's journal as a server that went down before writing it finished left it: in progress, its process gone. */
function cutOffJournal(journalId: string): void {
  const file = path.join(home, '.agent-repo-move', 'journal', journalId, 'journal.json');
  const journal = JSON.parse(fs.readFileSync(file, 'utf8'));
  journal.status = 'in-progress';
  journal.meta.pid = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(file, JSON.stringify(journal, null, 2));
}

/** The owner record as an earlier version left it: the spelling that read the folder first. */
function spellOwner(dir: string, spelling: string): void {
  writeJson(path.join(dir, 'owner.json'), { version: 1, path: spelling });
}

beforeAll(async () => {
  expect(legacySlug).not.toBeNull();
  expect(engineSlug.length).toBeLessThanOrEqual(208);
  fs.mkdirSync(projectPath, { recursive: true });

  // The project as Hammoc kept it before the rule: its index (with a Codex entry) under the old name …
  writeJson(path.join(projectsDir(), legacySlug, 'sessions-index.json'), {
    originalPath: projectPath,
    entries: [{ sessionId: 'codex-1', projectPath, engine: 'codex' }],
    _generatedBy: 'hammoc',
  });
  // … and the engine's conversation under the engine's name.
  const transcript = path.join(projectsDir(), engineSlug, 's1.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', cwd: projectPath, sessionId: 's1', message: { role: 'user', content: 'hi' } })}\n`);
  fs.utimesSync(transcript, past, past);

  // A guarded baseline with a change waiting, under the old name.
  writeJson(path.join(projectPath, '.hammoc', 'session-permissions.json'), { 'sess-a': 'plan' });
  expect(await guardedBaselineService.ensure(projectPath)).toBe(true);
  writeJson(path.join(projectPath, '.hammoc', 'session-permissions.json'), { 'sess-a': 'bypassPermissions' });
  fs.renameSync(guardedBaselineService.dirFor(projectPath), path.join(guardedBaselineService.root(), legacySlug));

  // A paused runner instance and a reservation under the old name.
  const store = new CheckpointStore(legacySlug, 'inst1');
  store.init({ scriptName: null, displayName: 'ad-hoc #1', createdAt: past.toISOString(), state: 'created', initialSource: 'return 1;' });
  store.updateState('paused', 'paused by the user');
  fs.utimesSync(path.join(home, '.hammoc', 'script-runner', legacySlug, 'inst1', 'meta.json'), past, past);
  sharedScriptRunnerRegistry.restore(legacySlug);
  writeJson(ledgerFile, {
    entries: [
      { id: 's1', prompt: 'y', target: { kind: 'new-session', projectSlug: legacySlug, workingDirectory: projectPath }, recurrence: { kind: 'once', at: Date.now() + 3_600_000 }, nextFireAt: Date.now() + 3_600_000, permissionMode: 'default', origin: 'user', status: 'active', createdAt: Date.now(), timezone: 'UTC' },
    ],
  });
  await getProjectRelocationService(); // warm the lazily wired service (dynamic imports)
}, 120_000);

afterAll(() => {
  relocationGate.resetForTests();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('a long path\'s records under the old full-length name (#38)', { timeout: 120_000 }, () => {
  it('the project list asks for the rename when it meets the old name', async () => {
    let asked = 0;
    const service = await getProjectRelocationService();
    relocationGate.setEngineSlugAdopter(() => {
      asked++;
    });
    try {
      await projectService.scanProjects();
    } finally {
      relocationGate.setEngineSlugAdopter(() => void service.adoptEngineSlugs({ fromScan: true }));
    }
    expect(asked).toBe(1);
  });

  it('take the engine\'s name — the conversation, the Codex index, runners, schedules and the baseline', async () => {
    const service = await getProjectRelocationService();
    await service.adoptEngineSlugs();

    expect(fs.existsSync(path.join(projectsDir(), legacySlug))).toBe(false);
    const index = JSON.parse(fs.readFileSync(path.join(projectsDir(), engineSlug, 'sessions-index.json'), 'utf8'));
    expect(index.entries.map((e: { sessionId: string }) => e.sessionId)).toContain('codex-1');
    expect(fs.existsSync(path.join(projectsDir(), engineSlug, 's1.jsonl'))).toBe(true);

    // One project in the list, under the engine's name, with its Claude conversation.
    const listed = (await projectService.scanProjects()).filter((p) => p.originalPath === projectPath);
    expect(listed.map((p) => projectSlugKey(p.projectSlug))).toEqual([projectSlugKey(engineSlug)]);

    // The runner, the reservation and the guarded baseline follow — the waiting change still waits.
    expect(sharedScriptRunnerRegistry.list(engineSlug).map((d) => [d.instanceId, d.state])).toEqual([['inst1', 'paused']]);
    expect(sharedScriptRunnerRegistry.list(legacySlug)).toEqual([]);
    const ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    expect(projectSlugKey(ledger.entries[0].target.projectSlug)).toBe(projectSlugKey(engineSlug));
    expect(fs.existsSync(path.join(guardedBaselineService.root(), legacySlug))).toBe(false);
    expect((await projectService.readSessionPermissions(projectPath))['sess-a']).toBe('plan');
    expect((await guardedBaselineService.read(projectPath, 'session-permissions'))?.pending['sess-a']?.value).toBe('bypassPermissions');

    // Journaled like a move; its undo would only bring back a name Hammoc no longer reads — refused.
    const records = await service.list({ projectSlug: engineSlug });
    expect(records.length).toBe(1);
    // Listed as not undoable, and why — the same judgment as the undo's (RU-09.1.1 v2 #76).
    expect(records[0]).toMatchObject({ undoable: false, notUndoableReason: 'engine-name-rename' });
    expect((await service.list({})).find((r) => r.journalId === records[0].journalId)).toMatchObject({ undoable: false, notUndoableReason: 'engine-name-rename' });
    expect(await service.undo(records[0].journalId)).toMatchObject({ started: false, rejected: 'not-undoable', details: { code: 'ENGINE_NAME_RENAME' } });
    expect(fs.existsSync(path.join(projectsDir(), legacySlug))).toBe(false);
    // A second sweep finds nothing left.
    await service.adoptEngineSlugs();
    expect((await service.list({ projectSlug: engineSlug })).length).toBe(1);
    expect(relocationGate.isActive()).toBe(false);
  });

  it('a baseline left under the old name is the path\'s own when read before the records are renamed', async () => {
    // As when the rename has to wait (a turn, a runner, an outside write): the read must not adopt anew.
    const other = path.join(base, 'Other', 'd'.repeat(50), 'e'.repeat(50), 'f'.repeat(50));
    writeJson(path.join(other, '.hammoc', 'session-permissions.json'), { 'sess-x': 'plan' });
    expect(await guardedBaselineService.ensure(other)).toBe(true);
    writeJson(path.join(other, '.hammoc', 'session-permissions.json'), { 'sess-x': 'bypassPermissions' });
    const old = path.join(guardedBaselineService.root(), legacyClaudeProjectSlugs(other)[0]);
    fs.renameSync(guardedBaselineService.dirFor(other), old);

    expect((await projectService.readSessionPermissions(other))['sess-x']).toBe('plan');
    expect((await guardedBaselineService.read(other, 'session-permissions'))?.pending['sess-x']?.value).toBe('bypassPermissions');
    expect(fs.existsSync(old)).toBe(false);
    expect(await guardedBaselineService.exists(other)).toBe(true);
  });

  it('runs started under the engine\'s name before the rename join the old ones (verify45 new-A)', async () => {
    // The rename had to wait; meanwhile a runner started in the project, under the engine's name.
    const late = path.join(base, 'Late', 'g'.repeat(60), 'h'.repeat(60), 'i'.repeat(60), 'App');
    const [eng, old] = [encodeClaudeProjectSlug(late), legacyClaudeProjectSlugs(late)[0]];
    fs.mkdirSync(late, { recursive: true });
    writeJson(path.join(projectsDir(), old, 'sessions-index.json'), {
      originalPath: late,
      entries: [{ sessionId: 'codex-9', projectPath: late, engine: 'codex' }],
      _generatedBy: 'hammoc',
    });
    const transcript = path.join(projectsDir(), eng, 's9.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', cwd: late, sessionId: 's9', message: { role: 'user', content: 'hi' } })}\n`);
    fs.utimesSync(transcript, past, past);
    const runners = path.join(home, '.hammoc', 'script-runner');
    for (const [slug, id] of [[old, 'old1'], [eng, 'new1']] as const) {
      const store = new CheckpointStore(slug, id);
      store.init({ scriptName: null, displayName: id, createdAt: past.toISOString(), state: 'created', initialSource: 'return 1;' });
      store.updateState('paused', 'paused by the user');
      fs.utimesSync(path.join(runners, slug, id, 'meta.json'), past, past);
    }
    // Their shared name table, on each side; the later write of a name wins.
    writeJson(path.join(runners, old, 'named-sessions.json'), { kept: 'sess-old', both: 'sess-older' });
    fs.utimesSync(path.join(runners, old, 'named-sessions.json'), past, past);
    writeJson(path.join(runners, eng, 'named-sessions.json'), { added: 'sess-new', both: 'sess-newer' });
    sharedScriptRunnerRegistry.restore(old);
    sharedScriptRunnerRegistry.restore(eng);
    const obs = path.join(home, '.hammoc', 'observability');
    fs.mkdirSync(obs, { recursive: true });
    fs.writeFileSync(path.join(obs, `${old}.jsonl`), `${JSON.stringify({ id: 'call-old', projectSlug: old })}\n`);
    fs.writeFileSync(path.join(obs, `${eng}.jsonl`), `${JSON.stringify({ id: 'call-new', projectSlug: eng })}\n`);

    const service = await getProjectRelocationService();
    await service.adoptEngineSlugs();

    expect(fs.existsSync(path.join(projectsDir(), old))).toBe(false);
    expect(fs.existsSync(path.join(runners, old))).toBe(false);
    expect(sharedScriptRunnerRegistry.list(eng).map((d) => d.instanceId).sort()).toEqual(['new1', 'old1']);
    expect(sharedScriptRunnerRegistry.list(old)).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(runners, eng, 'named-sessions.json'), 'utf8'))).toEqual({ kept: 'sess-old', added: 'sess-new', both: 'sess-newer' });
    expect(fs.existsSync(path.join(obs, `${old}.jsonl`))).toBe(false);
    const calls = fs.readFileSync(path.join(obs, `${eng}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l).id);
    expect(calls.sort()).toEqual(['call-new', 'call-old']);
    const index = JSON.parse(fs.readFileSync(path.join(projectsDir(), eng, 'sessions-index.json'), 'utf8'));
    expect(index.entries.map((e: { sessionId: string }) => e.sessionId)).toContain('codex-9');
    // Nothing left for a second sweep.
    const records = (await service.list({ projectSlug: eng })).length;
    await service.adoptEngineSlugs();
    expect((await service.list({ projectSlug: eng })).length).toBe(records);
    expect(relocationGate.isActive()).toBe(false);
  });
});

// RU-09.1.1 v2 #41: a project registered through a link. The engine writes under the real folder's
// name, so Hammoc's old folder under the link's spelling joins it through the same-path merge,
// called with the registered spelling (the real path alone does not tell which link it was).
describe('a project\'s records under the name of a link\'s spelling (#41)', { timeout: 120_000 }, () => {
  const place = path.join(base, 'real_place');
  const link = path.join(base, 'the_link');
  const realApp = path.join(place, 'App');
  const linkApp = path.join(link, 'App');

  beforeAll(async () => {
    fs.mkdirSync(realApp, { recursive: true });
    fs.symlinkSync(place, link, 'junction');
  });
  afterAll(() => {
    fs.rmSync(link, { force: true, recursive: false });
  });

  it('take the engine\'s name, with the guarded baseline and the waiting change', async () => {
    const eng = encodeClaudeProjectSlug(linkApp);
    const [old] = legacyClaudeProjectSlugs(linkApp);
    expect(eng).toBe(encodeClaudeProjectSlug(realApp));
    expect(old).toBeDefined();

    // Hammoc's folder under the link's spelling, the engine's conversation under the real folder's.
    writeJson(path.join(projectsDir(), old, 'sessions-index.json'), {
      originalPath: linkApp,
      entries: [{ sessionId: 'codex-l', projectPath: linkApp, engine: 'codex' }],
      _generatedBy: 'hammoc',
    });
    const transcript = path.join(projectsDir(), eng, 'l1.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', cwd: realApp, sessionId: 'l1', message: { role: 'user', content: 'hi' } })}\n`);
    fs.utimesSync(transcript, past, past);
    writeJson(path.join(linkApp, '.hammoc', 'session-permissions.json'), { 'sess-l': 'plan' });
    expect(await guardedBaselineService.ensure(linkApp)).toBe(true);
    writeJson(path.join(linkApp, '.hammoc', 'session-permissions.json'), { 'sess-l': 'bypassPermissions' });
    spellOwner(guardedBaselineService.dirFor(linkApp), linkApp);
    fs.renameSync(guardedBaselineService.dirFor(linkApp), path.join(guardedBaselineService.root(), old));

    const service = await getProjectRelocationService();
    let asked = 0;
    relocationGate.setEngineSlugAdopter(() => {
      asked++;
    });
    try {
      await projectService.scanProjects();
    } finally {
      relocationGate.setEngineSlugAdopter(() => void service.adoptEngineSlugs({ fromScan: true }));
    }
    expect(asked).toBeGreaterThan(0);

    await service.adoptEngineSlugs();

    expect(fs.existsSync(path.join(projectsDir(), old))).toBe(false);
    expect(fs.existsSync(path.join(projectsDir(), eng, 'l1.jsonl'))).toBe(true);
    const index = JSON.parse(fs.readFileSync(path.join(projectsDir(), eng, 'sessions-index.json'), 'utf8'));
    expect(index.entries.map((e: { sessionId: string }) => e.sessionId)).toContain('codex-l');
    // One project in the list, the one folder under the engine's name.
    const listed = (await projectService.scanProjects()).filter((p) => projectSlugKey(p.projectSlug) === projectSlugKey(eng));
    expect(listed).toHaveLength(1);
    expect(await guardedBaselineService.exists(linkApp)).toBe(true);
    expect((await projectService.readSessionPermissions(linkApp))['sess-l']).toBe('plan');
    expect((await guardedBaselineService.read(linkApp, 'session-permissions'))?.pending['sess-l']?.value).toBe('bypassPermissions');
  });

  it('once merged, the real path reads the same record — nothing accepted, nothing set aside (#43)', async () => {
    expect((await projectService.readSessionPermissions(realApp))['sess-l']).toBe('plan');
    expect((await guardedBaselineService.read(realApp, 'session-permissions'))?.pending['sess-l']?.value).toBe('bypassPermissions');
    expect(fs.readdirSync(guardedBaselineService.root()).filter((n) => n.startsWith('.orphan-'))).toEqual([]);
  });

  it('a baseline left under the link\'s name is the path\'s own when read before the records are renamed', async () => {
    // As when the rename has to wait: the read must not adopt anew.
    const other = path.join(link, 'Other');
    writeJson(path.join(other, '.hammoc', 'session-permissions.json'), { 'sess-o': 'plan' });
    expect(await guardedBaselineService.ensure(other)).toBe(true);
    writeJson(path.join(other, '.hammoc', 'session-permissions.json'), { 'sess-o': 'bypassPermissions' });
    spellOwner(guardedBaselineService.dirFor(other), other);
    const old = path.join(guardedBaselineService.root(), legacyClaudeProjectSlugs(other)[0]);
    fs.renameSync(guardedBaselineService.dirFor(other), old);

    expect((await projectService.readSessionPermissions(other))['sess-o']).toBe('plan');
    expect((await guardedBaselineService.read(other, 'session-permissions'))?.pending['sess-o']?.value).toBe('bypassPermissions');
    expect(fs.existsSync(old)).toBe(false);
  });

  it('the same folder under either spelling is the one project, not a slug collision', async () => {
    const eng = encodeClaudeProjectSlug(linkApp);
    expect((await projectService.findProjectByPath(realApp))?.projectSlug).toBe(eng);
    expect((await projectService.findProjectByPath(linkApp))?.projectSlug).toBe(eng);
    expect(await projectService.validatePath(realApp)).toMatchObject({ valid: true, isProject: true });
  });
});

// RU-09.1.1 v2 #43: a record whose owner names the folder through a link, the project read and moved
// as the real path. The move may cut the link, and then nothing tells it was this folder.
describe('a record spelled through a link, moved as the real path (#43)', { timeout: 120_000 }, () => {
  const root = path.join(base, 'cut');
  const links: string[] = [];

  /** A project at `real` as the real path reads it, its three records' owner spelled `spelling`. */
  async function linkOwnedProject(real: string, spelling: string, id: string): Promise<void> {
    fs.mkdirSync(real, { recursive: true });
    writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(real), 'sessions-index.json'), { originalPath: real, entries: [] });
    writeJson(path.join(real, '.hammoc', 'settings.json'), { permissionModeOverride: 'plan' });
    writeJson(path.join(real, '.hammoc', 'session-permissions.json'), { [id]: 'plan' });
    expect(await guardedBaselineService.ensure(spelling)).toBe(true);
    writeJson(path.join(real, '.hammoc', 'settings.json'), { permissionModeOverride: 'bypassPermissions' });
    writeJson(path.join(real, '.hammoc', 'session-permissions.json'), { [id]: 'bypassPermissions' });
    const slug = encodeClaudeProjectSlug(real);
    for (const dir of [guardedBaselineService.dirFor(real), resolveMethodologyArchiveRoot(slug), localBackupDir(slug)]) {
      fs.mkdirSync(dir, { recursive: true });
      spellOwner(dir, spelling);
    }
    // A turned-off local folder holding no item is nothing to carry and goes before a move (#82):
    // this one keeps a turned-off hook, so it is a record the move carries.
    writeJson(path.join(localBackupDir(slug), 'hooks.disabled.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo off' }] }] } });
  }

  function link(target: string, at: string): void {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(target, at, 'junction');
    links.push(at);
  }

  async function move(fromSlug: string, to: string): Promise<string> {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const service = await getProjectRelocationService();
    const started = await service.apply(fromSlug, { to });
    expect(started).toMatchObject({ started: true });
    const run = await service.waitFor(started.relocationId!, 60_000);
    expect(run?.status).toBe('succeeded');
    return (run?.result as { journalId: string }).journalId;
  }

  async function undo(journalId: string): Promise<void> {
    const service = await getProjectRelocationService();
    const started = await service.undo(journalId);
    expect(started).toMatchObject({ started: true });
    expect((await service.waitFor(started.relocationId!, 60_000))?.status).toBe('succeeded');
  }

  /** The move or undo that finished last, as the screens heard it. */
  async function lastRelocated(): Promise<{ nested?: unknown[] }> {
    const { events } = (await getProjectRelocationService()).finishedSince();
    return events[events.length - 1].event as { nested?: unknown[] };
  }

  /** The bundled tool run directly on `from`, Hammoc not told: its journal is all there is. */
  async function moveOutside(from: string, to: string): Promise<void> {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const tool = await loadAgentRepoMove();
    await tool.applyMove(await tool.planMove({ from, to, ...productionHomes() }));
  }

  /** A terminal open in the project at `at` only. */
  function terminalIn(at: string): { mockRestore(): void } {
    const key = projectSlugKey(encodeClaudeProjectSlug(at));
    return vi.spyOn(ptyService, 'getSessionsByProject').mockImplementation((slug: string) => (projectSlugKey(slug) === key ? [{}] : []) as ReturnType<typeof ptyService.getSessionsByProject>);
  }

  /** Nothing was accepted at `at`: the waiting change still waits, and every record is the project's. */
  async function expectKept(at: string, id: string): Promise<void> {
    expect(await projectService.getEffectivePermissionMode(at)).toBe('plan');
    expect((await projectService.readSessionPermissions(at))[id]).toBe('plan');
    expect((await guardedBaselineService.read(at, 'settings'))?.pending.permissionModeOverride?.value).toBe('bypassPermissions');
    expect((await guardedBaselineService.read(at, 'session-permissions'))?.pending[id]?.value).toBe('bypassPermissions');
    const slug = encodeClaudeProjectSlug(at);
    for (const dir of [guardedBaselineService.dirFor(at), resolveMethodologyArchiveRoot(slug), localBackupDir(slug)]) {
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8')).path).toBe(at);
      expect(fs.readdirSync(path.dirname(dir)).filter((n) => n.startsWith(`.orphan-${slug}`))).toEqual([]);
    }
  }

  afterAll(() => {
    for (const at of links) fs.rmSync(at, { force: true, recursive: false });
  });

  it('the move cuts the link the owner goes through', async () => {
    const real = path.join(root, 'b', 'real_place', 'App');
    const spelling = path.join(root, 'b', 'the_link');
    const moved = path.join(root, 'b', 'moved', 'App');
    fs.mkdirSync(real, { recursive: true });
    link(real, spelling);
    await linkOwnedProject(real, spelling, 'sess-b');

    const journalId = await move(encodeClaudeProjectSlug(real), moved);
    await expectKept(moved, 'sess-b');

    // Its undo cuts a link the same way.
    const back = path.join(root, 'b', 'later_link');
    link(moved, back);
    const slug = encodeClaudeProjectSlug(moved);
    for (const dir of [guardedBaselineService.dirFor(moved), resolveMethodologyArchiveRoot(slug), localBackupDir(slug)]) spellOwner(dir, back);
    await undo(journalId);
    await expectKept(real, 'sess-b');
  });

  it('the move of the folder around a project cuts the link to the project inside', async () => {
    const parent = path.join(root, 'n', 'Parent');
    const inner = path.join(parent, 'App');
    const spelling = path.join(root, 'n', 'inner_link');
    fs.mkdirSync(inner, { recursive: true });
    writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(parent), 'sessions-index.json'), { originalPath: parent, entries: [] });
    link(inner, spelling);
    await linkOwnedProject(inner, spelling, 'sess-n');

    const journalId = await move(encodeClaudeProjectSlug(parent), path.join(root, 'n', 'Moved'));
    const moved = path.join(root, 'n', 'Moved', 'App');
    await expectKept(moved, 'sess-n');

    // Its undo cuts a link to the project inside the same way.
    const back = path.join(root, 'n', 'later_link');
    link(moved, back);
    const slug = encodeClaudeProjectSlug(moved);
    for (const dir of [guardedBaselineService.dirFor(moved), resolveMethodologyArchiveRoot(slug), localBackupDir(slug)]) spellOwner(dir, back);
    await undo(journalId);
    await expectKept(inner, 'sess-n');
  });

  it('read once, the link cut by a move Hammoc was not told of: the journal proves the real path', async () => {
    const real = path.join(root, 'cb', 'real_place', 'App');
    const spelling = path.join(root, 'cb', 'the_link');
    const moved = path.join(root, 'cb', 'moved', 'App');
    fs.mkdirSync(real, { recursive: true });
    link(real, spelling);
    await linkOwnedProject(real, spelling, 'sess-cb');
    await expectKept(real, 'sess-cb');

    await moveOutside(real, moved);
    await expectKept(moved, 'sess-cb');
  });

  it('the link leads to a parent folder and outlives the move', async () => {
    const place = path.join(root, 'a', 'real_place');
    const real = path.join(place, 'App');
    const via = path.join(root, 'a', 'the_link');
    const moved = path.join(root, 'a', 'moved', 'App');
    fs.mkdirSync(real, { recursive: true });
    link(place, via);
    await linkOwnedProject(real, path.join(via, 'App'), 'sess-a');

    await move(encodeClaudeProjectSlug(real), moved);
    await expectKept(moved, 'sess-a');
  });

  describe('the folder around it registered through a link, the project inside as the real path', () => {
    /** `<at>/place/Parent/App`, the parent's card spelled through `<at>/via` → `<at>/place`. */
    async function parentThroughLink(at: string, id: string): Promise<{ inner: string; parent: string }> {
      const place = path.join(root, at, 'place');
      const via = path.join(root, at, 'via');
      const inner = path.join(place, 'Parent', 'App');
      const parent = path.join(via, 'Parent');
      fs.mkdirSync(inner, { recursive: true });
      link(place, via);
      writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(parent), 'sessions-index.json'), { originalPath: parent, entries: [] });
      await linkOwnedProject(inner, inner, id);
      return { inner, parent };
    }

    /** Read the move's journal, change it, write it back. */
    function editJournal(journalId: string, change: (j: { status: string; entries: Array<{ type: string; undone?: boolean }> } & Record<string, unknown>) => void): void {
      const file = path.join(home, '.agent-repo-move', 'journal', journalId, 'journal.json');
      const journal = JSON.parse(fs.readFileSync(file, 'utf8'));
      change(journal);
      fs.writeFileSync(file, JSON.stringify(journal, null, 2));
    }

    it('its records move with the folder, and its undo brings them back', async () => {
      const { inner, parent } = await parentThroughLink('p3', 'sess-p');
      const moved = path.join(root, 'p3', 'Moved', 'App');

      // The window covers the project as the real path too.
      let inWindow: boolean | undefined;
      const settle = vi.spyOn(relocationGate, 'settleRequests').mockImplementationOnce(async () => {
        inWindow = relocationGate.blocksPath(inner);
      });
      const journalId = await move(encodeClaudeProjectSlug(parent), path.join(root, 'p3', 'Moved'));
      settle.mockRestore();
      expect(inWindow).toBe(true);
      await expectKept(moved, 'sess-p');

      await undo(journalId);
      await expectKept(inner, 'sess-p');
    });

    it('an owner the cleanup after the move failed to rewrite is proven by the journal, spelled through the link', async () => {
      const { parent } = await parentThroughLink('s3', 'sess-s');
      const failing = vi.spyOn(guardedBaselineService, 'relocateOwner').mockRejectedValue(new Error('disk full'));
      try {
        await move(encodeClaudeProjectSlug(parent), path.join(root, 's3', 'Moved'));
      } finally {
        failing.mockRestore();
      }
      await expectKept(path.join(root, 's3', 'Moved', 'App'), 'sess-s');
    });

    // #46 (agent-repo-move 0.5.5): the journal keeps where the folder really was.
    it('the link on the way gone after the move: an owner the cleanup failed to rewrite is still proven by the journal', async () => {
      const { parent } = await parentThroughLink('gone', 'sess-g');
      const failing = vi.spyOn(guardedBaselineService, 'relocateOwner').mockRejectedValue(new Error('disk full'));
      try {
        await move(encodeClaudeProjectSlug(parent), path.join(root, 'gone', 'Moved'));
      } finally {
        failing.mockRestore();
      }
      fs.rmSync(path.join(root, 'gone', 'via'), { force: true, recursive: false });
      await expectKept(path.join(root, 'gone', 'Moved', 'App'), 'sess-g');
    });

    it('a move made outside Hammoc is proven the same', async () => {
      const { parent } = await parentThroughLink('cla', 'sess-c');
      await moveOutside(parent, path.join(root, 'cla', 'Moved'));
      await expectKept(path.join(root, 'cla', 'Moved', 'App'), 'sess-c');
    });

    // #48 (agent-repo-move 0.5.6): moved under the link, the project inside keeps the real path —
    // it does not come to depend on the link.
    describe('moved under the link (#48)', () => {
      const realIndexPath = (at: string) => JSON.parse(fs.readFileSync(path.join(projectsDir(), encodeClaudeProjectSlug(at), 'sessions-index.json'), 'utf8')).originalPath;

      it('the screens follow it to the real path, and its undo back to where it was', async () => {
        const { inner, parent } = await parentThroughLink('u48', 'sess-48');
        const moved = path.join(root, 'u48', 'place', 'Parent-r', 'App');
        const journalId = await move(encodeClaudeProjectSlug(parent), path.join(root, 'u48', 'via', 'Parent-r'));
        expect(realIndexPath(moved)).toBe(moved);
        expect((await lastRelocated()).nested).toContainEqual(expect.objectContaining({ fromPath: inner, toPath: moved }));
        await expectKept(moved, 'sess-48');

        await undo(journalId);
        expect((await lastRelocated()).nested).toContainEqual(expect.objectContaining({ fromPath: moved, toPath: inner }));
        await expectKept(inner, 'sess-48');
      });

      it('the link gone after the move: the project inside is where it was moved, its Plan kept', async () => {
        const { parent } = await parentThroughLink('g48', 'sess-g48');
        const moved = path.join(root, 'g48', 'place', 'Parent-r', 'App');
        await move(encodeClaudeProjectSlug(parent), path.join(root, 'g48', 'via', 'Parent-r'));
        fs.rmSync(path.join(root, 'g48', 'via'), { force: true, recursive: false });
        expect((await projectService.validatePath(moved)).isProject).toBe(true);
        await expectKept(moved, 'sess-g48');
      });

      it('moved outside Hammoc, the link gone: the journal proves its records at the real path', async () => {
        const { parent } = await parentThroughLink('o48', 'sess-o48');
        await moveOutside(parent, path.join(root, 'o48', 'via', 'Parent-r'));
        fs.rmSync(path.join(root, 'o48', 'via'), { force: true, recursive: false });
        await expectKept(path.join(root, 'o48', 'place', 'Parent-r', 'App'), 'sess-o48');
      });
    });

    // #48 (agent-repo-move 0.5.7, owner answer 36 ⓑ): moved where no link is on the way, the folder's
    // two spellings come to one path — the journal keeps each recorded path's spelling, and the undo
    // takes each back by it.
    describe('moved where no link is on the way (#48)', () => {
      const indexPath = (at: string) => JSON.parse(fs.readFileSync(path.join(projectsDir(), encodeClaudeProjectSlug(at), 'sessions-index.json'), 'utf8')).originalPath;
      /** Used after the move: the index changed, so the undo rewrites it rather than restoring its backup. */
      function usedAfterTheMove(at: string): void {
        const file = path.join(projectsDir(), encodeClaudeProjectSlug(at), 'sessions-index.json');
        writeJson(file, { ...JSON.parse(fs.readFileSync(file, 'utf8')), entries: [{ sessionId: 'after', projectPath: at }] });
      }

      async function movedAndUsed(at: string, id: string): Promise<{ inner: string; parent: string; journalId: string; moved: string }> {
        const { inner, parent } = await parentThroughLink(at, id);
        const to = path.join(root, at, 'else', 'Parent-r');
        const journalId = await move(encodeClaudeProjectSlug(parent), to);
        const moved = path.join(to, 'App');
        usedAfterTheMove(to);
        usedAfterTheMove(moved);
        return { inner, parent, journalId, moved };
      }

      it('its undo takes the project inside back to the real path, the folder around it to the link\'s spelling', async () => {
        const { inner, parent, journalId, moved } = await movedAndUsed('n48', 'sess-n48');
        await undo(journalId);
        expect((await lastRelocated()).nested).toContainEqual(expect.objectContaining({ fromPath: moved, toPath: inner }));
        expect(indexPath(inner)).toBe(inner);
        expect(indexPath(parent)).toBe(parent);
        await expectKept(inner, 'sess-n48');

        fs.rmSync(path.join(root, 'n48', 'via'), { force: true, recursive: false });
        expect((await projectService.validatePath(inner)).isProject).toBe(true);
        await expectKept(inner, 'sess-n48');
      });

      it('an owner the undo failed to rewrite is proven by the journal at the real path once the link is gone', async () => {
        const { inner, journalId } = await movedAndUsed('w48', 'sess-w48');
        const failing = vi.spyOn(guardedBaselineService, 'relocateOwner').mockRejectedValue(new Error('disk full'));
        try {
          await undo(journalId);
        } finally {
          failing.mockRestore();
        }
        fs.rmSync(path.join(root, 'w48', 'via'), { force: true, recursive: false });
        await expectKept(inner, 'sess-w48');
      });
    });

    // #53 (agent-repo-move 0.5.7, owner answer 37 ⓐ): the link on the way to the destination gone, the
    // undo finds the folder by where it really went; found nowhere, it is refused before anything.
    describe('the link on the way to the destination gone before the undo (#53)', () => {
      it('the undo takes the folder back from where it really went', async () => {
        const { inner, parent } = await parentThroughLink('f53', 'sess-f53');
        const journalId = await move(encodeClaudeProjectSlug(parent), path.join(root, 'f53', 'via', 'Parent-r'));
        fs.rmSync(path.join(root, 'f53', 'via'), { force: true, recursive: false });
        await undo(journalId);
        expect(fs.existsSync(path.join(root, 'f53', 'place', 'Parent-r'))).toBe(false);
        expect((await lastRelocated()).nested).toContainEqual(expect.objectContaining({ toPath: inner }));
        await expectKept(inner, 'sess-f53');
      });

      it('the folder nowhere: refused before anything is taken back', async () => {
        const { parent } = await parentThroughLink('m53', 'sess-m53');
        const journalId = await move(encodeClaudeProjectSlug(parent), path.join(root, 'm53', 'via', 'Parent-r'));
        fs.rmSync(path.join(root, 'm53', 'via'), { force: true, recursive: false });
        const movedFolder = path.join(root, 'm53', 'place', 'Parent-r');
        const away = path.join(root, 'm53', 'away');
        fs.renameSync(movedFolder, away);
        try {
          const service = await getProjectRelocationService();
          expect(await service.undo(journalId)).toMatchObject({
            started: false,
            rejected: 'blocked',
            details: { blockers: [{ reason: 'tool-blocked', code: 'MOVED_FOLDER_MISSING' }] },
          });
          expect((await (await loadAgentRepoMove()).listMoves(productionHomes())).find((m) => m.id === journalId)?.undoable).toBe(true);
        } finally {
          fs.renameSync(away, movedFolder);
        }
        await expectKept(path.join(movedFolder, 'App'), 'sess-m53');
      });
    });

    it('an undo cut off with the folder back: the project reads its record where the journal shows it', async () => {
      const { inner, parent } = await parentThroughLink('cut', 'sess-u');
      const moved = path.join(root, 'cut', 'Moved');
      const journalId = await move(encodeClaudeProjectSlug(parent), moved);
      const undone = (back: boolean) => editJournal(journalId, (j) => {
        j.entries.find((e) => e.type === 'move')!.undone = back;
      });
      undone(true);
      fs.renameSync(moved, path.dirname(inner));
      try {
        expect(await projectService.getEffectivePermissionMode(inner)).toBe('plan');
        expect((await guardedBaselineService.read(inner, 'settings'))?.pending.permissionModeOverride?.value).toBe('bypassPermissions');
      } finally {
        fs.renameSync(path.dirname(inner), moved);
        undone(false);
      }
    });

    it('a move of it whose backup is gone settles where the folder is, the owners still the old real path', async () => {
      const { inner, parent } = await parentThroughLink('fgt', 'sess-f');
      const to = path.join(root, 'fgt', 'Moved');
      const moved = path.join(to, 'App');
      const journalId = await move(encodeClaudeProjectSlug(parent), to);
      const slug = encodeClaudeProjectSlug(moved);
      for (const dir of [guardedBaselineService.dirFor(moved), resolveMethodologyArchiveRoot(slug), localBackupDir(slug)]) spellOwner(dir, inner);
      fs.rmSync(path.join(home, '.agent-repo-move', 'journal', journalId, 'backup'), { recursive: true, force: true });
      editJournal(journalId, (j) => Object.assign(j, { status: 'rollback-incomplete', backupForgotten: true, forgottenAt: new Date().toISOString() }));

      const service = await getProjectRelocationService();
      await service.list({ state: 'unfinished' });
      await forgottenMoveSettlesIdle();
      expect((await service.list({ state: 'unfinished' })).map((r) => r.journalId)).not.toContain(journalId);
      await expectKept(moved, 'sess-f');
    });

    it('a terminal in it refuses the move', async () => {
      const { inner, parent } = await parentThroughLink('p3t', 'sess-t');
      const service = await getProjectRelocationService();
      const slug = encodeClaudeProjectSlug(parent);
      const to = path.join(root, 'p3t', 'Moved');
      const terminal = terminalIn(inner);
      try {
        expect((await service.plan(slug, to)).plan?.blockers).toContainEqual({ reason: 'terminals', count: 1 });
        expect(await service.apply(slug, { to })).toMatchObject({ started: false, rejected: 'blocked', details: { blockers: [{ reason: 'terminals', count: 1 }] } });
      } finally {
        terminal.mockRestore();
      }
      expect(fs.existsSync(inner)).toBe(true);
    });

    it('the move of the link itself moves no folder, and takes nothing of it', async () => {
      const place = path.join(root, 'lm', 'place');
      const inner = path.join(place, 'App');
      const from = path.join(root, 'lm', 'the_link');
      const to = path.join(root, 'lm', 'renamed_link');
      fs.mkdirSync(inner, { recursive: true });
      link(place, from);
      links.push(to);
      writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(from), 'sessions-index.json'), { originalPath: from, entries: [] });
      await linkOwnedProject(inner, inner, 'sess-l');

      const terminal = terminalIn(inner);
      try {
        await move(encodeClaudeProjectSlug(from), to);
      } finally {
        terminal.mockRestore();
      }
      await expectKept(inner, 'sess-l');
    });
  });

  it('the window of an undo holds a project inside by the spelling it reads under, a link the undo cuts', async () => {
    const parent = path.join(root, 'w', 'Parent');
    const to = path.join(root, 'w', 'Moved');
    const through = path.join(root, 'w', 'inner_link');
    fs.mkdirSync(path.join(parent, 'App'), { recursive: true });
    writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(parent), 'sessions-index.json'), { originalPath: parent, entries: [] });
    await linkOwnedProject(path.join(parent, 'App'), path.join(parent, 'App'), 'sess-w');
    const journalId = await move(encodeClaudeProjectSlug(parent), to);
    link(path.join(to, 'App'), through);
    writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(path.join(to, 'App')), 'sessions-index.json'), { originalPath: through, entries: [] });

    const enter = vi.spyOn(relocationGate, 'enter');
    try {
      await undo(journalId);
      expect(enter.mock.calls[0][0].paths).toContain(through);
    } finally {
      enter.mockRestore();
    }
  });

  // verify54 new-A, then #46 (agent-repo-move 0.5.5): inside the folder as a path, its records
  // spelled another way — the tool takes them along now.
  describe('a project inside the folder whose records are spelled another way', () => {
    function pausedRunner(slug: string): void {
      const store = new CheckpointStore(slug, 'inst1');
      store.init({ scriptName: null, displayName: 'ad-hoc #1', createdAt: past.toISOString(), state: 'created', initialSource: 'return 1;' });
      store.updateState('paused', 'paused by the user');
      fs.utimesSync(path.join(home, '.hammoc', 'script-runner', slug, 'inst1', 'meta.json'), past, past);
      sharedScriptRunnerRegistry.restore(slug);
    }

    const runners = (slug: string) => sharedScriptRunnerRegistry.list(slug).map((d) => d.instanceId);

    /** The folder around it registered as the real path, the project spelled by `spell`, a conversation and a guarded baseline its own. */
    async function cardThroughLink(at: string, spell: (place: string, inner: string) => string): Promise<{ parent: string; inner: string; slug: string }> {
      const place = path.join(root, at, 'place');
      const parent = path.join(place, 'Parent');
      const inner = path.join(parent, 'App');
      fs.mkdirSync(inner, { recursive: true });
      const slug = encodeClaudeProjectSlug(inner);
      const spelled = spell(place, inner);
      writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(parent), 'sessions-index.json'), { originalPath: parent, entries: [] });
      writeJson(path.join(projectsDir(), slug, 'sessions-index.json'), { originalPath: spelled, entries: [] });
      const transcript = path.join(projectsDir(), slug, 's1.jsonl');
      fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', cwd: spelled, sessionId: 's1', message: { role: 'user', content: 'hi' } })}\n`);
      fs.utimesSync(transcript, past, past); // not a conversation going on: no confirmation asked
      writeJson(path.join(inner, '.hammoc', 'session-permissions.json'), { 'sess-i': 'plan' });
      expect(await guardedBaselineService.ensure(spelled)).toBe(true);
      pausedRunner(slug);
      return { parent, inner, slug };
    }

    /** The project's conversation, guarded baseline and runner are all under `slug` — and none under `gone`. */
    function recordsUnder(slug: string, gone: string): void {
      expect(fs.existsSync(path.join(projectsDir(), slug, 's1.jsonl'))).toBe(true);
      expect(fs.existsSync(path.join(guardedBaselineService.root(), slug))).toBe(true);
      expect(runners(slug)).toEqual(['inst1']);
      expect(fs.existsSync(path.join(projectsDir(), gone))).toBe(false);
      expect(fs.existsSync(path.join(guardedBaselineService.root(), gone))).toBe(false);
      expect(runners(gone)).toEqual([]);
    }

    it.each([
      ['a link straight to it', 'p5', (place: string, inner: string) => {
        const at = path.join(path.dirname(place), 'L');
        link(inner, at);
        return at;
      }],
      ['a link to a folder around it', 'p7', (place: string) => {
        const via = path.join(path.dirname(place), 'via');
        link(place, via);
        return path.join(via, 'Parent', 'App');
      }],
    ])('spelled through %s: its conversation, baseline and runner move with the folder and come back with the undo, and a terminal in it still refuses the move', async (_shape, at, spell) => {
      const { parent, inner, slug } = await cardThroughLink(at, spell);
      const parentSlug = encodeClaudeProjectSlug(parent);
      const to = path.join(root, at, 'Moved');
      const moved = path.join(to, 'App');
      const service = await getProjectRelocationService();

      const terminal = terminalIn(inner);
      try {
        expect((await service.plan(parentSlug, to)).plan?.blockers).toEqual([{ reason: 'terminals', count: 1 }]);
        expect(await service.apply(parentSlug, { to })).toMatchObject({ started: false, rejected: 'blocked', details: { blockers: [{ reason: 'terminals', count: 1 }] } });
      } finally {
        terminal.mockRestore();
      }

      const journalId = await move(parentSlug, to);
      const movedSlug = encodeClaudeProjectSlug(moved);
      expect((await lastRelocated()).nested).toMatchObject([{ fromSlug: slug, toSlug: movedSlug, toPath: moved }]);
      recordsUnder(movedSlug, slug);
      await undo(journalId);
      expect((await lastRelocated()).nested).toMatchObject([{ fromSlug: movedSlug, toSlug: slug, fromPath: moved }]);
      recordsUnder(slug, movedSlug);
    });

    it('registered inside after the move: its undo moves the folder, not what the move never took', async () => {
      const parent = path.join(root, 'late', 'Parent');
      const to = path.join(root, 'late', 'Moved');
      const inner = path.join(to, 'New');
      fs.mkdirSync(parent, { recursive: true });
      writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(parent), 'sessions-index.json'), { originalPath: parent, entries: [] });
      const journalId = await move(encodeClaudeProjectSlug(parent), to);
      fs.mkdirSync(inner, { recursive: true });
      const slug = encodeClaudeProjectSlug(inner);
      writeJson(path.join(projectsDir(), slug, 'sessions-index.json'), { originalPath: inner, entries: [] });
      pausedRunner(slug);

      await undo(journalId);
      expect(runners(slug)).toEqual(['inst1']);
      expect((await lastRelocated()).nested).toBeUndefined();
    });

    // verify55 new-A: the tool renamed its records, so its screens follow — a case-only path is still a move.
    it('inside a folder whose case alone changes: it is told to its screens', async () => {
      const parent = path.join(root, 'caseonly', 'Parent');
      const inner = path.join(parent, 'App');
      const to = path.join(root, 'caseonly', 'parent');
      const moved = path.join(to, 'App');
      fs.mkdirSync(inner, { recursive: true });
      for (const at of [parent, inner]) writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(at), 'sessions-index.json'), { originalPath: at, entries: [] });

      // A slug takes the spelling on disk: the old one is read while the folder has it.
      const before = encodeClaudeProjectSlug(inner);
      await move(encodeClaudeProjectSlug(parent), to);
      expect((await lastRelocated()).nested).toEqual([{ fromSlug: before, toSlug: encodeClaudeProjectSlug(moved), fromPath: inner, toPath: moved }]);
    });

    // #47: a case-only rename moved the folder — its undo sets the name back, where case is ignored too.
    it('a case-only rename is undone: the folder\'s name, its records and the project inside come back', async () => {
      const at = path.join(root, 'caseundo');
      const from = path.join(at, 'Solo');
      const to = path.join(at, 'solo');
      const inner = path.join(from, 'App');
      fs.mkdirSync(inner, { recursive: true });
      for (const p of [from, inner]) writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(p), 'sessions-index.json'), { originalPath: p, entries: [] });
      const [slug, innerSlug] = [from, inner].map(encodeClaudeProjectSlug);
      pausedRunner(innerSlug);
      const named = (dir: string, name: string) => fs.readdirSync(dir).filter((n) => n.toLowerCase() === name.toLowerCase());

      const journalId = await move(slug, to);
      expect(fs.readdirSync(at)).toEqual(['solo']);
      const [movedSlug, movedInnerSlug] = [to, path.join(to, 'App')].map(encodeClaudeProjectSlug);
      expect(named(projectsDir(), slug)).toEqual([movedSlug]);

      await undo(journalId);
      expect(fs.readdirSync(at)).toEqual(['Solo']);
      expect(named(projectsDir(), slug)).toEqual([slug]);
      expect(named(projectsDir(), innerSlug)).toEqual([innerSlug]);
      expect(named(path.join(home, '.hammoc', 'script-runner'), innerSlug)).toEqual([innerSlug]);
      expect(runners(innerSlug)).toEqual(['inst1']);
      expect((await lastRelocated()).nested).toEqual([{ fromSlug: movedInnerSlug, toSlug: innerSlug, fromPath: path.join(to, 'App'), toPath: inner }]);
    });

    it('a case-only rename cut off after the folder moved is rolled back to its old name', async () => {
      const at = path.join(root, 'caseroll');
      const from = path.join(at, 'Solo');
      fs.mkdirSync(from, { recursive: true });
      writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(from), 'sessions-index.json'), { originalPath: from, entries: [] });
      const tool = await loadAgentRepoMove();
      const plan = await tool.planMove({ from, to: path.join(at, 'solo'), ...productionHomes() });
      expect(plan.ops.some((op) => op.phase !== 'move')).toBe(true);
      const cutOff = (op: { phase: string }) => {
        if (op.phase !== 'move') throw new Error('cut off');
      };
      await expect(tool.applyMove(plan, { log: cutOff })).rejects.toMatchObject({ rollbackIncomplete: false });
      expect(fs.readdirSync(at)).toEqual(['Solo']);
    });

    // verify58 #47: the undo of a case-only rename cut off before its journal was finished
    // (the server went down) tidies by the journal's steps — the runner folder at the origin
    // name is the project's own, not another's in the way.
    it('a case-only rename cut off before its journal finished is undone with its runner', async () => {
      const at = path.join(root, 'casecut');
      const from = path.join(at, 'Solo');
      fs.mkdirSync(from, { recursive: true });
      writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(from), 'sessions-index.json'), { originalPath: from, entries: [] });
      const slug = encodeClaudeProjectSlug(from);
      pausedRunner(slug);

      const journalId = await move(slug, path.join(at, 'solo'));
      cutOffJournal(journalId);
      await undo(journalId);
      expect(fs.readdirSync(at)).toEqual(['Solo']);
      expect(fs.readdirSync(path.join(home, '.hammoc', 'script-runner')).filter((n) => n.toLowerCase() === slug.toLowerCase())).toEqual([slug]);
      expect(runners(slug)).toEqual(['inst1']);
    });

    // verify55 new-B: the journal's pairs turned back name the merged folder twice.
    it('under two names the move merged: its undo takes it back to the name the engine reads, the runner listed', async () => {
      const parent = path.join(root, 'twonames', 'Parent');
      const inner = path.join(parent, 'a'.repeat(215 - parent.length));
      const to = path.join(root, 'twonames', 'Moved');
      fs.mkdirSync(inner, { recursive: true });
      const slug = encodeClaudeProjectSlug(inner);
      const [oldName] = legacyClaudeProjectSlugs(inner);
      expect(oldName > slug).toBe(true); // the journal lists it after: the last of the pairs
      writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(parent), 'sessions-index.json'), { originalPath: parent, entries: [] });
      for (const name of [slug, oldName]) writeJson(path.join(projectsDir(), name, 'sessions-index.json'), { originalPath: inner, entries: [] });
      pausedRunner(slug);

      const service = await getProjectRelocationService();
      relocationGate.setEngineSlugAdopter(() => {}); // the rename held back: both names stay
      try {
        const journalId = await move(encodeClaudeProjectSlug(parent), to);
        await undo(journalId);
      } finally {
        relocationGate.setEngineSlugAdopter(() => void service.adoptEngineSlugs({ fromScan: true }));
      }
      expect((await lastRelocated()).nested).toMatchObject([{ toSlug: slug, toPath: inner }]);
      expect(runners(slug)).toEqual(['inst1']);
      expect(runners(oldName)).toEqual([]);
    });

    // verify81 new-A: the tool (agent-repo-move 0.5.10) gives the moved name to the records under
    // the engine's name and leaves the old name's with a conflict note — the runner records Hammoc
    // joins before the move, the observability log after it.
    it('under two names, runner records and observability logs: the preview is clean, the move brings them to one name', async () => {
      const parent = path.join(root, 'twologs', 'Parent');
      const inner = path.join(parent, 'b'.repeat(215 - parent.length));
      const to = path.join(root, 'twologs', 'Moved');
      fs.mkdirSync(inner, { recursive: true });
      const slug = encodeClaudeProjectSlug(inner);
      const [oldName] = legacyClaudeProjectSlugs(inner);
      const movedSlug = encodeClaudeProjectSlug(path.join(to, path.basename(inner)));
      writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(parent), 'sessions-index.json'), { originalPath: parent, entries: [] });
      for (const name of [slug, oldName]) writeJson(path.join(projectsDir(), name, 'sessions-index.json'), { originalPath: inner, entries: [] });
      const runnerRoot = path.join(home, '.hammoc', 'script-runner');
      const logs = path.join(home, '.hammoc', 'observability');
      fs.mkdirSync(logs, { recursive: true });
      for (const [name, id] of [[slug, 'eng1'], [oldName, 'old1']] as const) {
        const store = new CheckpointStore(name, id);
        store.init({ scriptName: null, displayName: id, createdAt: past.toISOString(), state: 'created', initialSource: 'return 1;' });
        store.updateState('paused', 'paused by the user');
        fs.utimesSync(path.join(runnerRoot, name, id, 'meta.json'), past, past);
        sharedScriptRunnerRegistry.restore(name);
        fs.writeFileSync(path.join(logs, `${name}.jsonl`), `${JSON.stringify({ id: `call-${id}`, projectSlug: name })}\n`);
      }

      const service = await getProjectRelocationService();
      relocationGate.setEngineSlugAdopter(() => {}); // the same-path rename held back: both names stay
      try {
        const preview = (await service.plan(encodeClaudeProjectSlug(parent), to)).plan!;
        expect(preview).toMatchObject({ canApply: true, blockers: [] });
        expect(preview.notes.map((n) => n.code)).not.toContain('HAMMOC_OBSERVABILITY_CONFLICT');
        await move(encodeClaudeProjectSlug(parent), to);
      } finally {
        relocationGate.setEngineSlugAdopter(() => void service.adoptEngineSlugs({ fromScan: true }));
      }
      expect(fs.readdirSync(path.join(runnerRoot, movedSlug)).filter((n) => !n.endsWith('.json')).sort()).toEqual(['eng1', 'old1']);
      expect(fs.existsSync(path.join(runnerRoot, oldName))).toBe(false);
      const calls = fs.readFileSync(path.join(logs, `${movedSlug}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l).id);
      expect(calls.sort()).toEqual(['call-eng1', 'call-old1']);
      expect(fs.existsSync(path.join(logs, `${oldName}.jsonl`))).toBe(false);
    });
  });
});
