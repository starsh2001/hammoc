/**
 * RU-09.1.2 v2 verify28 new-A — a relocation keeps the conversations' last activity.
 *
 * The session list orders and dates conversations by their record files' mtime (Claude
 * transcript; Codex: the later of the record and its rollout — #52), and backfills an index entry
 * whose time differs from its file. The bundled agent-repo-move rewrites every transcript and
 * rollout naming the moved path; without keeping their times, every conversation of the project
 * dated "now" in rewrite order and the backfill overwrote the index's real times with it.
 *
 * RU-09.1.2 v2 verify29 new-A — and never as the very same time. A rollout is rewritten in place;
 * moved between paths of one length it keeps its size too, and a size-and-mtime change detector
 * (restic on Windows — the backup) then never read the new content. So the move is between two
 * paths of one length here, and each kept time ends just past the old one.
 *
 * Runs the REAL bundled tool through the production service, in the per-worker sandbox home
 * (vitest.setup.ts); CODEX_HOME is pinned inside it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const home = os.homedir(); // the per-worker sandbox
process.env.CODEX_HOME = path.join(home, '.codex');
delete process.env.HAMMOC_HOME_OVERRIDE;

const { getProjectRelocationService } = await import('../projectRelocationService.js');
const { projectService } = await import('../projectService.js');
const { sessionService, SessionService } = await import('../sessionService.js');
const { relocationGate } = await import('../projectRelocationGate.js');
const { encodeClaudeProjectSlug } = await import('../../utils/claudeProjectSlug.js');

const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ru0912-v28-'));
const fromPath = path.join(base, 'Repos', 'TimeApp');
const toPath = path.join(base, 'Moved', 'TimeApp'); // one length with fromPath: rewritten, a record keeps its size
const fromSlug = encodeClaudeProjectSlug(fromPath);
const toSlug = encodeClaudeProjectSlug(toPath);

// Last activity, deliberately not in session-id order: the rewrite walks the folder by name.
const times: Record<string, Date> = {
  aaaaaaaa: new Date('2026-01-05T10:00:00.000Z'), // oldest
  bbbbbbbb: new Date('2026-03-05T10:00:00.000Z'), // newest
  cx000001: new Date('2026-02-05T10:00:00.000Z'), // Codex, in between
  cx000002: new Date('2026-02-20T10:00:00.000Z'), // Codex, idle — kept compressed (ISSUE-198)
};
const rollout = path.join(home, '.codex', 'sessions', '2026', '02', '05', 'rollout-2026-02-05T10-00-00-cx000001.jsonl');
// Codex keeps an idle thread as `<rollout>.zst` while Hammoc's index still names the `.jsonl`.
const packedName = path.join(home, '.codex', 'sessions', '2026', '02', '20', 'rollout-2026-02-20T10-00-00-cx000002.jsonl');
const packed = `${packedName}.zst`;
const unpack = (file: string) => zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8');

const userLine = (text: string) => JSON.stringify({ type: 'user', cwd: fromPath, sessionId: 'x', message: { role: 'user', content: text } });
const assistantLine = (text: string) => JSON.stringify({ type: 'assistant', cwd: fromPath, sessionId: 'x', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const projectDir = (slug: string) => path.join(projectService.getClaudeProjectsDir(), slug);
const mtimeOf = (file: string) => fs.statSync(file).mtime.getTime();
const indexTimes = (slug: string) =>
  Object.fromEntries((JSON.parse(fs.readFileSync(path.join(projectDir(slug), 'sessions-index.json'), 'utf8')).entries as Array<{ sessionId: string; modified: string }>)
    .map((e) => [e.sessionId, e.modified]));
const rows = (list: Awaited<ReturnType<typeof sessionService.listSessionsBySlug>>) => list!.sessions.map((s): [string, string] => [s.sessionId, String(s.modified)]);
/** Just past the old time (1 ms; FAT's 2 s): the same last activity, never the same mtime. */
const expectJustPast = (actual: number, old: number) => {
  expect(actual).toBeGreaterThan(old);
  expect(actual - old).toBeLessThanOrEqual(2000);
};
const sameUpToStep = (after: Array<[string, string]>, before: Array<[string, string]>) => {
  expect(after.map(([id]) => id)).toEqual(before.map(([id]) => id));
  after.forEach(([, m], i) => expectJustPast(Date.parse(m), Date.parse(before[i][1])));
};

