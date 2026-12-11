/**
 * RU-05.2 v2 verdict fixes in Hami news:
 *  #2 a relocated project's old-slug items leave the index (and a read that clears
 *     nothing is refused, not reported read); the new slug's marks come in;
 *  #3 a read clears a mark only when its turn did not end after the time the screen saw
 *     (the bound rides the clear itself — projectService checks it under the unread lock);
 *  #18 a deleted project told by forgetProject leaves the index (its remembered first
 *     prompts too — a slug resolving to no project keeps none);
 *  #5 a transient state-file read failure is neither cached nor seeded over the record, and
 *     a file replaced from outside is read again instead of being overwritten from the cache;
 *  #19 a record folder moved or deleted outside the server (no signal) is noticed from the
 *     folder listing, and a refused conversation read re-reads its slug; (verify10) a merge into
 *     an existing record folder and a rename seen before the records' rewrite still bring the
 *     moved project's news;
 *  #20 a read's claimed time is bound to the computation's time (a future `upTo` / `at`),
 *     and a baseline already in the future comes down to now.
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UnreadDetail } from '../projectService.js';
import {
  RepresentativeNewsService,
  REPRESENTATIVE_STATE_FILE,
  defaultNewsDeps,
  resetRepresentativeStateCache,
  type NewsDeps,
  type RepresentativeState,
} from '../representativeNewsService.js';
import { getRepresentativeResidencePath } from '../../utils/representativeResidence.js';

const T = (hms: string) => Date.parse(`2026-10-20T${hms}.000Z`);

interface Disk {
  /** slug → folder; a relocation rewrites this map. */
  slugs: Record<string, string>;
  /** The record folders' names when they differ from the resolvable slugs (default: the slugs). */
  recordFolders?: string[];
  /** folder → unread marks and details. */
  folders: Record<string, { unread: string[]; details: Record<string, UnreadDetail> }>;
}

function newsWith(disk: Disk) {
  const folder = (p: string) => disk.folders[p] ?? { unread: [], details: {} };
  const deps: NewsDeps = {
    scanProjects: vi.fn(async () => Object.entries(disk.slugs).map(([projectSlug, originalPath]) => ({ projectSlug, originalPath }))),
    listRecordFolders: vi.fn(async () => disk.recordFolders ?? Object.keys(disk.slugs)),
    resolveProjectPath: vi.fn(async (slug: string) => disk.slugs[slug] ?? null),
    // a project folder is on disk while its marks are (the fixtures keep one entry per folder)
    projectPathExists: vi.fn(async (p: string) => p in disk.folders),
    readUnreadSessions: vi.fn(async (p: string) => [...folder(p).unread]),
    readUnreadDetails: vi.fn(async (p: string) => ({ ...folder(p).details })),
    readSessionNames: vi.fn(async () => ({})),
    readFirstPrompts: vi.fn(async (_slug: string, ids: string[]) => new Map(ids.map((id) => [id, 'p']))),
    classify: vi.fn(() => ({ runs: [], stopped: [], ended: [], conversations: [], pendings: [], unavailable: [] }) as never),
    residenceExists: vi.fn(() => false),
    readState: vi.fn(async () => ({}) as RepresentativeState),
    writeState: vi.fn(async () => undefined),
    // The production clear: resolve the slug, keep a newer turn end, announce the project.
    clearConversationUnread: vi.fn(async (slug: string, id: string, endedNotAfter: number) => {
      const p = disk.slugs[slug];
      if (!p) return false;
      const f = folder(p);
      if (!f.unread.includes(id) || (f.details[id]?.endedAt ?? -Infinity) > endedNotAfter) return false;
      f.unread = f.unread.filter((x) => x !== id);
      service.invalidateProject(slug);
      return true;
    }),
    notifyChanged: vi.fn(),
    readLastTurnError: vi.fn(async () => null),
    readLatestMessages: vi.fn(async () => []),
    readRunMeta: vi.fn(() => null),
    lastLog: vi.fn(() => undefined),
    interjectionNote: vi.fn(async () => ({ held: false })),
    runProjectName: vi.fn(async () => undefined),
    now: vi.fn(() => T('10:00:00')),
  };
  const service = new RepresentativeNewsService(deps);
  return { service, deps };
}

const mark = (endedAt: number): UnreadDetail => ({ endedAt, outcome: 'success', source: 'conversation' });

