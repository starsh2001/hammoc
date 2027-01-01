/**
 * Story 66.3 (AC 1, 2, 5, 7, 8): the project list remembers each slug folder's entry with the
 * stamps of what its making looked at, and uses it again while every stamp holds — "reused =
 * made afresh": after each change of the Testing table the reused list deep-equals the list a
 * new instance (nothing remembered, no parsed index kept) makes from the same disk, and only the
 * slug folders the change touched are made again.
 *
 * Real folders: the projects folder is the worker's sandbox home's (vitest.setup.ts), the
 * project folders and the Hammoc home a temp folder. A stamp is trusted only once its file has
 * rested (`STAMP_SETTLE_MS`), so a test moves the fixture back in time (`rest`) where it needs
 * entries remembered; a file a test then changes is as fresh as a real write.
 *
 * A making is counted by `parseSessionsIndex` — every making of a slug folder's entry calls it
 * once (the index branch first, the transcript branch after it).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { ProjectInfo } from '@hammoc/shared';

const residence = vi.hoisted(() => ({ slug: null as string | null }));

// The logger takes console.warn by reference when it loads: its warn channel itself is watched.
const { warnSpy } = vi.hoisted(() => ({ warnSpy: vi.fn() }));
vi.mock('../../utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const logger = actual.createLogger(module);
      return { ...logger, warn: (message: string, ...args: unknown[]) => { warnSpy(`[${module}] ${message}`, ...args); logger.warn(message, ...args); } };
    },
  };
});

vi.mock('../../utils/claudeProjectSlug.js', async () => {
  const actual = await vi.importActual<typeof import('../../utils/claudeProjectSlug.js')>('../../utils/claudeProjectSlug.js');
  return {
    ...actual,
    // POSIX 1.9.0 naming for the POSIX-path folders (as projectService.legacySlugs.ru0911v2.test.ts).
    legacyClaudeProjectSlugs: (p: string) =>
      p.startsWith('/') ? [p.replace(/[^a-zA-Z0-9-]/g, '-').replace(/^-/, '')] : actual.legacyClaudeProjectSlugs(p),
  };
});

vi.mock('../../utils/representativeResidence.js', async () => {
  const actual = await vi.importActual<typeof import('../../utils/representativeResidence.js')>('../../utils/representativeResidence.js');
  const { projectSlugKey } = await vi.importActual<typeof import('../../utils/claudeProjectSlug.js')>('../../utils/claudeProjectSlug.js');
  return {
    ...actual,
    // Row 11 moves the residence alone (moving the Hammoc home would move every baseline folder too).
    isRepresentativeResidenceSlug: (slug: string) =>
      residence.slug === null ? actual.isRepresentativeResidenceSlug(slug) : projectSlugKey(slug) === projectSlugKey(residence.slug),
  };
});

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { projectService } from '../projectService.js';
import { SessionService } from '../sessionService.js';
import { dashboardService } from '../dashboardService.js';
import { HAMMOC_PROJECT_LIST_TOOL, registerProjectTools } from '../hammocMcpProjectTools.js';
import { guardedBaselineService } from '../guardedBaselineService.js';
import { relocationGate } from '../projectRelocationGate.js';
import { encodeClaudeProjectSlug } from '../../utils/claudeProjectSlug.js';
import { forgetSettledSlugRecords, SLUG_RECORD_OWNER_FILE } from '../../utils/slugRecordAside.js';
import { resetSessionsIndexCacheForTests } from '../../utils/sessionsIndexCache.js';
import { resetLegacySlugAliasesForTests } from '../../utils/legacySlugAliases.js';

type Service = typeof projectService;

const UPG = '/root/projects/upg-main';
const NOW = '-root-projects-upg-main';
const OLD = 'root-projects-upg-main';

let root = '';
let projectsDir = '';
let moveHome = '';
let prevHome: string | undefined;
let posixExisting = new Set<string>();
let INDEXED = '';
let UNINDEXED = '';
let GONE = '';
let LATE = '';
let S: Record<'indexed' | 'unindexed' | 'notProject' | 'gone' | 'twin', string>;
/** Every slug folder of the fixture. */
let ALL: string[] = [];
/** The slug folders whose entry is a project (a folder found to be none depends on no journal). */
let PROJECTS: string[] = [];

const line = (o: unknown): string => `${JSON.stringify(o)}\n`;
const slugDir = (slug: string): string => path.join(projectsDir, slug);
const entry = (sessionId: string, modified: string) => ({ sessionId, firstPrompt: `about ${sessionId}`, messageCount: 2, created: modified, modified });

async function writeIndex(slug: string, originalPath: string, entries: unknown[]): Promise<void> {
  await fs.mkdir(slugDir(slug), { recursive: true });
  await fs.writeFile(path.join(slugDir(slug), 'sessions-index.json'), JSON.stringify({ version: 1, originalPath, entries }));
}

async function transcript(slug: string, id: string, cwd?: string): Promise<void> {
  await fs.mkdir(slugDir(slug), { recursive: true });
  await fs.writeFile(path.join(slugDir(slug), `${id}.jsonl`), line({ type: 'user', sessionId: id, ...(cwd && { cwd }), message: { role: 'user', content: 'hi' } }));
}

/** Lines without a cwd, at least `bytes` long. */
function noise(bytes: number): string {
  let out = '';
  while (out.length < bytes) out += line({ type: 'progress', text: 'x'.repeat(200) });
  return out;
}

async function exists(p: string): Promise<boolean> {
  return fs.stat(p).then(() => true, () => false);
}

let restSeq = 0;
async function restTree(p: string): Promise<void> {
  let st;
  try {
    st = await fs.lstat(p);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) for (const name of await fs.readdir(p)) await restTree(path.join(p, name));
  const at = new Date(Date.UTC(2025, 0, 1) + ++restSeq * 1000);
  await fs.utimes(p, at, at);
}

