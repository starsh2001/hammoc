/**
 * RU-09.1.1 v2 #47 · verify57 new-A — a case-only rename where the file system ignores case but
 * Hammoc's comparison does not (macOS by default; a Windows or macOS folder mounted into Docker).
 * There `…-Solo` and `…-solo` are two slugs to Hammoc and one folder on disk: the tidying before
 * a move or its undo took the project's own guarded baseline for an earlier project's and set it
 * aside (a waiting outside change then applied), and found its runner records "at both slugs".
 * This PC's disk ignores case; the comparison is made to keep it, as it does off Windows. Real
 * tool, real services; the home is the suite's sandbox (vitest.setup.ts).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../utils/pathContainment.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/pathContainment.js')>();
  const comparablePath = (p: string) => path.resolve(p);
  const isWithin = (candidate: string, root: string) => {
    const [c, r] = [comparablePath(candidate), comparablePath(root)];
    return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  };
  return { ...actual, comparablePath, isWithin, samePath: (a: string, b: string) => comparablePath(a) === comparablePath(b) };
});
// Off Windows a path is named as given — no folder's case is read off the disk (`diskSpelling`).
// The paths here hold no links, so that is the resolved path itself.
const caseBlindBase = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../utils/claudeProjectSlug.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/claudeProjectSlug.js')>();
  const given = (p: string) => caseBlindBase.dir !== '' && path.resolve(p).toLowerCase().startsWith(caseBlindBase.dir.toLowerCase());
  return {
    ...actual,
    projectSlugKey: (slug: string) => slug,
    claudeEnginePath: (p: string) => (given(p) ? path.resolve(p) : actual.claudeEnginePath(p)),
    encodeClaudeProjectSlug: (p: string) => (given(p) ? path.resolve(p).replace(/[^a-zA-Z0-9-]/g, '-') : actual.encodeClaudeProjectSlug(p)),
  };
});

const home = os.homedir(); // the per-worker sandbox
process.env.CODEX_HOME = path.join(home, '.codex');
delete process.env.HAMMOC_HOME_OVERRIDE;

const { getProjectRelocationService } = await import('../projectRelocationService.js');
const { projectService } = await import('../projectService.js');
const { sharedScriptRunnerRegistry } = await import('../scriptRunner/scriptRunnerRegistry.js');
const { CheckpointStore } = await import('../scriptRunner/checkpointStore.js');
const { relocationGate } = await import('../projectRelocationGate.js');
const { guardedBaselineService } = await import('../guardedBaselineService.js');
const { encodeClaudeProjectSlug, projectSlugKey } = await import('../../utils/claudeProjectSlug.js');
const { samePath } = await import('../../utils/pathContainment.js');

const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'caseblind-'));
caseBlindBase.dir = base;
const past = new Date('2026-01-02T03:04:05Z');
const projectsDir = () => projectService.getClaudeProjectsDir();

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

/** A registered project at `at`, the session permission `plan` accepted and `bypassPermissions` waiting. */
async function guardedProject(at: string): Promise<void> {
  fs.mkdirSync(at, { recursive: true });
  writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(at), 'sessions-index.json'), { originalPath: at, entries: [] });
  writeJson(path.join(at, '.hammoc', 'session-permissions.json'), { 'sess-a': 'plan' });
  expect(await guardedBaselineService.ensure(at)).toBe(true);
  writeJson(path.join(at, '.hammoc', 'session-permissions.json'), { 'sess-a': 'bypassPermissions' });
}

async function expectStillGuarded(at: string): Promise<void> {
  expect((await projectService.readSessionPermissions(at))['sess-a']).toBe('plan');
  expect((await guardedBaselineService.read(at, 'session-permissions'))?.pending['sess-a']?.value).toBe('bypassPermissions');
  expect(fs.readdirSync(guardedBaselineService.root()).filter((n) => n.startsWith('.orphan'))).toEqual([]);
}

function pausedRunner(slug: string): void {
  const store = new CheckpointStore(slug, 'inst1');
  store.init({ scriptName: null, displayName: 'ad-hoc #1', createdAt: past.toISOString(), state: 'created', initialSource: 'return 1;' });
  store.updateState('paused', 'paused by the user');
  fs.utimesSync(path.join(home, '.hammoc', 'script-runner', slug, 'inst1', 'meta.json'), past, past);
  sharedScriptRunnerRegistry.restore(slug);
}

async function move(fromSlug: string, to: string): Promise<string> {
  const service = await getProjectRelocationService();
  const started = await service.apply(fromSlug, { to });
  expect(started).toMatchObject({ started: true });
  const run = await service.waitFor(started.relocationId!, 60_000);
  expect(run?.status).toBe('succeeded');
  return (run?.result as { journalId: string }).journalId;
}