describe('RU-05.2 v2 #2 — 위치 이동 뒤 옛 slug 소식', () => {
  it('relocateProject 뒤 옛 slug 항목이 사라지고 새 slug 의 안 읽음이 들어온다', async () => {
    const disk: Disk = { slugs: { old: '/a' }, folders: { '/a': { unread: ['s1'], details: { s1: mark(T('01:00:00')) } } } };
    const { service, deps } = newsWith(disk);
    expect((await service.list()).items.map((i) => i.id)).toEqual(['c|old|s1']);
    // the folder moved: the old slug resolves to nothing, the marks moved with the folder
    disk.slugs = { new: '/b' };
    disk.folders = { '/b': disk.folders['/a'] };
    service.relocateProject('old', 'new');
    expect(deps.notifyChanged).toHaveBeenCalled();
    expect((await service.list()).items.map((i) => i.id)).toEqual(['c|new|s1']);
  });

  it('지우지 못한 읽음은 read 가 아니라 refused 로 돌려준다', async () => {
    const disk: Disk = { slugs: { old: '/a' }, folders: { '/a': { unread: ['s1'], details: { s1: mark(T('01:00:00')) } } } };
    const { service } = newsWith(disk);
    const [item] = (await service.list()).items;
    disk.slugs = {}; // gone without a signal — the clear finds no project
    expect(await service.markRead({ items: [{ id: item.id, at: item.at }] })).toEqual({ read: [], refused: [item.id] });
  });
});

describe('RU-05.2 v2 #18 — 지운 프로젝트', () => {
  it('forgetProject 뒤 그 프로젝트 항목이 사라지고 변경을 알리며, 기억해 둔 첫 프롬프트도 버린다', async () => {
    const disk: Disk = { slugs: { gone: '/g' }, folders: { '/g': { unread: ['s1'], details: { s1: mark(T('01:00:00')) } } } };
    const { service, deps } = newsWith(disk);
    expect((await service.list()).items.map((i) => i.id)).toEqual(['c|gone|s1']);
    const prompts = (service as unknown as { prompts: Map<string, unknown> }).prompts;
    expect(prompts.size).toBe(1);
    disk.slugs = {}; // the record folder went — the slug resolves to no project, the marks stay in the folder
    service.forgetProject('gone');
    expect(deps.notifyChanged).toHaveBeenCalled();
    expect((await service.list()).items).toEqual([]);
    expect(prompts.size).toBe(0);
  });
});

describe('RU-05.2 v2 #3 — 읽음 지우기는 화면이 본 시각까지만', () => {
  it('계산 뒤 같은 대화에서 더 늦게 끝난 턴의 안 읽음은 지우지 않고 refused', async () => {
    const disk: Disk = { slugs: { p: '/p' }, folders: { '/p': { unread: ['s1'], details: { s1: mark(T('01:00:00')) } } } };
    const { service, deps } = newsWith(disk);
    const [item] = (await service.list()).items;
    // the next turn ends while the read is between its snapshot and its clear
    vi.mocked(deps.classify).mockImplementationOnce(() => {
      disk.folders['/p'].details.s1 = mark(T('02:00:00'));
      return { runs: [], stopped: [], ended: [], conversations: [], pendings: [], unavailable: [] } as never;
    });
    const res = await service.markRead({ items: [{ id: item.id, at: item.at }] });
    expect(deps.clearConversationUnread).toHaveBeenCalledWith('p', 's1', item.at);
    expect(res).toEqual({ read: [], refused: [item.id] });
    expect(disk.folders['/p'].unread).toEqual(['s1']);
  });
});