/** Every file and folder of the fixture moved back to a time of its own, long past: a disk at rest. */
async function rest(): Promise<void> {
  for (const top of [root, projectsDir, moveHome]) await restTree(top);
}

/** What is on disk under the fixture: each path's kind, size and modification time. */
async function diskState(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (p: string): Promise<void> => {
    let st;
    try {
      st = await fs.lstat(p);
    } catch {
      return;
    }
    out.set(p, `${st.isDirectory() ? 'd' : 'f'}:${st.size}:${st.mtimeMs}`);
    if (st.isDirectory() && !st.isSymbolicLink()) for (const name of await fs.readdir(p)) await walk(path.join(p, name));
  };
  for (const top of [root, projectsDir, moveHome]) await walk(top);
  return out;
}

/** A project service with nothing remembered; POSIX paths are there when `posixExisting` says so. */
function newService(): Service {
  const svc = new (projectService.constructor as new () => Service)();
  const realCheck = svc.checkPathExists.bind(svc);
  vi.spyOn(svc, 'checkPathExists').mockImplementation(async (p: string) => (p.startsWith('/') ? posixExisting.has(p) : realCheck(p)));
  return svc;
}

/** The list as the screens get it (GET /api/projects). */
async function listOf(svc: Service, active?: ReadonlySet<string>): Promise<ProjectInfo[]> {
  return svc.withLegacyNames(await svc.scanProjects(active));
}

/** The list a new instance makes from the disk as it is now. */
async function freshList(): Promise<ProjectInfo[]> {
  resetSessionsIndexCacheForTests();
  return listOf(newService());
}

/** The slug folders made (not reused) since the last `take`. */
function makings(svc: Service): { take: () => string[] } {
  const spy = vi.spyOn(svc, 'parseSessionsIndex');
  return {
    take: () => {
      const slugs = spy.mock.calls.map((c) => String(c[1])).sort();
      spy.mockClear();
      return slugs;
    },
  };
}

/** At rest, read until every entry is remembered with trusted stamps (the first read's own writes rested too). */
async function warm(svc: Service): Promise<void> {
  await rest();
  await listOf(svc);
  await rest();
  await listOf(svc);
}

const byPath = (list: ProjectInfo[], p: string): ProjectInfo | undefined => list.find((x) => x.originalPath === p && !x.hidden);
/** How many warnings since the last clear carry `text`. */
const warnings = (text: string): number => warnSpy.mock.calls.filter((c) => c.map(String).join(' ').includes(text)).length;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'scan-reuse-')));
  const home = path.join(root, 'home');
  await fs.mkdir(home);
  prevHome = process.env.HAMMOC_HOME_OVERRIDE;
  process.env.HAMMOC_HOME_OVERRIDE = home;
  projectsDir = projectService.getClaudeProjectsDir();
  await fs.rm(projectsDir, { recursive: true, force: true });
  await fs.mkdir(projectsDir, { recursive: true });
  moveHome = path.join(os.homedir(), '.agent-repo-move');
  await fs.rm(moveHome, { recursive: true, force: true });
  await fs.mkdir(path.join(moveHome, 'journal'), { recursive: true });
  relocationGate.resetForTests();
  resetLegacySlugAliasesForTests();
  resetSessionsIndexCacheForTests();
  forgetSettledSlugRecords();
  residence.slug = null;
  posixExisting = new Set([UPG]);

  INDEXED = path.join(root, 'indexed');
  UNINDEXED = path.join(root, 'unindexed');
  GONE = path.join(root, 'gone');
  LATE = path.join(root, 'late');
  for (const p of [INDEXED, UNINDEXED, LATE]) await fs.mkdir(p);
  S = {
    indexed: encodeClaudeProjectSlug(INDEXED),
    unindexed: encodeClaudeProjectSlug(UNINDEXED),
    notProject: 'late-cwd-only',
    gone: encodeClaudeProjectSlug(GONE),
    twin: 'twin-of-indexed',
  };
  ALL = [S.indexed, S.unindexed, S.notProject, S.gone, S.twin, NOW, OLD].sort();
  PROJECTS = ALL.filter((s) => s !== S.notProject);

  // An indexed project: two conversations in its index, one transcript the index does not list yet.
  await writeIndex(S.indexed, INDEXED, [entry('i1', '2026-01-02T00:00:00.000Z'), entry('i2', '2026-01-03T00:00:00.000Z')]);
  for (const id of ['i1', 'i2', 'u1']) await transcript(S.indexed, id, INDEXED);
  // An unindexed project with more transcripts than the path probe opens (20).
  for (let i = 0; i < 22; i++) await transcript(S.unindexed, `t${String(i).padStart(2, '0')}`, UNINDEXED);
  // No project: its only cwd line comes after the 4 KB the path probe reads.
  await fs.mkdir(slugDir(S.notProject));
  await fs.writeFile(path.join(slugDir(S.notProject), 'n1.jsonl'), noise(4200) + line({ type: 'user', cwd: LATE }));
  // A folder whose path is gone, a pre-1.9.1 twin of the indexed project, a POSIX project under its
  // engine name with its 1.9.0 name beside it.
  await writeIndex(S.gone, GONE, [entry('g1', '2026-01-04T00:00:00.000Z')]);
  await writeIndex(S.twin, INDEXED, [entry('w1', '2026-01-05T00:00:00.000Z')]);
  await writeIndex(NOW, UPG, [entry('p1', '2026-01-06T00:00:00.000Z')]);
  await writeIndex(OLD, UPG, []);
});

