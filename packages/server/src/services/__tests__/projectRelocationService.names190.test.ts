/**
 * RU-01.2.1 v2 verify22 (#44): the Claude project folders Hammoc up to 1.9.0 named — the path
 * exactly as registered, one leading `-` dropped. Hammoc reads and Codex writes under the engine's
 * name, so unmerged such a folder keeps a project's card apart from what its turns write. Real tool
 * (agent-repo-move 0.5.9), real services; the home is the suite's sandbox (vitest.setup.ts). What
 * "as registered" means differs by platform: on POSIX the name has no leading hyphen, on Windows
 * it is the 8.3 spelling.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = os.homedir(); // the per-worker sandbox
process.env.CODEX_HOME = path.join(home, '.codex');
delete process.env.HAMMOC_HOME_OVERRIDE;

const { getProjectRelocationService } = await import('../projectRelocationService.js');
const { projectService } = await import('../projectService.js');
const { sessionService } = await import('../sessionService.js');
const { relocationGate } = await import('../projectRelocationGate.js');
const { encodeClaudeProjectSlug, projectSlugKey } = await import('../../utils/claudeProjectSlug.js');
const { CheckpointStore } = await import('../scriptRunner/checkpointStore.js');
const { harnessMcpService } = await import('../harnessMcpService.js');
const { engineProjectKey } = await import('../../utils/harnessPaths.js');

const windows = process.platform === 'win32';
const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'names190-'));
const parent = path.join(base, 'LongFolderNameOfTheProjects');
const past = new Date('2026-01-02T03:04:05Z');
const projectsDir = () => projectService.getClaudeProjectsDir();
const ledgerFile = path.join(home, '.hammoc', 'prompt-schedule.json');
const engineConfig = path.join(home, '.claude.json');

function shortSpelling(p: string): string {
  return execFileSync('cmd', ['/c', `for %I in ("${p}") do @echo %~sI`], { encoding: 'utf8', windowsVerbatimArguments: true }).trim();
}

fs.mkdirSync(parent, { recursive: true });
const shortParent = windows ? shortSpelling(parent) : parent;
const shortNamesHere = !windows || shortParent.includes('~');

/** The path as 1.9.0 had it registered, for a project folder in `parent`. */
const registered = (name: string) => path.join(shortParent, name);
const name190 = (p: string) => p.replace(/[^a-zA-Z0-9-]/g, '-').replace(/^-/, '');