describe('RU-05.2 v2 #19 — 서버 밖에서 옮기거나 지운 프로젝트', () => {
  it('신호 없이 기록 폴더가 옮겨 가면 옛 slug 항목이 빠지고 새 slug 항목이 들어오며, 모두 읽음이 거절 없이 끝난다', async () => {
    const disk: Disk = { slugs: { old: '/a' }, folders: { '/a': { unread: ['s1'], details: { s1: mark(T('01:00:00')) } } } };
    const { service } = newsWith(disk);
    expect((await service.list()).items.map((i) => i.id)).toEqual(['c|old|s1']);
    // the bundled move tool moved the project folder and its record folder — no server signal
    disk.slugs = { new: '/b' };
    disk.folders = { '/b': disk.folders['/a'] };
    const list = await service.list();
    expect(list.items.map((i) => i.id)).toEqual(['c|new|s1']);
    expect(await service.markRead({ all: true, upTo: list.asOf })).toEqual({ read: ['c|new|s1'], refused: [] });
    expect((await service.list()).items).toEqual([]);
  });

  it('셸로 기록 폴더를 지우면 그 프로젝트 항목이 빠진다', async () => {
    const disk: Disk = { slugs: { gone: '/g' }, folders: { '/g': { unread: ['s1'], details: { s1: mark(T('01:00:00')) } } } };
    const { service } = newsWith(disk);
    expect((await service.list()).items).toHaveLength(1);
    disk.slugs = {};
    expect((await service.list()).items).toEqual([]);
  });

  it('거절된 대화 항목의 slug 는 다음 목록에서 다시 읽히고 변경이 알려진다', async () => {
    // the record folder is still listed (no folder change to notice), but the slug no longer resolves
    const disk: Disk = { slugs: { p: '/p' }, recordFolders: ['p'], folders: { '/p': { unread: ['s1'], details: { s1: mark(T('01:00:00')) } } } };
    const { service, deps } = newsWith(disk);
    const list = await service.list();
    disk.slugs = {};
    expect(await service.markRead({ all: true, upTo: list.asOf })).toEqual({ read: [], refused: ['c|p|s1'] });
    expect(deps.notifyChanged).toHaveBeenCalled();
    expect((await service.list()).items).toEqual([]);
  });

  it('폴더 목록을 못 읽어도 소식은 그대로 나온다', async () => {
    const disk: Disk = { slugs: { p: '/p' }, folders: { '/p': { unread: ['s1'], details: { s1: mark(T('01:00:00')) } } } };
    const { service, deps } = newsWith(disk);
    vi.mocked(deps.listRecordFolders).mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    expect((await service.list()).items.map((i) => i.id)).toEqual(['c|p|s1']);
    expect((await service.list()).items.map((i) => i.id)).toEqual(['c|p|s1']);
  });

  // verify10 #19 — the moved project's new slug when no folder name comes, or comes too early
  it('이미 있던 기록 폴더에 합쳐진 이동 뒤 새 slug 의 소식이 나온다', async () => {
    // an older project's record folder `new` (its folder /b gone) is left over — listed, not scanned
    const disk: Disk = { slugs: { old: '/a' }, recordFolders: ['old', 'new'], folders: { '/a': { unread: ['s1'], details: { s1: mark(T('01:00:00')) } } } };
    const { service } = newsWith(disk);
    expect((await service.list()).items.map((i) => i.id)).toEqual(['c|old|s1']);
    // the move tool merged `old` into `new` (no new name) and deleted `old` last
    disk.slugs = { new: '/b' };
    disk.recordFolders = ['new'];
    disk.folders = { '/b': disk.folders['/a'] };
    expect((await service.list()).items.map((i) => i.id)).toEqual(['c|new|s1']);
  });

  it('이름 바꾸기 직후 한 번 계산되고 기록 재작성이 끝나면 새 slug 의 소식이 나온다', async () => {
    const disk: Disk = { slugs: { old: '/a' }, folders: { '/a': { unread: ['s1'], details: { s1: mark(T('01:00:00')) } } } };
    const { service } = newsWith(disk);
    expect((await service.list()).items.map((i) => i.id)).toEqual(['c|old|s1']);
    // the project folder moved and the record folder was renamed; its records still name /a
    disk.slugs = { new: '/a' };
    disk.folders = { '/b': disk.folders['/a'] };
    expect((await service.list()).items).toEqual([]);
    // the rewrite finished — no folder name changes any more
    disk.slugs = { new: '/b' };
    expect((await service.list()).items.map((i) => i.id)).toEqual(['c|new|s1']);
  });

  it('첫 훑기 때부터 있던 경로 없는 기록 폴더와 자리 잡은 새 폴더는 계산마다 다시 읽히지 않는다', async () => {
    const disk: Disk = { slugs: { p: '/p' }, recordFolders: ['p', 'stale'], folders: { '/p': { unread: [], details: {} } } };
    const { service, deps } = newsWith(disk);
    await service.list();
    disk.slugs.fresh = '/f';
    disk.folders['/f'] = { unread: [], details: {} };
    disk.recordFolders = ['p', 'stale', 'fresh'];
    for (let i = 0; i < 3; i++) await service.list();
    const resolved = vi.mocked(deps.resolveProjectPath).mock.calls.map(([slug]) => slug);
    expect(resolved.filter((s) => s === 'stale')).toEqual([]);
    expect(resolved.filter((s) => s === 'fresh')).toEqual(['fresh']);
  });
});