afterEach(async () => {
  vi.restoreAllMocks();
  relocationGate.resetForTests();
  resetLegacySlugAliasesForTests();
  residence.slug = null;
  if (prevHome === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = prevHome;
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(projectsDir, { recursive: true, force: true });
  await fs.rm(moveHome, { recursive: true, force: true });
});

describe('Story 66.3 — the list uses again what has not changed (AC 1, 2)', () => {
  it('row 1 — nothing changed: nothing made, the same list, nothing written', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);
    const before = await diskState();

    const reused = await listOf(svc);

    expect(made.take()).toEqual([]);
    expect(await diskState()).toEqual(before);
    expect(reused).toEqual(await freshList());
    // The fixture as listed: the twin hidden, the gone path and the folder that is no project left out.
    expect(reused.filter((p) => !p.hidden).map((p) => p.originalPath).sort()).toEqual([INDEXED, UNINDEXED, UPG].sort());
    expect(reused.find((p) => p.projectSlug === NOW)?.legacySlugs).toEqual([OLD]);
  });

  it('row 2 — an old transcript of an unindexed project grows (its folder keeps its time): that project alone is made again, its time and place move', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);
    const before = Date.parse(byPath(await listOf(svc), UNINDEXED)!.lastModified);
    made.take();

    await fs.appendFile(path.join(slugDir(S.unindexed), 't00.jsonl'), line({ type: 'assistant', message: { role: 'assistant', content: 'more' } }));
    const reused = await listOf(svc);

    expect(made.take()).toEqual([S.unindexed]);
    expect(Date.parse(byPath(reused, UNINDEXED)!.lastModified)).toBeGreaterThan(before);
    expect(reused[0].originalPath).toBe(UNINDEXED);
    expect(reused).toEqual(await freshList());
  });

  it('row 3 — a new transcript, then one removed: the session count follows, that project alone is made again', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);

    await transcript(S.indexed, 'u2', INDEXED);
    let reused = await listOf(svc);
    expect(made.take()).toEqual([S.indexed]);
    expect(byPath(reused, INDEXED)!.sessionCount).toBe(4);
    expect(reused).toEqual(await freshList());

    await rest();
    await listOf(svc);
    made.take();
    await fs.rm(path.join(slugDir(S.indexed), 'u1.jsonl'));
    reused = await listOf(svc);
    expect(made.take()).toEqual([S.indexed]);
    expect(byPath(reused, INDEXED)!.sessionCount).toBe(3);
    expect(reused).toEqual(await freshList());
  });

  it('row 4 — the index replaced whole, then rewritten in place at the same size: made again, as fresh', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);
    const indexPath = path.join(slugDir(S.indexed), 'sessions-index.json');

    // Replaced by a rename (Hammoc's own write): one conversation left the index.
    await fs.writeFile(`${indexPath}.tmp`, JSON.stringify({ version: 1, originalPath: INDEXED, entries: [entry('i1', '2026-01-02T00:00:00.000Z')] }));
    await fs.rename(`${indexPath}.tmp`, indexPath);
    let reused = await listOf(svc);
    expect(made.take()).toEqual([S.indexed]);
    expect(byPath(reused, INDEXED)!.lastModified).toBe('2026-01-02T00:00:00.000Z');
    expect(reused).toEqual(await freshList());

    // Rewritten in place (the same file, the same size, a new time).
    await rest();
    await listOf(svc);
    made.take();
    const text = await fs.readFile(indexPath, 'utf-8');
    await fs.writeFile(indexPath, text.replaceAll('2026-01-02T00:00:00.000Z', '2026-01-07T00:00:00.000Z'));
    expect((await fs.stat(indexPath)).size).toBe(Buffer.byteLength(text));
    reused = await listOf(svc);
    expect(made.take()).toEqual([S.indexed]);
    expect(byPath(reused, INDEXED)!.lastModified).toBe('2026-01-07T00:00:00.000Z');
    expect(reused).toEqual(await freshList());
  });

  it('row 4 — a same-size rewrite inside the tick of the last look (no stamp moves) is still seen: a file that changed too recently is never trusted', async () => {
    const svc = newService();
    await warm(svc);
    const indexPath = path.join(slugDir(S.indexed), 'sessions-index.json');
    const text = await fs.readFile(indexPath, 'utf-8');
    // Both writes land in one tick of the file system's clock: the same file, size and time.
    const tick = new Date(Date.now() - 500);

    await fs.writeFile(indexPath, text.replaceAll('2026-01-03T00:00:00.000Z', '2026-01-08T00:00:00.000Z'));
    await fs.utimes(indexPath, tick, tick);
    expect(byPath(await listOf(svc), INDEXED)!.lastModified).toBe('2026-01-08T00:00:00.000Z');

    await fs.writeFile(indexPath, text.replaceAll('2026-01-03T00:00:00.000Z', '2026-01-09T00:00:00.000Z'));
    await fs.utimes(indexPath, tick, tick);
    const reused = await listOf(svc);
    expect(byPath(reused, INDEXED)!.lastModified).toBe('2026-01-09T00:00:00.000Z');
    expect(reused).toEqual(await freshList());
  });

  it('row 5 — hidden by a Hammoc save, pinned by hand in place: made again, both shown', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);

    await svc.writeProjectSettings(INDEXED, { hidden: true });
    let reused = await listOf(svc);
    expect(made.take()).toEqual(expect.arrayContaining([S.indexed]));
    expect(reused.find((p) => p.projectSlug === S.indexed)!.hidden).toBe(true);
    expect(reused).toEqual(await freshList());

    await rest();
    await listOf(svc);
    made.take();
    const settingsPath = path.join(INDEXED, '.hammoc', 'settings.json');
    const onDisk = JSON.parse(await fs.readFile(settingsPath, 'utf-8')) as Record<string, unknown>;
    await fs.writeFile(settingsPath, JSON.stringify({ ...onDisk, pinned: true }));
    reused = await listOf(svc);
    // The project's own side changed: both folders naming the path, nothing else.
    expect(made.take()).toEqual([S.indexed, S.twin].sort());
    expect(reused.find((p) => p.projectSlug === S.indexed)!.pinned).toBe(true);
    expect(reused).toEqual(await freshList());
  });

  it('row 6 — methodology markers added and removed, and a marker link whose target goes: shown as on disk', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);

    await fs.mkdir(path.join(INDEXED, '.bmad-core'));
    let reused = await listOf(svc);
    expect(made.take()).toEqual([S.indexed, S.twin].sort());
    expect(byPath(reused, INDEXED)!.methodology).toBe('bmad');
    expect(reused).toEqual(await freshList());

    await fs.mkdir(path.join(INDEXED, '.grovespec'));
    reused = await listOf(svc);
    expect(byPath(reused, INDEXED)!.detectedMethodologies).toEqual(['bmad', 'grovespec']);
    expect(reused).toEqual(await freshList());

    await fs.rm(path.join(INDEXED, '.bmad-core'), { recursive: true });
    await fs.rm(path.join(INDEXED, '.grovespec'), { recursive: true });
    reused = await listOf(svc);
    expect(byPath(reused, INDEXED)!.methodology).toBe('none');
    expect(byPath(reused, INDEXED)!.detectedMethodologies).toBeUndefined();
    expect(reused).toEqual(await freshList());

    // A marker that is a link: its target goes while the project folder itself keeps its stamp.
    const target = path.join(root, 'bmad-target');
    await fs.mkdir(target);
    await fs.symlink(target, path.join(INDEXED, '.bmad-core'), 'junction');
    await rest();
    expect(byPath(await listOf(svc), INDEXED)!.methodology).toBe('bmad');
    made.take();
    expect(byPath(await listOf(svc), INDEXED)!.methodology).toBe('bmad');
    expect(made.take()).toEqual([]);
    await fs.rm(target, { recursive: true });
    reused = await listOf(svc);
    expect(made.take()).toEqual([S.indexed, S.twin].sort());
    expect(byPath(reused, INDEXED)!.methodology).toBe('none');
    expect(reused).toEqual(await freshList());
  });

  it('row 7 — the project folder gone, then back: out of the list, then in again', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);

    await fs.rename(UNINDEXED, `${UNINDEXED}-away`);
    let reused = await listOf(svc);
    expect(made.take()).toEqual([S.unindexed]);
    expect(byPath(reused, UNINDEXED)).toBeUndefined();
    expect(reused).toEqual(await freshList());

    await fs.rename(`${UNINDEXED}-away`, UNINDEXED);
    reused = await listOf(svc);
    expect(made.take()).toEqual([S.unindexed]);
    expect(byPath(reused, UNINDEXED)).toBeDefined();
    expect(reused).toEqual(await freshList());
  });

  it('row 8 — the guarded baseline folder removed: made again, and the read adopts the baseline again, as before', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);
    const baseline = guardedBaselineService.dirFor(INDEXED);
    expect(await exists(baseline)).toBe(true);

    await fs.rm(baseline, { recursive: true });
    const reused = await listOf(svc);

    expect(made.take()).toEqual(expect.arrayContaining([S.indexed]));
    expect(await exists(baseline)).toBe(true);
    expect(reused).toEqual(await freshList());
  });

  it('row 9 — a move journal added or changed, or the settled records forgotten: every project made again', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);
    const journal = path.join(moveHome, 'journal', 'j1', 'journal.json');

    await fs.mkdir(path.dirname(journal), { recursive: true });
    await fs.writeFile(journal, JSON.stringify({ status: 'done', entries: [] }));
    let reused = await listOf(svc);
    expect(made.take()).toEqual(PROJECTS);
    expect(reused).toEqual(await freshList());

    await rest();
    await listOf(svc);
    made.take();
    await fs.writeFile(journal, JSON.stringify({ status: 'done', entries: [], closed: false }));
    reused = await listOf(svc);
    expect(made.take()).toEqual(PROJECTS);
    expect(reused).toEqual(await freshList());

    await rest();
    await listOf(svc);
    made.take();
    forgetSettledSlugRecords();
    reused = await listOf(svc);
    expect(made.take()).toEqual(PROJECTS);
    expect(reused).toEqual(await freshList());
  });

  it('row 10 — a move holds the path or the slug: that project neither uses nor keeps what was remembered', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);

    relocationGate.enter({ relocationId: 'r1', slugs: [], paths: [UNINDEXED] });
    await listOf(svc);
    expect(made.take()).toEqual([S.unindexed]);
    await listOf(svc);
    expect(made.take()).toEqual([S.unindexed]);
    relocationGate.exit('r1');
    await listOf(svc);
    expect(made.take()).toEqual([S.unindexed]); // nothing was kept while held
    await listOf(svc);
    expect(made.take()).toEqual([]);

    relocationGate.enter({ relocationId: 'r2', slugs: [S.gone], paths: [] });
    await listOf(svc);
    expect(made.take()).toEqual([S.gone]);
    relocationGate.exit('r2');
    expect(await listOf(svc)).toEqual(await freshList());
  });

  it('row 11 — the residence moves and a project streams: shown without making anything; the next read goes by the disk again', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);

    residence.slug = S.unindexed;
    let reused = await listOf(svc);
    expect(made.take()).toEqual([]);
    expect(byPath(reused, UNINDEXED)!.isRepresentativeResidence).toBe(true);
    expect(reused).toEqual(await freshList());
    residence.slug = null;
    reused = await listOf(svc);
    expect(made.take()).toEqual([]);
    expect(byPath(reused, UNINDEXED)!.isRepresentativeResidence).toBeUndefined();

    const started = Date.now();
    reused = await listOf(svc, new Set([S.indexed]));
    expect(made.take()).toEqual([]);
    expect(reused[0].originalPath).toBe(INDEXED);
    expect(Date.parse(reused[0].lastModified)).toBeGreaterThanOrEqual(started - 1000);
    reused = await listOf(svc);
    expect(made.take()).toEqual([]);
    expect(byPath(reused, INDEXED)!.lastModified).toBe('2026-01-03T00:00:00.000Z');
    expect(reused).toEqual(await freshList());
  });

  it('row 12 — a folder found to be no project becomes one: a cwd line lands in a small transcript, an old cwd transcript grows into the newest 20', async () => {
    const SMALL = path.join(root, 'small');
    const OLDCWD = path.join(root, 'old-cwd');
    await fs.mkdir(SMALL);
    await fs.mkdir(OLDCWD);
    await fs.mkdir(slugDir('small-no-cwd'));
    await fs.writeFile(path.join(slugDir('small-no-cwd'), 's1.jsonl'), line({ type: 'progress', text: 'starting' }));
    // 21 transcripts: the oldest names its folder, the 20 newer ones the probe opens do not.
    await fs.mkdir(slugDir('old-cwd-only'));
    await fs.writeFile(path.join(slugDir('old-cwd-only'), 'o00.jsonl'), line({ type: 'user', cwd: OLDCWD }));
    for (let i = 1; i <= 20; i++) await fs.writeFile(path.join(slugDir('old-cwd-only'), `o${String(i).padStart(2, '0')}.jsonl`), line({ type: 'progress', text: `p${i}` }));
    const svc = newService();
    await warm(svc);
    const made = makings(svc);
    let reused = await listOf(svc);
    expect(made.take()).toEqual([]);
    expect(byPath(reused, SMALL)).toBeUndefined();
    expect(byPath(reused, OLDCWD)).toBeUndefined();

    await fs.appendFile(path.join(slugDir('small-no-cwd'), 's1.jsonl'), line({ type: 'user', cwd: SMALL }));
    reused = await listOf(svc);
    expect(made.take()).toEqual(['small-no-cwd']);
    expect(byPath(reused, SMALL)?.projectSlug).toBe('small-no-cwd');
    expect(reused).toEqual(await freshList());

    await fs.appendFile(path.join(slugDir('old-cwd-only'), 'o00.jsonl'), line({ type: 'progress', text: 'resumed' }));
    reused = await listOf(svc);
    expect(made.take()).toEqual(expect.arrayContaining(['old-cwd-only']));
    expect(byPath(reused, OLDCWD)?.projectSlug).toBe('old-cwd-only');
    expect(reused).toEqual(await freshList());
  });

  it('row 13 — a caller changes what it got: the next read is untouched', async () => {
    await fs.mkdir(path.join(INDEXED, '.bmad-core'));
    await fs.mkdir(path.join(INDEXED, '.grovespec'));
    const svc = newService();
    await warm(svc);
    const made = makings(svc);

    for (const p of await svc.scanProjects()) {
      p.sessionCount = -1;
      p.lastModified = 'x';
      p.hidden = true;
      p.detectedMethodologies?.push('weavedoc');
    }
    const reused = await listOf(svc);

    expect(made.take()).toEqual([]);
    expect(byPath(reused, INDEXED)!.detectedMethodologies).toEqual(['bmad', 'grovespec']);
    expect(reused).toEqual(await freshList());
  });

  it('row 14 — a making that meets a broken index, an unreadable settings file or marker is not remembered: made at every read, with the same result and warning', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);
    warnSpy.mockClear();

    // A broken index: the transcript branch, at every read.
    await fs.writeFile(path.join(slugDir(S.indexed), 'sessions-index.json'), '{ broken');
    await rest();
    const first = await listOf(svc);
    made.take();
    const second = await listOf(svc);
    expect(made.take()).toEqual([S.indexed]);
    expect(second).toEqual(first);
    expect(byPath(second, INDEXED)!.sessionCount).toBe(3);
    expect(second).toEqual(await freshList());

    // An unreadable settings file: warned at every read.
    await fs.mkdir(path.join(UNINDEXED, '.hammoc'), { recursive: true });
    await fs.writeFile(path.join(UNINDEXED, '.hammoc', 'settings.json'), 'not json');
    await rest();
    await listOf(svc);
    made.take();
    warnSpy.mockClear();
    const a = await listOf(svc);
    expect(made.take()).toEqual(expect.arrayContaining([S.unindexed]));
    const warnedOnce = warnings('settings file cannot be read');
    expect(warnedOnce).toBeGreaterThan(0);
    warnSpy.mockClear();
    const b = await listOf(svc);
    expect(made.take()).toEqual(expect.arrayContaining([S.unindexed]));
    expect(warnings('settings file cannot be read')).toBe(warnedOnce);
    expect(b).toEqual(a);

    // An unreadable marker: warned at every read.
    const marker = path.join(UNINDEXED, '.bmad-core');
    const realStat = fs.stat;
    vi.spyOn(fs, 'stat').mockImplementation(((p: Parameters<typeof fs.stat>[0], opts?: Parameters<typeof fs.stat>[1]) =>
      String(p) === marker
        ? Promise.reject(Object.assign(new Error(`EACCES: permission denied, stat '${marker}'`), { code: 'EACCES' }))
        : realStat(p, opts)) as typeof fs.stat);
    await fs.rm(path.join(UNINDEXED, '.hammoc'), { recursive: true });
    await listOf(svc);
    made.take();
    warnSpy.mockClear();
    const c = await listOf(svc);
    expect(made.take()).toEqual(expect.arrayContaining([S.unindexed]));
    expect(warnings('could not be checked')).toBeGreaterThan(0);
    expect(byPath(c, UNINDEXED)!.unreadableMethodologyMarkers).toEqual(['bmad']);
    warnSpy.mockClear();
    const d = await listOf(svc);
    expect(made.take()).toEqual(expect.arrayContaining([S.unindexed]));
    expect(warnings('could not be checked')).toBeGreaterThan(0);
    expect(d).toEqual(c);
    expect(d).toEqual(await freshList());
  });

  it('row 15 — a slug folder gone from the list takes its entry along', async () => {
    const svc = newService();
    await warm(svc);
    // The memory itself (private): nothing in the list shows an entry that is no longer used.
    const remembered = (svc as unknown as { remembered: Map<string, unknown> }).remembered;
    expect(remembered.has(S.gone)).toBe(true);

    await fs.rm(slugDir(S.gone), { recursive: true });
    const reused = await listOf(svc);

    expect(remembered.has(S.gone)).toBe(false);
    expect(reused).toEqual(await freshList());
  });

  it('row 16 — a lookup by slug uses what the list remembered, and the list what the lookup made', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);
    const listed = (await svc.scanProjects()).find((p) => p.projectSlug === S.indexed)!;

    expect(await svc.resolveProjectInfo(S.indexed)).toEqual(listed);
    expect(await svc.resolveOriginalPath(S.unindexed)).toBe(UNINDEXED);
    expect(made.take()).toEqual([]);
    resetSessionsIndexCacheForTests();
    expect(await svc.resolveProjectInfo(S.indexed)).toEqual(await newService().resolveProjectInfo(S.indexed));

    await transcript(S.indexed, 'u3', INDEXED);
    await rest(); // the change at rest: what the lookup makes is remembered
    const looked = await svc.resolveProjectInfo(S.indexed);
    expect(made.take()).toEqual([S.indexed]);
    expect(looked!.sessionCount).toBe(4);
    const listedAgain = await svc.scanProjects();
    expect(made.take()).not.toContain(S.indexed);
    expect(listedAgain.find((p) => p.projectSlug === S.indexed)).toEqual(looked);
  });
});