beforeAll(async () => {
  fs.mkdirSync(fromPath, { recursive: true });
  fs.mkdirSync(path.dirname(toPath), { recursive: true });
  fs.writeFileSync(path.join(fromPath, 'a.txt'), 'hello\n');
  await projectService.createProject({ path: fromPath, methodology: 'none' });

  const dir = projectDir(fromSlug);
  fs.mkdirSync(dir, { recursive: true });
  for (const id of ['aaaaaaaa', 'bbbbbbbb']) {
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${userLine(`prompt ${id}`)}\n${assistantLine('answer')}\n`);
  }
  fs.mkdirSync(path.dirname(rollout), { recursive: true });
  fs.writeFileSync(rollout, `${JSON.stringify({ type: 'session_meta', payload: { id: 'cx000001', cwd: fromPath } })}\n`);
  fs.mkdirSync(path.dirname(packed), { recursive: true });
  fs.writeFileSync(packed, zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session_meta', payload: { id: 'cx000002', cwd: fromPath } })}\n`)));

  const entry = (sessionId: string, extra: Record<string, unknown> = {}) => ({
    sessionId, firstPrompt: `prompt ${sessionId}`, messageCount: 2, created: times[sessionId].toISOString(), modified: times[sessionId].toISOString(), projectPath: fromPath, ...extra,
  });
  fs.writeFileSync(path.join(dir, 'sessions-index.json'), JSON.stringify({
    version: 1,
    entries: [entry('aaaaaaaa'), entry('bbbbbbbb'), entry('cx000001', { provider: 'codex', codexRolloutPath: rollout }), entry('cx000002', { provider: 'codex', codexRolloutPath: packedName })],
  }));
  for (const id of ['aaaaaaaa', 'bbbbbbbb']) fs.utimesSync(path.join(dir, `${id}.jsonl`), times[id], times[id]);
  fs.utimesSync(rollout, times.cx000001, times.cx000001);
  fs.utimesSync(packed, times.cx000002, times.cx000002);
  await getProjectRelocationService(); // warm the lazily wired service (dynamic imports)
}, 120_000);

afterAll(() => {
  relocationGate.resetForTests();
  fs.rmSync(base, { recursive: true, force: true });
  fs.rmSync(rollout, { force: true });
  fs.rmSync(packed, { force: true });
});

describe('a relocation keeps the conversations\' last activity (RU-09.1.2 v2 verify28 new-A · verify29 new-A)', { timeout: 120_000 }, () => {
  it('the record files keep their times just past the old ones, and the lists their order and times', async () => {
    const before = {
      page: rows(await sessionService.listSessionsBySlug(fromSlug, { limit: 20 })),
      full: rows(await sessionService.listSessionsBySlug(fromSlug, {})),
    };
    expect(before.page.map(([id]) => id)).toEqual(['bbbbbbbb', 'cx000002', 'cx000001', 'aaaaaaaa']);
    await SessionService.settleIndexWrites([fromSlug]);
    const indexBefore = indexTimes(fromSlug);
    const rolloutSize = fs.statSync(rollout).size;

    const service = await getProjectRelocationService();
    const started = await service.apply(fromSlug, { to: toPath });
    expect(started).toMatchObject({ started: true });
    const run = await service.waitFor(started.relocationId!, 60_000);
    expect(run?.status).toBe('succeeded');
    expect(run?.result?.toSlug).toBe(toSlug);

    // The tool did rewrite the records (the old path is gone from them) …
    const moved = projectDir(toSlug);
    expect(fs.readFileSync(path.join(moved, 'aaaaaaaa.jsonl'), 'utf8')).toContain(JSON.stringify(toPath).slice(1, -1));
    expect(fs.readFileSync(rollout, 'utf8')).toContain(JSON.stringify(toPath).slice(1, -1));
    // … the rollout in place, at its old size: only its mtime can tell a backup it changed …
    expect(fs.statSync(rollout).size).toBe(rolloutSize);
    // … and kept each one's last activity, just past it — never the very same mtime.
    expectJustPast(mtimeOf(path.join(moved, 'aaaaaaaa.jsonl')), times.aaaaaaaa.getTime());
    expectJustPast(mtimeOf(path.join(moved, 'bbbbbbbb.jsonl')), times.bbbbbbbb.getTime());
    expectJustPast(mtimeOf(rollout), times.cx000001.getTime());
    // The compressed rollout too: rewritten, still compressed, its last activity kept (ISSUE-198).
    expect(fs.existsSync(packedName)).toBe(false);
    expect(unpack(packed)).toContain(JSON.stringify(toPath).slice(1, -1));
    expectJustPast(mtimeOf(packed), times.cx000002.getTime());

    // Two reads of each path: same order and times as before the move (to the step), and the index too.
    for (let i = 0; i < 2; i++) {
      sameUpToStep(rows(await sessionService.listSessionsBySlug(toSlug, { limit: 20 })), before.page);
      sameUpToStep(rows(await sessionService.listSessionsBySlug(toSlug, {})), before.full);
      await SessionService.settleIndexWrites([toSlug]);
    }
    const indexAfter = indexTimes(toSlug);
    expect(Object.keys(indexAfter).sort()).toEqual(Object.keys(indexBefore).sort());
    for (const [id, m] of Object.entries(indexBefore)) {
      const step = Date.parse(indexAfter[id]) - Date.parse(m);
      expect(step).toBeGreaterThanOrEqual(0);
      expect(step).toBeLessThanOrEqual(2000);
    }
  });
});
