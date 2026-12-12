/**
 * RU-09.1.2 v2 — the session list's two paths agree (#7–#10, #20, #21), deletes keep their
 * records honest (#13, #14, #18) and take the Claude engine's own folders along (#31), index
 * writers share one lock per folder (#15), and a read does not write into a project being
 * relocated (#16).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, utimesSync, rmSync, existsSync, readFileSync } from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { SessionService } from '../sessionService.js';
import { relocationGate } from '../projectRelocationGate.js';

const slug = 'ru0912-project';
let root: string;
let codexRoot: string;
let svc: SessionService;

const projectDir = () => path.join(root, slug);
const userLine = (text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
const metaLine = () => JSON.stringify({ type: 'file-history-snapshot' });

function writeSession(sessionId: string, lines: string[]): void {
  mkdirSync(projectDir(), { recursive: true });
  writeFileSync(path.join(projectDir(), `${sessionId}.jsonl`), `${lines.join('\n')}\n`);
}

function writeIndex(entries: Array<Record<string, unknown>>): void {
  mkdirSync(projectDir(), { recursive: true });
  writeFileSync(path.join(projectDir(), 'sessions-index.json'), JSON.stringify({ version: 1, entries }));
}

const readIndexIds = () =>
  (JSON.parse(readFileSync(path.join(projectDir(), 'sessions-index.json'), 'utf-8')).entries as Array<{ sessionId: string }>).map((e) => e.sessionId);

/** A codex rollout in the store's YYYY/MM/DD layout. */
function codexRollout(sid: string): string {
  const dir = path.join(codexRoot, '2026', '10', '27');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-10-27T00-00-00-${sid}.jsonl`);
  writeFileSync(file, '{}\n');
  return file;
}

const entry = (sessionId: string, firstPrompt: string, modified: string, extra: Record<string, unknown> = {}) =>
  ({ sessionId, firstPrompt, messageCount: firstPrompt ? 1 : 0, created: modified, modified, ...extra });

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'ru0912-sessions-'));
  codexRoot = mkdtempSync(path.join(os.tmpdir(), 'ru0912-codex-'));
  svc = new SessionService({ claudeProjectsDir: root, codexSessionsDir: codexRoot });
});
afterEach(async () => {
  vi.restoreAllMocks();
  relocationGate.resetForTests();
  // A list read backfills stale index entries in the background (#52) — let them land first.
  await SessionService.settleIndexWrites([slug]);
  rmSync(root, { recursive: true, force: true });
  rmSync(codexRoot, { recursive: true, force: true });
});

describe('page path', () => {
  it('a list one longer than the page counts the overflow row in the total (#7)', async () => {
    const ids = Array.from({ length: 21 }, (_, i) => `s${String(i).padStart(2, '0')}`);
    for (const id of ids) writeSession(id, [userLine(`prompt ${id}`)]);
    writeIndex(ids.map((id, i) => entry(id, `prompt ${id}`, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString())));

    const page = await svc.listSessionsBySlug(slug, { limit: 20 });
    expect(page!.sessions).toHaveLength(20);
    expect(page!.total).toBe(21);
  });

  it('a running session cached as empty is read from its file (#10)', async () => {
    writeSession('running', [metaLine(), userLine('first question')]);
    writeIndex([entry('running', '', '2026-01-01T00:00:00.000Z')]);

    const page = await svc.listSessionsBySlug(slug, { limit: 20, activeStreamStartTimes: new Map([['running', Date.now()]]) });
    expect(page!.sessions.map((s) => s.sessionId)).toEqual(['running']);
    expect(page!.sessions[0].firstPrompt).toBe('first question');
  });

  it('a file deleted between the directory read and its stat is skipped, not "no sessions" (#21)', async () => {
    writeSession('kept', [userLine('kept')]);
    writeSession('gone', [userLine('gone')]);
    const realStat = fsp.stat;
    vi.spyOn(fsp, 'stat').mockImplementation(async (p, ...rest) => {
      if (String(p).endsWith('gone.jsonl')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return realStat(p as string, ...(rest as []));
    });

    const page = await svc.listSessionsBySlug(slug, { limit: 20 });
    expect(page!.sessions.map((s) => s.sessionId)).toEqual(['kept']);
  });

  it('any other read failure reaches the caller (#21)', async () => {
    writeSession('a', [userLine('a')]);
    vi.spyOn(fsp, 'readdir').mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    await expect(svc.listSessionsBySlug(slug, { limit: 20 })).rejects.toThrow('EACCES');
  });
});

describe('full path agrees with the page path', () => {
  it('pinned sorts above streaming (#8)', async () => {
    writeSession('pinned', [userLine('pinned')]);
    writeSession('streaming', [userLine('streaming')]);
    writeIndex([
      entry('pinned', 'pinned', '2026-01-01T00:00:00.000Z'),
      entry('streaming', 'streaming', '2026-01-02T00:00:00.000Z'),
    ]);
    const list = await svc.listSessionsBySlug(slug, {
      pinnedSessionIds: new Set(['pinned']),
      activeStreamStartTimes: new Map([['streaming', Date.now()]]),
    });
    expect(list!.sessions.map((s) => s.sessionId)).toEqual(['pinned', 'streaming']);
  });

  it('an index entry with an empty prompt stays hidden (#9)', async () => {
    writeSession('empty', [metaLine()]);
    writeSession('full', [userLine('hello')]);
    writeIndex([entry('empty', '', '2026-01-02T00:00:00.000Z'), entry('full', 'hello', '2026-01-01T00:00:00.000Z')]);
    const list = await svc.listSessionsBySlug(slug, {});
    expect(list!.sessions.map((s) => s.sessionId)).toEqual(['full']);
  });

  it('a running session cached as empty is read from its file (#10)', async () => {
    writeSession('running', [metaLine(), userLine('first question')]);
    writeIndex([entry('running', '', '2026-01-01T00:00:00.000Z')]);
    const list = await svc.listSessionsBySlug(slug, { activeStreamStartTimes: new Map([['running', Date.now()]]) });
    expect(list!.sessions.map((s) => [s.sessionId, s.firstPrompt])).toEqual([['running', 'first question']]);
  });

  it('a Claude entry whose file is gone is no session; a codex entry stays (#20)', async () => {
    writeSession('real', [userLine('real')]);
    writeIndex([
      entry('real', 'real', '2026-01-01T00:00:00.000Z'),
      entry('summarizer-temp', 'You are a conversation summarizer.', '2026-01-02T00:00:00.000Z'),
      entry('codex-thread', 'codex prompt', '2026-01-03T00:00:00.000Z', { provider: 'codex' }),
    ]);
    const list = await svc.listSessionsBySlug(slug, {});
    expect(list!.sessions.map((s) => s.sessionId).sort()).toEqual(['codex-thread', 'real']);
  });
});

describe('deletes', () => {
  const failIndexWrites = () => {
    const realRename = fsp.rename;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith('sessions-index.json')) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return realRename(from, to);
    });
  };

  it('a codex delete whose index write fails throws and keeps the rollout (#13)', async () => {
    const rollout = codexRollout('cx1');
    writeIndex([entry('cx1', 'codex', '2026-01-01T00:00:00.000Z', { provider: 'codex', codexRolloutPath: rollout })]);
    failIndexWrites();
    await expect(svc.deleteSession(slug, 'cx1')).rejects.toThrow('EIO');
    expect(existsSync(rollout)).toBe(true);
  });

  it('a batch whose index write fails reports its codex sessions failed and keeps their rollouts (#13)', async () => {
    const rollout = codexRollout('cx2');
    writeSession('claude1', [userLine('c')]);
    writeIndex([
      entry('cx2', 'codex', '2026-01-01T00:00:00.000Z', { provider: 'codex', codexRolloutPath: rollout }),
      entry('claude1', 'c', '2026-01-01T00:00:00.000Z'),
    ]);
    failIndexWrites();
    const result = await svc.deleteSessions(slug, ['cx2', 'claude1']);
    expect(result).toMatchObject({ deleted: 1, failed: 1, deletedIds: ['claude1'] });
    expect(existsSync(rollout)).toBe(true);
  });

  it('the session\'s own folder goes with it — single and batch (#14)', async () => {
    for (const sid of ['one', 'two']) {
      writeSession(sid, [userLine(sid)]);
      mkdirSync(path.join(projectDir(), sid, 'subagents'), { recursive: true });
      writeFileSync(path.join(projectDir(), sid, 'subagents', 'agent-a.jsonl'), '{}\n');
    }
    await svc.deleteSession(slug, 'one');
    await svc.deleteSessions(slug, ['two']);
    expect(existsSync(path.join(projectDir(), 'one'))).toBe(false);
    expect(existsSync(path.join(projectDir(), 'two'))).toBe(false);
  });

  it('a batch names the sessions it deleted (#18)', async () => {
    writeSession('ok', [userLine('ok')]);
    mkdirSync(path.join(projectDir(), 'stuck.jsonl')); // a transcript that cannot be unlinked
    const result = await svc.deleteSessions(slug, ['ok', 'stuck']);
    expect(result).toMatchObject({ deleted: 1, failed: 1, deletedIds: ['ok'] });
  });
});

describe('the Claude engine folders go with a Claude session (#31)', () => {
  // A `.claude/projects` layout, so the engine's `file-history` / `session-env` sit beside it.
  let claudeDir: string;
  let engineSvc: SessionService;
  const dir = () => path.join(claudeDir, 'projects', slug);
  const engineFolders = (sid: string) => [path.join(claudeDir, 'file-history', sid), path.join(claudeDir, 'session-env', sid)];
  function seed(sid: string, lines: string[]): void {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(path.join(dir(), `${sid}.jsonl`), `${lines.join('\n')}\n`);
    for (const folder of engineFolders(sid)) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, 'abc@v1'), 'pre-edit copy');
    }
  }
  const present = (sid: string) => engineFolders(sid).map((f) => existsSync(f));

  beforeEach(() => {
    claudeDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'ru0912-engine-')), '.claude');
    engineSvc = new SessionService({ claudeProjectsDir: path.join(claudeDir, 'projects'), codexSessionsDir: codexRoot });
  });
  afterEach(() => {
    rmSync(path.dirname(claudeDir), { recursive: true, force: true });
  });

  it('single and batch deletes remove them; another session keeps its own', async () => {
    for (const sid of ['one', 'two', 'other']) seed(sid, [userLine(sid)]);
    await engineSvc.deleteSession(slug, 'one');
    await engineSvc.deleteSessions(slug, ['two']);
    expect(present('one')).toEqual([false, false]);
    expect(present('two')).toEqual([false, false]);
    expect(present('other')).toEqual([true, true]);
  });

  it('a phantom cleanup removes them', async () => {
    seed('ghost', [metaLine()]);
    expect(await engineSvc.cleanupPhantomSessions(slug)).toEqual(['ghost']);
    expect(present('ghost')).toEqual([false, false]);
  });

  it('a deleted project removes them for its Claude sessions', async () => {
    seed('kept-by-project', [userLine('p')]);
    await engineSvc.forgetDeletedProjectSessions(slug, [{ sessionId: 'kept-by-project', codex: false }]);
    expect(present('kept-by-project')).toEqual([false, false]);
  });

  it('a batch session that failed to delete keeps them', async () => {
    for (const folder of engineFolders('stuck')) mkdirSync(folder, { recursive: true });
    mkdirSync(path.join(dir(), 'stuck.jsonl'), { recursive: true }); // a transcript that cannot be unlinked
    const result = await engineSvc.deleteSessions(slug, ['stuck']);
    expect(result).toMatchObject({ deleted: 0, failed: 1 });
    expect(present('stuck')).toEqual([true, true]);
  });
});

describe('index writers', () => {
  it.skipIf(process.platform !== 'win32')('two spellings of one Windows slug queue on one lock (#15)', async () => {
    const order: string[] = [];
    let release!: () => void;
    const first = SessionService.runUnderIndexLock('D--repo-app', async () => {
      order.push('first:start');
      await new Promise<void>((resolve) => { release = resolve; });
      order.push('first:end');
    });
    const second = SessionService.runUnderIndexLock('d--repo-app', async () => {
      order.push('second');
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first:start', 'first:end', 'second']);
  });

  it('a rollout-path cache refresh does not write into a project being relocated (#16)', async () => {
    const rollout = codexRollout('cx3');
    const stale = path.join(codexRoot, 'gone.jsonl');
    writeIndex([entry('cx3', 'codex', '2026-01-01T00:00:00.000Z', { provider: 'codex', codexRolloutPath: stale })]);
    const before = readFileSync(path.join(projectDir(), 'sessions-index.json'), 'utf-8');

    expect(relocationGate.enter({ relocationId: 'move-1', slugs: [slug], paths: [] })).toBe(true);
    await expect(svc.getCodexRolloutPath(slug, 'cx3')).resolves.toBe(rollout);
    await SessionService.settleIndexWrites([slug]);
    expect(readFileSync(path.join(projectDir(), 'sessions-index.json'), 'utf-8')).toBe(before);

    relocationGate.exit('move-1');
    await svc.getCodexRolloutPath(slug, 'cx3');
    expect(readIndexIds()).toEqual(['cx3']);
    expect(JSON.parse(readFileSync(path.join(projectDir(), 'sessions-index.json'), 'utf-8')).entries[0].codexRolloutPath).toBe(rollout);
  });
});

describe('one time rule across the list paths — the transcript file is the truth, the index its cache (#52)', () => {
  const HOUR = 3_600_000;
  const assistantLine = (text: string) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const ago = (ms: number) => new Date(Math.floor((Date.now() - ms) / 1000) * 1000);
  /** A session whose file and index entry agree, as a Hammoc turn end leaves them. */
  function settled(ids: Array<[string, Date]>): void {
    for (const [id] of ids) writeSession(id, [userLine(`prompt ${id}`), assistantLine('answer')]);
    writeIndex(ids.map(([id, at]) => ({ ...entry(id, `prompt ${id}`, at.toISOString()), messageCount: 2 })));
    for (const [id, at] of ids) utimesSync(path.join(projectDir(), `${id}.jsonl`), at, at);
  }
  const rows = (list: Awaited<ReturnType<SessionService['listSessionsBySlug']>>) =>
    list!.sessions.map((s) => [s.sessionId, s.modified]);

  it('a conversation continued outside Hammoc tops every path at the same time (verify27 measurement ⑴)', async () => {
    settled([['aaaaaaaa', ago(HOUR)], ['bbbbbbbb', ago(2 * HOUR)], ['cccccccc', ago(3 * HOUR)]]);
    appendFileSync(path.join(projectDir(), 'cccccccc.jsonl'), `${userLine('more')}
${assistantLine('more')}
`);
    const now = new Date();
    utimesSync(path.join(projectDir(), 'cccccccc.jsonl'), now, now);
    const fresh = now.toISOString();

    const page = await svc.listSessionsBySlug(slug, { limit: 20 });
    expect(rows(page)[0]).toEqual(['cccccccc', fresh]);
    expect(page!.sessions.map((s) => s.sessionId)).toEqual(['cccccccc', 'aaaaaaaa', 'bbbbbbbb']);
    expect(rows(await svc.listSessionsBySlug(slug, { limit: 2 }))[0]).toEqual(['cccccccc', fresh]);
    expect(rows(await svc.listSessionsBySlug(slug, { limit: 20, query: 'prompt' }))[0]).toEqual(['cccccccc', fresh]);
    const full = await svc.listSessionsBySlug(slug, {});
    expect(rows(full)).toEqual(rows(page));
  });

  it('the stale entry is backfilled, so the next read has the file message count', async () => {
    settled([['aaaaaaaa', ago(HOUR)], ['cccccccc', ago(3 * HOUR)]]);
    appendFileSync(path.join(projectDir(), 'cccccccc.jsonl'), `${userLine('more')}
${assistantLine('more')}
`);

    const first = await svc.listSessionsBySlug(slug, { limit: 20 });
    expect(first!.sessions.find((s) => s.sessionId === 'cccccccc')!.messageCount).toBe(2);
    await SessionService.settleIndexWrites([slug]);
    for (const opts of [{ limit: 20 }, {}]) {
      const next = await svc.listSessionsBySlug(slug, opts);
      expect(next!.sessions.find((s) => s.sessionId === 'cccccccc')!.messageCount).toBe(4);
    }
  });

  it('an entry the index just wrote is not backfilled again (sub-millisecond mtime digits)', async () => {
    writeSession('fresh', [userLine('fresh'), assistantLine('answer')]);
    await svc.updateSessionIndex(slug, 'fresh');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const write = vi.spyOn(svc as any, 'backfillSessionIndex');
    await svc.listSessionsBySlug(slug, { limit: 20 });
    await svc.listSessionsBySlug(slug, {});
    expect(write).not.toHaveBeenCalled();
  });

  it('many stale entries are backfilled in batches — one index write per 50, not one per entry (2.0.1)', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `s${String(i).padStart(3, '0')}`);
    settled(ids.map((id, i) => [id, ago(HOUR + i * 1000)]));
    // The index holds every entry at another time than its file, as a closing engine's
    // housekeeping left them before 2.0 kept the file's times.
    const indexPath = path.join(projectDir(), 'sessions-index.json');
    const stale = JSON.parse(readFileSync(indexPath, 'utf-8'));
    for (const e of stale.entries) { e.modified = ago(10 * HOUR).toISOString(); e.messageCount = 1; }
    writeFileSync(indexPath, JSON.stringify(stale));
    const renames = vi.spyOn(fsp, 'rename');

    await svc.listSessionsBySlug(slug, { limit: 20 });
    await SessionService.settleIndexWrites([slug]);

    expect(renames.mock.calls.filter(([, to]) => to === indexPath)).toHaveLength(3);
    const after = JSON.parse(readFileSync(indexPath, 'utf-8')).entries as Array<{ sessionId: string; messageCount: number }>;
    expect(after).toHaveLength(120);
    expect(after.every((e) => e.messageCount === 2)).toBe(true);
    // Settled: a second read finds nothing stale.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const write = vi.spyOn(svc as any, 'backfillSessionIndex');
    await svc.listSessionsBySlug(slug, { limit: 20 });
    expect(write).not.toHaveBeenCalled();
  });

  it('a file dated back sorts at that time (the later index time does not win)', async () => {
    const [a, b, back] = [ago(HOUR), ago(2 * HOUR), ago(5 * HOUR)];
    settled([['aaaaaaaa', a], ['bbbbbbbb', b]]);
    utimesSync(path.join(projectDir(), 'aaaaaaaa.jsonl'), back, back);
    for (const opts of [{ limit: 20 }, {}]) {
      expect(rows(await svc.listSessionsBySlug(slug, opts))).toEqual([
        ['bbbbbbbb', b.toISOString()],
        ['aaaaaaaa', back.toISOString()],
      ]);
    }
  });

  it('codex: a rollout written after the record tops the list at the rollout time; no recorded rollout keeps the record', async () => {
    const [recorded, plain] = [ago(4 * HOUR), ago(3 * HOUR)];
    settled([['aaaaaaaa', ago(HOUR)]]);
    const rollout = codexRollout('cx-resumed');
    const now = new Date();
    utimesSync(rollout, now, now);
    const index = JSON.parse(readFileSync(path.join(projectDir(), 'sessions-index.json'), 'utf-8'));
    index.entries.push(
      entry('cx-resumed', 'codex resumed', recorded.toISOString(), { provider: 'codex', codexRolloutPath: rollout }),
      entry('cx-plain', 'codex plain', plain.toISOString(), { provider: 'codex' }),
    );
    writeFileSync(path.join(projectDir(), 'sessions-index.json'), JSON.stringify(index));

    for (const opts of [{ limit: 20 }, {}]) {
      const list = await svc.listSessionsBySlug(slug, opts);
      expect(rows(list)[0]).toEqual(['cx-resumed', now.toISOString()]);
      expect(rows(list)[2]).toEqual(['cx-plain', plain.toISOString()]);
    }
  });
});