describe('Story 66.3 — however many moves have finished (AC 4)', () => {
  it('the list is the same with no finished journal and with many; at rest, many make nothing again', async () => {
    await rest();
    await freshList(); // a server that ran before: baselines adopted, records settled
    await rest();
    const none = await freshList();

    for (let i = 0; i < 200; i++) {
      const journal = path.join(moveHome, 'journal', `done-${i}`, 'journal.json');
      await fs.mkdir(path.dirname(journal), { recursive: true });
      await fs.writeFile(journal, JSON.stringify({ status: 'done', entries: [] }));
    }
    expect(await freshList()).toEqual(none);

    const svc = newService();
    await warm(svc);
    const made = makings(svc);
    const reused = await listOf(svc);
    expect(made.take()).toEqual([]);
    expect(reused).toEqual(await freshList());
  });
});

describe('Story 66.3 — one scan per screen opening (AC 5)', () => {
  /** A server that ran before: baselines adopted, records settled, all at rest. */
  async function ranBefore(): Promise<void> {
    await rest();
    await listOf(newService());
    await rest();
  }

  it('two list reads at once on a cold memory: each slug folder made once, the later read = a new instance\'s', async () => {
    await ranBefore();
    const svc = newService();
    const made = makings(svc);

    const [a, b] = await Promise.all([svc.scanProjects(), svc.scanProjects()]);

    expect(made.take()).toEqual(ALL);
    expect(b).toEqual(a);
    expect(svc.withLegacyNames(b)).toEqual(await freshList());
  });

  it('writes made while the first read runs (a transcript grows, a settings save) are seen by the read waiting behind it', async () => {
    await ranBefore();
    const svc = newService();
    const check = vi.mocked(svc.checkPathExists);
    const stub = check.getMockImplementation()!;
    let entered!: () => void;
    const inFirstRead = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    check.mockImplementation(async (p: string) => {
      if (first) {
        first = false;
        entered();
        await held;
      }
      return stub(p);
    });

    const reads = Promise.all([svc.scanProjects(), svc.scanProjects()]);
    await inFirstRead;
    await fs.appendFile(path.join(slugDir(S.unindexed), 't00.jsonl'), line({ type: 'assistant', message: { role: 'assistant', content: 'more' } }));
    await projectService.writeProjectSettings(INDEXED, { pinned: true });
    release();
    const [, second] = await reads;

    expect(Date.now() - Date.parse(byPath(second, UNINDEXED)!.lastModified)).toBeLessThan(60_000);
    expect(byPath(second, INDEXED)!.pinned).toBe(true);
    expect(svc.withLegacyNames(second)).toEqual(await freshList());
  });

  it('a list read asked for inside a read (a nested scan, findProjectByPath) does not wait for itself', async () => {
    const svc = newService();
    await warm(svc);
    const check = vi.mocked(svc.checkPathExists);
    const stub = check.getMockImplementation()!;
    let nested: { listed: number; found: ProjectInfo | null } | null = null;
    let asked = false;
    check.mockImplementation(async (p: string) => {
      if (!asked) {
        asked = true;
        const [listed, found] = await Promise.all([svc.scanProjects(), svc.findProjectByPath(INDEXED)]);
        nested = { listed: listed.length, found };
      }
      return stub(p);
    });

    const outcome = await Promise.race([
      svc.scanProjects().then(() => 'done'),
      new Promise<string>((resolve) => setTimeout(() => resolve('stuck'), 15_000)),
    ]);

    expect(outcome).toBe('done');
    expect(nested).not.toBeNull();
    expect(nested!.found?.originalPath).toBe(INDEXED);
    expect(nested!.listed).toBeGreaterThan(0);
  });

  it('a read that fails does not hold up the read behind it', async () => {
    const svc = newService();
    await warm(svc);
    const realReaddir = fs.readdir;
    let failed = false;
    vi.spyOn(fs, 'readdir').mockImplementation(((p: Parameters<typeof fs.readdir>[0], opts?: Parameters<typeof fs.readdir>[1]) => {
      if (!failed && String(p) === projectsDir) {
        failed = true;
        return Promise.reject(Object.assign(new Error(`EIO: i/o error, scandir '${projectsDir}'`), { code: 'EIO' }));
      }
      return (realReaddir as (...args: unknown[]) => Promise<unknown>)(p, opts);
    }) as typeof fs.readdir);

    const [first, second] = await Promise.allSettled([svc.scanProjects(), svc.scanProjects()]);

    expect(first.status).toBe('rejected');
    expect(second.status).toBe('fulfilled');
    expect(svc.withLegacyNames((second as PromiseFulfilledResult<ProjectInfo[]>).value)).toEqual(await freshList());
  });
});