function writeIndex(slug: string, index: unknown): void {
  const file = path.join(projectsDir(), slug, 'sessions-index.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(index, null, 2));
}

function readIndex(slug: string): { originalPath?: string; entries: Array<{ sessionId: string }> } {
  return JSON.parse(fs.readFileSync(path.join(projectsDir(), slug, 'sessions-index.json'), 'utf8'));
}

function writeTranscript(slug: string, sessionId: string, cwd: string): void {
  const file = path.join(projectsDir(), slug, `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', cwd, sessionId, message: { role: 'user', content: 'hi' } })}\n`);
  fs.utimesSync(file, past, past);
}

const exists = (slug: string) => fs.existsSync(path.join(projectsDir(), slug));
const codexEntry = (sessionId: string) => ({ sessionId, provider: 'codex' });

async function cards(folder: string) {
  const projects = await projectService.scanProjects();
  return projects.filter((p) => p.projectSlug.toLowerCase() === encodeClaudeProjectSlug(folder).toLowerCase());
}

beforeAll(async () => {
  await getProjectRelocationService(); // warm the lazily wired service (dynamic imports)
}, 120_000);

afterAll(() => {
  relocationGate.resetForTests();
  fs.rmSync(base, { recursive: true, force: true });
});

describe.skipIf(!shortNamesHere)('folders named by Hammoc up to 1.9.0 (verify22)', { timeout: 120_000 }, () => {
  it('the project list asks for the merge when it meets such a name', async () => {
    const real = path.join(parent, 'asked');
    fs.mkdirSync(real);
    const old = name190(registered('asked'));
    writeIndex(old, { originalPath: registered('asked'), entries: [] });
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

  it('a plain project: the card takes the name the Codex index is written under, its conversations with it', async () => {
    const real = path.join(parent, 'b-plain');
    fs.mkdirSync(real);
    const given = registered('b-plain');
    const old = name190(given);
    const engine = encodeClaudeProjectSlug(given);
    expect(projectSlugKey(old)).not.toBe(projectSlugKey(engine));
    writeIndex(old, { originalPath: given, entries: [] });
    writeTranscript(old, 'claude-b', given);
    writeIndex(engine, { entries: [codexEntry('codex-b')] });

    const service = await getProjectRelocationService();
    await service.adoptEngineSlugs();

    expect(exists(old)).toBe(false);
    const listed = await cards(real);
    expect(listed.map((p) => p.originalPath)).toEqual([real]);
    expect(projectSlugKey(listed[0].projectSlug)).toBe(projectSlugKey(engine));
    expect(await sessionService.listCodexSessionIds(listed[0].projectSlug)).toEqual(['codex-b']);
    expect(exists(path.join(engine, 'claude-b.jsonl'))).toBe(true);
    // Run from the path it is registered by now, the engine writes under this same name.
    expect(readIndex(engine).originalPath).toBe(real);
    expect(encodeClaudeProjectSlug(readIndex(engine).originalPath!)).toBe(engine);
  });

  // RU-09.1.1 v2 #90: a 1.9.0 tab or bookmark addresses the project by the folder's old name, gone
  // with the rename — the finished rename keeps it findable: the screen's list carries it, a
  // hidden copy answers a 1.9.0 screen, and the routes read the project's current name for it.
  it('after the rename the old name still finds the project (#90)', async () => {
    const { knownCurrentSlug } = await import('../../utils/legacySlugAliases.js');
    const real = path.join(parent, 'h-renamed');
    fs.mkdirSync(real);
    const given = registered('h-renamed');
    const old = name190(given);
    writeIndex(old, { originalPath: given, entries: [] });

    await (await getProjectRelocationService()).adoptEngineSlugs();
    expect(exists(old)).toBe(false);

    const list = projectService.withLegacyNames(await projectService.scanProjects());
    const [project] = list.filter((p) => p.originalPath === real && !p.hidden);
    expect(project.legacySlugs).toContain(old);
    expect(list.filter((p) => p.projectSlug === old).map((p) => [p.hidden, p.originalPath])).toEqual([[true, real]]);
    expect(knownCurrentSlug(old)).toBe(project.projectSlug);
  });

  // RU-09.1.1 v2 verify106 #91: a project talked in under 1.9.0 also has the engine's folder, so the
  // old one merges into it — the move's summary names the engine's folder before and after, and the
  // old name has to come from the folders the move really took away.
  async function expectOldNameFound(real: string, old: string): Promise<void> {
    const { knownCurrentSlug } = await import('../../utils/legacySlugAliases.js');
    const list = projectService.withLegacyNames(await projectService.scanProjects());
    const [project] = list.filter((p) => p.originalPath === real && !p.hidden);
    expect(project.legacySlugs).toContain(old);
    expect(list.filter((p) => p.projectSlug === old).map((p) => [p.hidden, p.originalPath])).toEqual([[true, real]]);
    expect(knownCurrentSlug(old)).toBe(project.projectSlug);
  }

  it('after a merge into the engine\'s folder the old name still finds the project (#91)', async () => {
    const real = path.join(parent, 'p-merged');
    fs.mkdirSync(real);
    const given = registered('p-merged');
    const old = name190(given);
    const engine = encodeClaudeProjectSlug(given);
    writeIndex(old, { originalPath: given, entries: [] });
    writeTranscript(engine, 'claude-p', given);

    await (await getProjectRelocationService()).adoptEngineSlugs();

    expect(exists(old)).toBe(false);
    expect(exists(path.join(engine, 'claude-p.jsonl'))).toBe(true);
    await expectOldNameFound(real, old);
  });

  it('a merge put off by a recent conversation keeps the old name too, once it runs (#91)', async () => {
    const real = path.join(parent, 'q-later');
    fs.mkdirSync(real);
    const given = registered('q-later');
    const old = name190(given);
    const engine = encodeClaudeProjectSlug(given);
    writeIndex(old, { originalPath: given, entries: [] });
    writeTranscript(engine, 'claude-q', given);
    const transcript = path.join(projectsDir(), engine, 'claude-q.jsonl');
    const now = new Date();
    fs.utimesSync(transcript, now, now);
    const service = await getProjectRelocationService();

    expect(await service.adoptEngineSlug(given, old)).toMatchObject({ reason: 'busy', code: 'RECENT_SESSION_WRITE' });
    expect(exists(old)).toBe(true);

    fs.utimesSync(transcript, past, past);
    expect(await service.adoptEngineSlug(given, old)).toBeNull();
    expect(exists(old)).toBe(false);
    await expectOldNameFound(real, old);
  });

  it('reached through a link: the registered folder and the engine\'s become one card', async () => {
    const real = path.join(parent, 'c-real');
    const link = path.join(parent, 'c-link');
    fs.mkdirSync(real);
    fs.symlinkSync(real, link, 'junction');
    const given = registered('c-link');
    const old = name190(given);
    const engine = encodeClaudeProjectSlug(given);
    writeIndex(old, { originalPath: given, entries: [] });
    // Only the Codex index under the engine's name: the merge must not lose the registered path (new-C).
    writeIndex(engine, { entries: [codexEntry('codex-c')] });

    const service = await getProjectRelocationService();
    await service.adoptEngineSlugs();

    expect(exists(old)).toBe(false);
    const listed = await cards(real);
    expect(listed).toHaveLength(1);
    expect(listed[0].originalPath).toBe(windows ? real : given);
    expect(await sessionService.listCodexSessionIds(listed[0].projectSlug)).toEqual(['codex-c']);
  });

  it('a registered project with no conversation yet, nothing under the engine\'s name', async () => {
    const real = path.join(parent, 'd-empty');
    fs.mkdirSync(real);
    const given = registered('d-empty');
    const old = name190(given);
    writeIndex(old, { originalPath: given, entries: [] });

    await (await getProjectRelocationService()).adoptEngineSlugs();

    expect(exists(old)).toBe(false);
    expect((await cards(real)).map((p) => p.originalPath)).toEqual([real]);
  });

  it('keeps the old name, and says so, when the engine\'s folder holds another project', async () => {
    const real = path.join(parent, 'e-taken');
    const other = path.join(parent, 'e-other');
    fs.mkdirSync(real);
    fs.mkdirSync(other);
    const given = registered('e-taken');
    const old = name190(given);
    const engine = encodeClaudeProjectSlug(given);
    writeIndex(old, { originalPath: given, entries: [{ sessionId: 'mine', projectPath: given }] });
    writeIndex(engine, { originalPath: other, entries: [{ sessionId: 'theirs', projectPath: other }] });

    const service = await getProjectRelocationService();
    const left = await service.adoptEngineSlug(given, old);

    // Reported left, so the sweep's retry spacing holds rather than every list asking again.
    expect(left).toMatchObject({ reason: 'plan-failed', code: 'CLAUDE_MERGE_CONFLICT' });
    expect(readIndex(old).entries.map((e) => e.sessionId)).toEqual(['mine']);
    expect(readIndex(engine).originalPath).toBe(other);
    expect(relocationGate.isActive()).toBe(false);
  });

  it('leaves a folder whose records name another project, whatever it is called', async () => {
    const mine = path.join(parent, 'f-mine');
    const theirs = path.join(parent, 'f-theirs');
    fs.mkdirSync(mine);
    fs.mkdirSync(theirs);
    const old = name190(registered('f-mine'));
    writeIndex(old, { originalPath: theirs, entries: [] });

    await (await getProjectRelocationService()).adoptEngineSlugs();

    expect(exists(old)).toBe(true);
    expect(exists(encodeClaudeProjectSlug(mine))).toBe(false);
    expect(readIndex(old).originalPath).toBe(theirs);
  });

  it.skipIf(!windows)('a project registered by an 8.3 path already at the engine\'s name is put right when the engine\'s own folder merges into it', async () => {
    const real = path.join(parent, 'g-plain');
    fs.mkdirSync(real);
    const given = registered('g-plain');
    const engine = encodeClaudeProjectSlug(given);
    const enginesOwn = name190(given);
    writeIndex(engine, { originalPath: given, entries: [] });
    writeTranscript(enginesOwn, 'claude-g', given);

    await (await getProjectRelocationService()).adoptEngineSlugs();

    expect(exists(enginesOwn)).toBe(false);
    expect(exists(path.join(engine, 'claude-g.jsonl'))).toBe(true);
    expect(readIndex(engine).originalPath).toBe(real);
  });

  // RU-09.1.1 v2 verify72 new-A: agent-repo-move 0.5.8 replaced the old name as a word everywhere in these files.
  it('a prompt or a runner script that says the old folder name keeps it; only the fields holding the name follow', async () => {
    const real = path.join(parent, 'k-word');
    fs.mkdirSync(real);
    const given = registered('k-word');
    const old = name190(given);
    const engine = encodeClaudeProjectSlug(given);
    writeIndex(old, { originalPath: given, entries: [] });
    const reservation = (id: string, prompt: string, projectSlug: string) => ({
      id,
      prompt,
      target: { kind: 'new-session', projectSlug, workingDirectory: real },
      recurrence: { kind: 'once', at: Date.now() + 3_600_000 },
      nextFireAt: Date.now() + 3_600_000,
      permissionMode: 'default',
      origin: 'user',
      status: 'active',
      createdAt: Date.now(),
      timezone: 'UTC',
    });
    const ownPrompt = `build ${old}`;
    const theirPrompt = `Deploy ${old} now. See ${old}/main.ts`;
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    fs.writeFileSync(ledgerFile, JSON.stringify({ entries: [reservation('own', ownPrompt, old), reservation('theirs', theirPrompt, 'other-project')] }, null, 2));
    const initialSource = `await hm.chat("clean up ${old}");`;
    new CheckpointStore(old, 'k1').init({ scriptName: null, displayName: old, createdAt: past.toISOString(), state: 'created', initialSource });

    try {
      await (await getProjectRelocationService()).adoptEngineSlugs();

      expect(exists(old)).toBe(false);
      const [own, theirs] = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).entries;
      expect(projectSlugKey(own.target.projectSlug)).toBe(projectSlugKey(engine));
      expect(own.prompt).toBe(ownPrompt);
      expect(theirs.target.projectSlug).toBe('other-project');
      expect(theirs.prompt).toBe(theirPrompt);
      const meta = JSON.parse(fs.readFileSync(path.join(home, '.hammoc', 'script-runner', engine, 'k1', 'meta.json'), 'utf8'));
      expect(projectSlugKey(meta.projectSlug)).toBe(projectSlugKey(engine));
      expect(meta.initialSource).toBe(initialSource);
      expect(meta.displayName).toBe(old);
    } finally {
      fs.rmSync(ledgerFile, { force: true });
    }
  });

  // RU-09.1.1 v2 verify72 new-B: the engine looks for that conversation under the folder's present name.
  it('stays under the old name, and says so, while a conversation in it started in another project', async () => {
    const real = path.join(parent, 'l-mixed');
    const other = path.join(parent, 'l-other');
    fs.mkdirSync(real);
    fs.mkdirSync(other);
    const given = registered('l-mixed');
    const old = name190(given);
    const engine = encodeClaudeProjectSlug(given);
    writeIndex(old, { originalPath: given, entries: [] });
    writeTranscript(old, 'mine', given);
    writeTranscript(old, 'theirs', other);

    const left = await (await getProjectRelocationService()).adoptEngineSlug(given, old);

    expect(left).toMatchObject({ reason: 'plan-failed', code: 'CLAUDE_MERGE_CONFLICT' });
    expect(exists(path.join(old, 'theirs.jsonl'))).toBe(true);
    expect(exists(engine)).toBe(false);
    expect(relocationGate.isActive()).toBe(false);
  });

  it('merges a conversation that started in a folder of the project, wherever it went later', async () => {
    const real = path.join(parent, 'l-below');
    const other = path.join(parent, 'l-later');
    fs.mkdirSync(path.join(real, 'pkg'), { recursive: true });
    fs.mkdirSync(other);
    const given = registered('l-below');
    const old = name190(given);
    const engine = encodeClaudeProjectSlug(given);
    writeIndex(old, { originalPath: given, entries: [] });
    writeTranscript(old, 'below', path.join(given, 'pkg'));
    fs.appendFileSync(path.join(projectsDir(), old, 'below.jsonl'), `${JSON.stringify({ type: 'user', cwd: other, sessionId: 'below' })}\n`);
    fs.utimesSync(path.join(projectsDir(), old, 'below.jsonl'), past, past);

    expect(await (await getProjectRelocationService()).adoptEngineSlug(given, old)).toBeNull();

    expect(exists(old)).toBe(false);
    expect(exists(path.join(engine, 'below.jsonl'))).toBe(true);
  });

  // RU-09.1.1 v2 verify72 new-C.
  it.skipIf(!windows)('the settings the engine keeps for a project registered by an 8.3 path follow it to the long spelling', async () => {
    const real = path.join(parent, 'm-local');
    fs.mkdirSync(real);
    const given = registered('m-local');
    const old = name190(given);
    const engine = encodeClaudeProjectSlug(given);
    writeIndex(old, { originalPath: given, entries: [] });
    const entry = { mcpServers: { 'my-local': { command: 'echo' } }, allowedTools: ['Read'] };
    fs.writeFileSync(engineConfig, JSON.stringify({ projects: { [engineProjectKey(given)]: entry, 'C:/elsewhere': { allowedTools: [] } } }, null, 2));
    const localCards = async () => (await harnessMcpService.listCards(engine)).cards.filter((c) => c.name === 'my-local').length;
    expect(await harnessMcpService.listCards(old).then((r) => r.cards.filter((c) => c.name === 'my-local').length)).toBe(1);

    try {
      await (await getProjectRelocationService()).adoptEngineSlugs();

      const { projects } = JSON.parse(fs.readFileSync(engineConfig, 'utf8'));
      expect(projects[engineProjectKey(given)]).toBeUndefined();
      expect(projects[engineProjectKey(real)]).toEqual(entry);
      expect(projects['C:/elsewhere']).toEqual({ allowedTools: [] });
      expect(readIndex(engine).originalPath).toBe(real);
      expect(await localCards()).toBe(1);
    } finally {
      fs.rmSync(engineConfig, { force: true });
    }
  });

  // RU-09.1.1 v2 verify73 #61: the merged index reads long already, so nothing is left spelled short to go by.
  it.skipIf(!windows)('those settings follow it too when the history it merges into already names the long spelling', async () => {
    const real = path.join(parent, 'o-both');
    fs.mkdirSync(real);
    const given = registered('o-both');
    const old = name190(given);
    const engine = encodeClaudeProjectSlug(given);
    writeIndex(old, { originalPath: given, entries: [] });
    writeIndex(engine, { originalPath: real, entries: [] });
    const entry = { mcpServers: { 'my-local': { command: 'echo' } }, allowedTools: ['Read'] };
    fs.writeFileSync(engineConfig, JSON.stringify({ projects: { [engineProjectKey(given)]: entry } }, null, 2));

    try {
      await (await getProjectRelocationService()).adoptEngineSlugs();

      expect(exists(old)).toBe(false);
      expect(readIndex(engine).originalPath).toBe(real);
      const { projects } = JSON.parse(fs.readFileSync(engineConfig, 'utf8'));
      expect(projects[engineProjectKey(given)]).toBeUndefined();
      expect(projects[engineProjectKey(real)]).toEqual(entry);
      expect((await harnessMcpService.listCards(engine)).cards.filter((c) => c.name === 'my-local')).toHaveLength(1);
    } finally {
      fs.rmSync(engineConfig, { force: true });
    }
  });
});

describe('registering a project', { timeout: 120_000 }, () => {
  // RU-09.1.1 v2 verify72 new-D.
  it.skipIf(!windows)('through a junction under a folder with `~` in its name: the junction is what is registered', async () => {
    const named = path.join(parent, 'n~tilde');
    const target = path.join(parent, 'n-target');
    fs.mkdirSync(named);
    fs.mkdirSync(target);
    const link = path.join(named, 'n-link');
    fs.symlinkSync(target, link, 'junction');
    try {
      const { project } = await projectService.createProject({ path: link, methodology: 'none' });
      expect(project.originalPath).toBe(link);
      expect(readIndex(encodeClaudeProjectSlug(link)).originalPath).toBe(link);
    } finally {
      fs.rmdirSync(link);
    }
  });

  it.skipIf(!windows || !shortNamesHere)('by an 8.3 path records the long spelling: the card and the engine then agree', async () => {
    const real = path.join(parent, 'h-new');
    fs.mkdirSync(real);
    const { project, isExisting } = await projectService.createProject({ path: registered('h-new'), methodology: 'none' });
    expect(isExisting).toBe(false);
    expect(project.originalPath).toBe(real);
    expect(project.projectSlug).toBe(encodeClaudeProjectSlug(real));
    expect(readIndex(project.projectSlug).originalPath).toBe(real);
  });

  it('again brings back a card whose index lost its path, keeping the index\'s entries', async () => {
    const real = path.join(parent, 'i-lost');
    fs.mkdirSync(real);
    const slug = encodeClaudeProjectSlug(real);
    writeIndex(slug, { entries: [codexEntry('codex-i')] });
    expect(await projectService.findProjectByPath(real)).toBeNull();

    await projectService.initializeClaudeProject(real);

    const found = await projectService.findProjectByPath(real);
    expect(found?.projectSlug).toBe(slug);
    expect(readIndex(slug).entries.map((e) => e.sessionId)).toEqual(['codex-i']);
  });

  it('leaves an index that already knows its path, and one it cannot read', async () => {
    const real = path.join(parent, 'j-known');
    fs.mkdirSync(real);
    const slug = encodeClaudeProjectSlug(real);
    fs.mkdirSync(path.join(projectsDir(), slug), { recursive: true });
    fs.writeFileSync(path.join(projectsDir(), slug, 'sessions-index.json'), 'not json');
    await projectService.initializeClaudeProject(real);
    expect(fs.readFileSync(path.join(projectsDir(), slug, 'sessions-index.json'), 'utf8')).toBe('not json');

    const other = path.join(parent, 'j-elsewhere');
    writeIndex(slug, { originalPath: other, entries: [] });
    await projectService.initializeClaudeProject(real);
    expect(readIndex(slug).originalPath).toBe(other);
  });
});