describe('RU-05.2 v2 #20 — 읽음 시각은 서버가 보여 준 시각까지', () => {
  const ended = (instanceId: string, endedAt: number) =>
    ({ projectSlug: 'p', instanceId, scriptName: null, displayName: instanceId, createdAt: new Date(T('00:00:00')).toISOString(), state: 'completed', endedAt: new Date(endedAt).toISOString() });

  function withResidence(disk: Disk, state: RepresentativeState) {
    const made = newsWith(disk);
    const store = { state, runs: [] as ReturnType<typeof ended>[] };
    const deps: NewsDeps = {
      ...made.deps,
      residenceExists: vi.fn(() => true),
      readState: vi.fn(async () => structuredClone(store.state)),
      writeState: vi.fn(async (s: RepresentativeState) => {
        store.state = structuredClone(s);
      }),
      classify: vi.fn(() => ({ runs: [], stopped: [], ended: store.runs, conversations: [], pendings: [], unavailable: [] }) as never),
    };
    const service = new RepresentativeNewsService(deps);
    // the shared clear announces through the service it was built with — point it at this one
    deps.clearConversationUnread = vi.fn(async (slug: string, id: string, endedNotAfter: number) => {
      const f = disk.folders[disk.slugs[slug] ?? ''];
      if (!f || !f.unread.includes(id) || (f.details[id]?.endedAt ?? -Infinity) > endedNotAfter) return false;
      f.unread = f.unread.filter((x) => x !== id);
      service.invalidateProject(slug);
      return true;
    });
    return { service, deps, store };
  }
  const DAY = 24 * 60 * 60 * 1000;

  it('미래 upTo 의 모두 읽음은 기준 시각을 계산 시각까지만 올리고, 그 뒤 끝난 러너 소식이 나온다', async () => {
    const { service, deps, store } = withResidence({ slugs: {}, folders: {} }, { news: { baselineAt: new Date(T('05:00:00')).toISOString(), readRuns: [] } });
    store.runs = [ended('E1', T('09:00:00'))];
    const list = await service.list();
    expect(list.items.map((i) => i.id)).toEqual(['e|p|E1']);
    await service.markRead({ all: true, upTo: list.asOf + DAY });
    expect(Date.parse(store.state.news!.baselineAt)).toBeLessThanOrEqual(list.asOf);
    store.runs.push(ended('E2', T('10:30:00')));
    vi.mocked(deps.now).mockReturnValue(T('11:00:00'));
    expect((await service.list()).items.map((i) => i.id)).toEqual(['e|p|E2']);
  });

  it('미래 upTo 가 계산 뒤 끝난 대화 턴의 안 읽음을 지우지 않는다', async () => {
    const disk: Disk = { slugs: { p: '/p' }, folders: { '/p': { unread: ['s1'], details: { s1: mark(T('01:00:00')) } } } };
    const { service, deps } = withResidence(disk, { news: { baselineAt: new Date(T('05:00:00')).toISOString(), readRuns: [] } });
    const list = await service.list();
    // the next turn ends (after this computation's time) between the read's snapshot and its clear
    vi.mocked(deps.classify).mockImplementationOnce(() => {
      disk.folders['/p'].details.s1 = mark(T('10:30:00'));
      return { runs: [], stopped: [], ended: [], conversations: [], pendings: [], unavailable: [] } as never;
    });
    const res = await service.markRead({ all: true, upTo: list.asOf + DAY });
    expect(deps.clearConversationUnread).toHaveBeenCalledWith('p', 's1', list.asOf);
    expect(res.refused).toEqual(['c|p|s1']);
    expect(disk.folders['/p'].unread).toEqual(['s1']);
  });

  it('낱개 읽음의 미래 at 도 지우기 경계는 계산 시각이다', async () => {
    const disk: Disk = { slugs: { p: '/p' }, folders: { '/p': { unread: ['s1'], details: { s1: mark(T('01:00:00')) } } } };
    const { service, deps } = withResidence(disk, { news: { baselineAt: new Date(T('05:00:00')).toISOString(), readRuns: [] } });
    const [item] = (await service.list()).items;
    expect(await service.markRead({ items: [{ id: item.id, at: T('10:00:00') + DAY }] })).toEqual({ read: [item.id], refused: [] });
    expect(deps.clearConversationUnread).toHaveBeenCalledWith('p', 's1', T('10:00:00'));
  });

  it('Date 범위를 넘는 upTo 도 오류 없이 끝난다', async () => {
    const { service, store } = withResidence({ slugs: {}, folders: {} }, { news: { baselineAt: new Date(T('05:00:00')).toISOString(), readRuns: [] } });
    await expect(service.markRead({ all: true, upTo: 1e16 })).resolves.toEqual({ read: [], refused: [] });
    expect(store.state.news!.baselineAt).toBe(new Date(T('10:00:00')).toISOString());
  });

  it('이미 미래로 올라간 기준 시각은 계산 때 지금으로 내려 적혀, 그 뒤 끝난 러너 소식이 나온다', async () => {
    const { service, deps, store } = withResidence({ slugs: {}, folders: {} }, { news: { baselineAt: new Date(T('10:00:00') + 1e13).toISOString(), readRuns: [] } });
    store.runs = [ended('E1', T('09:30:00'))];
    expect((await service.list()).items).toEqual([]);
    expect(store.state.news!.baselineAt).toBe(new Date(T('10:00:00')).toISOString());
    store.runs.push(ended('E2', T('10:30:00')));
    vi.mocked(deps.now).mockReturnValue(T('11:00:00'));
    expect((await service.list()).items.map((i) => i.id)).toEqual(['e|p|E2']);
  });
});