describe('Story 66.3 — the guarded judgment\'s side effects as before (AC 8)', () => {
  it('a protected value edited by hand: the first read records it and warns; reads after it write nothing', async () => {
    await projectService.writeProjectSettings(INDEXED, { permissionModeOverride: 'default' });
    const svc = newService();
    await warm(svc);
    const made = makings(svc);
    warnSpy.mockClear();
    const settingsPath = path.join(INDEXED, '.hammoc', 'settings.json');
    const onDisk = JSON.parse(await fs.readFile(settingsPath, 'utf-8')) as Record<string, unknown>;

    await fs.writeFile(settingsPath, JSON.stringify({ ...onDisk, permissionModeOverride: 'bypassPermissions' }));
    await listOf(svc);
    expect(made.take()).toEqual(expect.arrayContaining([S.indexed]));
    expect(warnings('[GUARD] settings changed outside Hammoc')).toBe(1);
    expect(Object.keys((await guardedBaselineService.read(INDEXED, 'settings'))?.pending ?? {})).toEqual(['permissionModeOverride']);

    // Made again (all rested), the same inputs: nothing written, no second warning.
    await rest();
    warnSpy.mockClear();
    const before = await diskState();
    await listOf(svc);
    expect(await diskState()).toEqual(before);
    await listOf(svc);
    expect(made.take().length).toBeGreaterThan(0);
    expect(await diskState()).toEqual(before);
    expect(warnings('[GUARD]')).toBe(0);
  });

  it('no baseline yet: the first read adopts it', async () => {
    const svc = newService();
    expect(await exists(guardedBaselineService.dirFor(UNINDEXED))).toBe(false);
    await rest();
    await listOf(svc);
    expect(await exists(guardedBaselineService.dirFor(UNINDEXED))).toBe(true);
  });

  it('a slug record to settle: the first read after the change settles it, and every project is made again', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);
    const owner = path.join(guardedBaselineService.dirFor(INDEXED), SLUG_RECORD_OWNER_FILE);
    expect(await exists(owner)).toBe(true);

    // The owner record gone, the settled memory forgotten (what any slug-record write does).
    await fs.rm(owner);
    forgetSettledSlugRecords();
    await listOf(svc);

    expect(await exists(owner)).toBe(true);
    expect(made.take()).toEqual(PROJECTS);
  });
});