/** A finished move's journal as a server that went down before writing it finished left it: in progress, its process gone. */
function cutOffJournal(journalId: string): void {
  const file = path.join(home, '.agent-repo-move', 'journal', journalId, 'journal.json');
  const journal = JSON.parse(fs.readFileSync(file, 'utf8'));
  journal.status = 'in-progress';
  journal.meta.pid = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(file, JSON.stringify(journal, null, 2));
}

async function undo(journalId: string): Promise<void> {
  const service = await getProjectRelocationService();
  const started = await service.undo(journalId);
  expect(started).toMatchObject({ started: true });
  expect((await service.waitFor(started.relocationId!, 60_000))?.status).toBe('succeeded');
}

beforeAll(async () => {
  await getProjectRelocationService(); // warm the lazily wired service (dynamic imports)
}, 120_000);

afterAll(() => {
  relocationGate.resetForTests();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('a case-only rename where the disk ignores case and the comparison does not', { timeout: 120_000 }, () => {
  it('the setting up already holds: the two spellings are two slugs to Hammoc and one folder on disk', () => {
    const probe = path.join(base, 'Probe');
    fs.mkdirSync(probe);
    expect(fs.existsSync(path.join(base, 'probe'))).toBe(true);
    expect(projectSlugKey(encodeClaudeProjectSlug(probe))).not.toBe(projectSlugKey(encodeClaudeProjectSlug(path.join(base, 'probe'))));
    expect(samePath(probe, path.join(base, 'probe'))).toBe(false);
  });

  // verify57 new-A, the move's side (as old as the move): the project's own guarded baseline stays.
  it('the move keeps the guarded baseline: the accepted mode holds and the outside change waits', async () => {
    const at = path.join(base, 'guardmove');
    const from = path.join(at, 'Solo');
    await guardedProject(from);

    await move(encodeClaudeProjectSlug(from), path.join(at, 'solo'));
    expect(fs.readdirSync(at)).toEqual(['solo']);
    await expectStillGuarded(path.join(at, 'solo'));
  });

  // verify57 new-A: the undo the #47 fix let start keeps it too.
  it('its undo keeps the guarded baseline: the accepted mode holds and the outside change waits', async () => {
    const at = path.join(base, 'guardundo');
    const from = path.join(at, 'Solo');
    const to = path.join(at, 'solo');
    fs.mkdirSync(from, { recursive: true });
    writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(from), 'sessions-index.json'), { originalPath: from, entries: [] });
    const journalId = await move(encodeClaudeProjectSlug(from), to);
    // The guarded state starts at the moved place, whatever the move left of the baseline.
    for (const n of fs.readdirSync(guardedBaselineService.root()).filter((n) => n.startsWith('.orphan'))) fs.rmSync(path.join(guardedBaselineService.root(), n), { recursive: true });
    fs.rmSync(guardedBaselineService.dirFor(to), { recursive: true, force: true });
    await guardedProject(to);
    expect((await projectService.readSessionPermissions(to))['sess-a']).toBe('plan');

    await undo(journalId);
    expect(fs.readdirSync(at)).toEqual(['Solo']);
    await expectStillGuarded(from);
  });

  // #47 (verify57 residual): the runner records are the project's own, not another's in the way.
  it('the undo of a project with a runner is not refused, and the runner is back under its slug', async () => {
    const at = path.join(base, 'runner');
    const from = path.join(at, 'Solo');
    fs.mkdirSync(from, { recursive: true });
    writeJson(path.join(projectsDir(), encodeClaudeProjectSlug(from), 'sessions-index.json'), { originalPath: from, entries: [] });
    const slug = encodeClaudeProjectSlug(from);
    pausedRunner(slug);

    const journalId = await move(slug, path.join(at, 'solo'));
    await undo(journalId);
    expect(fs.readdirSync(at)).toEqual(['Solo']);
    expect(fs.readdirSync(path.join(home, '.hammoc', 'script-runner')).filter((n) => n.toLowerCase() === slug.toLowerCase())).toEqual([slug]);
    expect(sharedScriptRunnerRegistry.list(slug).map((d) => d.instanceId)).toEqual(['inst1']);
  });

  // verify58 #47 · new-A: the undo of a move cut off before its journal was finished tidies by
  // the journal's steps (`setAsideBeforeRetry`) — the records at the origin name are the
  // project's own there too.
  it('the undo of a move cut off before its journal finished keeps the guarded baseline', async () => {
    const at = path.join(base, 'guardcut');
    const from = path.join(at, 'Solo');
    await guardedProject(from);

    const journalId = await move(encodeClaudeProjectSlug(from), path.join(at, 'solo'));
    await expectStillGuarded(path.join(at, 'solo'));
    cutOffJournal(journalId);
    await undo(journalId);
    expect(fs.readdirSync(at)).toEqual(['Solo']);
    await expectStillGuarded(from);
  });

  it('the undo of a move cut off before its journal finished is not refused for the runner, which is back under its slug', async () => {
    const at = path.join(base, 'runnercut');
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
    expect(sharedScriptRunnerRegistry.list(slug).map((d) => d.instanceId)).toEqual(['inst1']);
  });
});