describe('RU-05.2 v2 #5 — 거처 상태 파일의 일시 읽기 실패와 바깥 교체', () => {
  let home: string;
  const saved = process.env.HAMMOC_HOME_OVERRIDE;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), 'rep-news-ru052-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
    resetRepresentativeStateCache();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
    else process.env.HAMMOC_HOME_OVERRIDE = saved;
    resetRepresentativeStateCache();
    rmSync(home, { recursive: true, force: true });
  });
  const stateFile = () => path.join(getRepresentativeResidencePath(), '.hammoc', REPRESENTATIVE_STATE_FILE);

  it('없음·깨짐이 아닌 읽기 실패는 던지고 캐시하지 않는다 — 다음 읽기가 실제 기록을 본다', async () => {
    mkdirSync(stateFile(), { recursive: true }); // a directory: the read fails with EISDIR (not "no record")
    const deps = defaultNewsDeps();
    await expect(deps.readState()).rejects.toThrow();
    rmSync(stateFile(), { recursive: true });
    const record = { news: { baselineAt: '2026-10-01T00:00:00.000Z', readRuns: ['e|p|E'] } };
    writeFileSync(stateFile(), JSON.stringify(record));
    expect(await deps.readState()).toEqual(record);
  });

  it('읽기 실패가 첫 계산에 겹쳐도 기준 시각을 지금으로 다시 쓰지 않는다', async () => {
    const record = { news: { baselineAt: '2026-10-01T00:00:00.000Z', readRuns: ['e|p|E'] } };
    const writeState = vi.fn(async () => undefined);
    const service = new RepresentativeNewsService({
      ...newsWith({ slugs: {}, folders: {} }).deps,
      residenceExists: () => true,
      readState: vi.fn().mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' })).mockResolvedValue(record),
      writeState,
    });
    await service.list();
    expect(writeState).not.toHaveBeenCalled();
  });

  it('바깥에서 교체된 파일은 캐시 대신 다시 읽는다', async () => {
    mkdirSync(path.dirname(stateFile()), { recursive: true });
    const deps = defaultNewsDeps();
    await deps.writeState({ news: { baselineAt: '2026-10-01T00:00:00.000Z', readRuns: [] } });
    const restored = { news: { baselineAt: '2026-09-01T00:00:00.000Z', readRuns: ['e|p|R'] }, extra: 'x' };
    writeFileSync(stateFile(), JSON.stringify(restored, null, 4)); // a restore: other content, other size
    expect(await deps.readState()).toEqual(restored);
    expect(JSON.parse(readFileSync(stateFile(), 'utf8'))).toEqual(restored);
  });
});