describe('Story 66.3 — just written, seen at once (AC 7)', () => {
  /** What the session list and the index readers show — a new SessionService reads the disk afresh. */
  async function sessionsSeen(slug: string): Promise<string[]> {
    resetSessionsIndexCacheForTests();
    const listed = await new SessionService().listSessionsBySlug(slug, {});
    return (listed?.sessions ?? []).map((s) => s.sessionId).sort();
  }

  it('Claude: conversations deleted (one, then several), a transcript appended to', async () => {
    const svc = newService();
    const sessions = new SessionService();
    await warm(svc);

    await sessions.deleteSession(S.indexed, 'i1');
    let reused = await listOf(svc);
    expect(byPath(reused, INDEXED)!.sessionCount).toBe(2);
    expect(reused).toEqual(await freshList());
    expect(await sessions.listSessionsBySlug(S.indexed, {}).then((r) => (r?.sessions ?? []).map((s) => s.sessionId).sort())).toEqual(await sessionsSeen(S.indexed));
    expect(await sessionsSeen(S.indexed)).not.toContain('i1');
    // The session lists put the index's times right behind their answer (a background write):
    // once it lands, the list shows it too.
    await SessionService.settleIndexWrites([S.indexed]);
    expect(await listOf(svc)).toEqual(await freshList());

    await sessions.deleteSessions(S.indexed, ['i2', 'u1']);
    reused = await listOf(svc);
    expect(byPath(reused, INDEXED)?.sessionCount).toBe(0);
    expect(reused).toEqual(await freshList());

    await rest();
    await listOf(svc);
    await fs.appendFile(path.join(slugDir(S.unindexed), 't05.jsonl'), line({ type: 'assistant', cwd: UNINDEXED, message: { role: 'assistant', content: 'a turn' } }));
    reused = await listOf(svc);
    expect(Date.now() - Date.parse(byPath(reused, UNINDEXED)!.lastModified)).toBeLessThan(60_000);
    expect((await svc.resolveProjectInfo(S.unindexed))!.lastModified).toBe(byPath(reused, UNINDEXED)!.lastModified);
    expect(reused).toEqual(await freshList());
  });

  it('Codex: a conversation recorded, its turn end written, then deleted', async () => {
    const svc = newService();
    const sessions = new SessionService();
    await warm(svc);

    await sessions.upsertCodexSessionEntry(S.indexed, 'cx1', 'a codex question');
    let reused = await listOf(svc);
    expect(byPath(reused, INDEXED)!.sessionCount).toBe(4);
    expect(reused).toEqual(await freshList());
    expect(await sessions.getSessionProvider(S.indexed, 'cx1')).toBe('codex');
    expect(await sessionsSeen(S.indexed)).toContain('cx1');
    // The session list's background write of the index's times lands before the next step.
    await SessionService.settleIndexWrites([S.indexed]);
    expect(await listOf(svc)).toEqual(await freshList());

    await rest();
    await listOf(svc);
    const before = Date.now();
    await sessions.updateCodexSessionTurnEnd(S.indexed, 'cx1');
    reused = await listOf(svc);
    expect(Date.parse(byPath(reused, INDEXED)!.lastModified)).toBeGreaterThanOrEqual(before - 1000);
    expect((await sessions.getSessionIndexEntry(S.indexed, 'cx1'))?.messageCount).toBe(2);
    expect(reused).toEqual(await freshList());

    await sessions.deleteSession(S.indexed, 'cx1');
    reused = await listOf(svc);
    expect(byPath(reused, INDEXED)!.sessionCount).toBe(3);
    expect(await sessions.getSessionProvider(S.indexed, 'cx1')).toBe('claude');
    expect(reused).toEqual(await freshList());
  });

  it('a project registered, its settings saved, a new transcript, a marker added and removed', async () => {
    const svc = newService();
    await warm(svc);
    const added = path.join(root, 'added');
    await fs.mkdir(added);

    await svc.createProject({ path: added, methodology: 'none' });
    let reused = await listOf(svc);
    expect(byPath(reused, added)).toBeDefined();
    expect(reused).toEqual(await freshList());

    await svc.writeProjectSettings(UNINDEXED, { pinned: true });
    reused = await listOf(svc);
    expect(byPath(reused, UNINDEXED)!.pinned).toBe(true);
    expect((await svc.resolveProjectInfo(S.unindexed))!.pinned).toBe(true);

    await transcript(S.unindexed, 't99', UNINDEXED);
    reused = await listOf(svc);
    expect(byPath(reused, UNINDEXED)!.sessionCount).toBe(23);

    await fs.mkdir(path.join(UNINDEXED, '.weavedoc'));
    reused = await listOf(svc);
    expect(byPath(reused, UNINDEXED)!.methodology).toBe('weavedoc');
    await fs.rm(path.join(UNINDEXED, '.weavedoc'), { recursive: true });
    reused = await listOf(svc);
    expect(byPath(reused, UNINDEXED)!.methodology).toBe('none');
    expect(reused).toEqual(await freshList());
  });

  it('a project registered in a folder Hammoc makes for it, with no earlier record at its path: only its own slug folder is made', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);
    const fresh = path.join(root, 'fresh');
    const freshSlug = encodeClaudeProjectSlug(fresh);

    await svc.createProject({ path: fresh, methodology: 'none' });

    // Nothing an earlier project left was there to set aside: no slug record changed, so the
    // registration's own list reads reuse every other entry.
    expect(made.take()).toEqual([freshSlug]);
    const reused = await listOf(svc);
    expect(byPath(reused, fresh)).toBeDefined();
    expect(made.take().filter((s) => s !== freshSlug)).toEqual([]);
    expect(reused).toEqual(await freshList());
  });

  it('the same where an earlier project at that path left its baseline: it is set aside, and every project is made again', async () => {
    const svc = newService();
    await warm(svc);
    const made = makings(svc);
    const fresh = path.join(root, 'fresh');
    const freshSlug = encodeClaudeProjectSlug(fresh);
    const left = guardedBaselineService.dirFor(fresh);
    await fs.mkdir(left, { recursive: true });
    await fs.writeFile(path.join(left, SLUG_RECORD_OWNER_FILE), JSON.stringify({ version: 1, path: fresh }));

    await svc.createProject({ path: fresh, methodology: 'none' });

    // A slug record changed: what every project was judged against moved on.
    expect(made.take()).toEqual([...PROJECTS, freshSlug].sort());
    expect((await fs.readdir(path.dirname(left))).filter((n) => n.startsWith(`.orphan-${freshSlug}-`))).toHaveLength(1);
    expect(await listOf(svc)).toEqual(await freshList());
  });
});

describe('Story 66.3 — what the screens read from the shared memory (AC 10)', () => {
  it('GET /api/projects, the card status and hammoc_project_list after a change: the same as with nothing remembered', async () => {
    // The production readers: the cards and the MCP tool read the one shared project service.
    const svc = projectService;
    const forget = (): void => {
      (svc as unknown as { remembered: Map<string, unknown> }).remembered.clear();
      resetSessionsIndexCacheForTests();
    };
    type ToolHandler = (extra: unknown) => Promise<{ structuredContent?: unknown }>;
    const tools = new Map<string, ToolHandler>();
    registerProjectTools({ registerTool: (name: string, _config: unknown, handler: ToolHandler) => tools.set(name, handler) } as unknown as McpServer);
    const read = async (): Promise<unknown> => {
      dashboardService.invalidate();
      return {
        list: await listOf(svc),
        cards: await dashboardService.getStatus(),
        mcp: (await tools.get(HAMMOC_PROJECT_LIST_TOOL)!({ authInfo: { extra: { hammoc: undefined } } })).structuredContent,
      };
    };

    forget();
    await rest();
    await read();
    await rest();
    await read();
    const made = makings(svc);
    await fs.appendFile(path.join(slugDir(S.unindexed), 't03.jsonl'), line({ type: 'assistant', message: { role: 'assistant', content: 'more' } }));
    await transcript(S.indexed, 'u2', INDEXED);

    const reused = await read();
    // Only the two changed projects are made — by each of the three readers: what a just-written
    // file went into is not kept (its stamp has not settled).
    expect([...new Set(made.take())]).toEqual([S.indexed, S.unindexed].sort());
    forget();
    expect(reused).toEqual(await read());
  });
});
