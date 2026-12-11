/**
 * Story 63.2: Hami news — the list, the reads, the preview and the turn-end
 * source, over fake deps (no files) per the story's table; plus the default
 * state-file deps on a temp Hammoc home.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  NEWS_LIMITS,
  REPRESENTATIVE_STATE_FILE,
  RepresentativeNewsService,
  classifyTurnSource,
  cutErrorSummary,
  defaultNewsDeps,
  resetRepresentativeStateCache,
  type NewsDeps,
  type RepresentativeState,
} from '../representativeNewsService.js';
import { classifyOverview, type ClassifiedOverview } from '../hammocMcpOverviewTools.js';
import { buildRepresentativeSummary } from '../representativeSummaryService.js';
import type { InstanceDescriptor } from '../scriptRunner/scriptRunnerRegistry.js';
import type { UnreadDetail } from '../projectService.js';
import { getRepresentativeResidencePath, getRepresentativeResidenceSlug } from '../../utils/representativeResidence.js';

const T = (time: string) => Date.parse(`2026-10-20T${time}.000Z`);
const iso = (time: string) => `2026-10-20T${time}.000Z`;

const inst = (over: Partial<InstanceDescriptor> & { instanceId: string }): InstanceDescriptor => ({
  projectSlug: 'proj',
  scriptName: null,
  displayName: `${over.instanceId} #1`,
  createdAt: iso('00:00:00'),
  state: 'running',
  ...over,
});

const classified = (over: Partial<ClassifiedOverview> = {}): ClassifiedOverview => ({
  runs: [],
  stopped: [],
  ended: [],
  conversations: [],
  pendings: [],
  unavailable: [],
  ...over,
});

const detail = (over: Partial<UnreadDetail> = {}): UnreadDetail => ({
  endedAt: T('01:00:00'),
  outcome: 'success',
  source: 'conversation',
  ...over,
});

interface FakeProject {
  path: string;
  unread: string[];
  details: Record<string, UnreadDetail>;
  names?: Record<string, string>;
  prompts?: Record<string, string>;
}

/** A fake world: projects on "disk", the classification, the residence state. */
function world(init: { projects?: Record<string, FakeProject>; classified?: ClassifiedOverview; residence?: boolean; state?: RepresentativeState } = {}) {
  const projects = init.projects ?? {};
  const w = {
    projects,
    classified: init.classified ?? classified(),
    residence: init.residence ?? true,
    state: init.state ?? ({} as RepresentativeState),
    now: T('10:00:00'),
  };
  const byPath = (p: string) => Object.values(projects).find((x) => x.path === p)!;
  const deps: NewsDeps = {
    scanProjects: vi.fn(async () => Object.entries(projects).map(([projectSlug, p]) => ({ projectSlug, originalPath: p.path }))),
    listRecordFolders: vi.fn(async () => Object.keys(projects)),
    resolveProjectPath: vi.fn(async (slug: string) => projects[slug]?.path ?? null),
    projectPathExists: vi.fn(async (p: string) => Object.values(projects).some((x) => x.path === p)),
    readUnreadSessions: vi.fn(async (p: string) => [...byPath(p).unread]),
    readUnreadDetails: vi.fn(async (p: string) => ({ ...byPath(p).details })),
    readSessionNames: vi.fn(async (p: string) => ({ ...(byPath(p).names ?? {}) })),
    readFirstPrompts: vi.fn(async (slug: string, ids: string[]) => new Map(ids.map((id) => [id, projects[slug]?.prompts?.[id] ?? '']))),
    classify: vi.fn(() => w.classified),
    residenceExists: vi.fn(() => w.residence),
    readState: vi.fn(async () => structuredClone(w.state)),
    writeState: vi.fn(async (state: RepresentativeState) => {
      w.state = structuredClone(state);
    }),
    // Production: the unread write announces the project (setUnreadChangeListener → invalidateProject).
    // The production clear leaves a mark whose turn ended after endedNotAfter (RU-05.2 v2 #3)
    // and does nothing for a slug that resolves to no project (RU-05.2 v2 #2).
    clearConversationUnread: vi.fn(async (slug: string, id: string, endedNotAfter: number) => {
      const p = projects[slug];
      if (!p) return false;
      if ((p.details[id]?.endedAt ?? -Infinity) > endedNotAfter) return false;
      const had = p.unread.includes(id);
      p.unread = p.unread.filter((x) => x !== id);
      service.invalidateProject(slug);
      return had;
    }),
    notifyChanged: vi.fn(),
    readLastTurnError: vi.fn(async () => null),
    readLatestMessages: vi.fn(async () => []),
    readRunMeta: vi.fn(() => null),
    lastLog: vi.fn(() => undefined),
    interjectionNote: vi.fn(async () => ({ held: false })),
    runProjectName: vi.fn(async () => undefined),
    now: vi.fn(() => w.now),
  };
  const service = new RepresentativeNewsService(deps);
  return { w, deps, service };
}

const project = (path: string, sessions: Record<string, UnreadDetail | null>, extra: Partial<FakeProject> = {}): FakeProject => ({
  path,
  unread: Object.keys(sessions),
  details: Object.fromEntries(Object.entries(sessions).filter(([, d]) => d !== null)) as Record<string, UnreadDetail>,
  ...extra,
});

const baseline = (time: string, readRuns: string[] = []): RepresentativeState => ({ news: { baselineAt: iso(time), readRuns } });

describe('classifyTurnSource (AC 3)', () => {
  const describeRoot = (roots: Record<string, Partial<InstanceDescriptor>>) => (_slug: string, id: string) => roots[id];

  it('no holder → conversation', () => {
    expect(classifyTurnSource(undefined, describeRoot({}))).toBe('conversation');
  });
  it('a machine-query root → machine', () => {
    expect(classifyTurnSource({ instanceId: 'R', projectSlug: 'p' }, describeRoot({ R: { unattended: true } }))).toBe('machine');
  });
  it('a one-step conversation-run root → conversation', () => {
    expect(classifyTurnSource({ instanceId: 'R', projectSlug: 'p' }, describeRoot({ R: { conversationRun: true } }))).toBe('conversation');
  });
  it('a conversation run joined under an ordinary run → run (the ledger registers the tree root)', () => {
    // The joined member carries the flag, the root does not — only the root decides.
    expect(classifyTurnSource({ instanceId: 'ROOT', projectSlug: 'p' }, describeRoot({ ROOT: {}, MEMBER: { conversationRun: true } }))).toBe('run');
  });
  it('a script a conversation run or a machine query started → run: the holding member decides (SR-B v2 #24)', () => {
    const roots = describeRoot({
      CR: { conversationRun: true },
      MQ: { unattended: true },
      S1: { parentInstanceId: 'CR', rootInstanceId: 'CR' },
      S2: { parentInstanceId: 'MQ', rootInstanceId: 'MQ', unattended: true },
    });
    expect(classifyTurnSource({ instanceId: 'CR', projectSlug: 'p', memberInstanceId: 'S1' }, roots)).toBe('run');
    expect(classifyTurnSource({ instanceId: 'MQ', projectSlug: 'p', memberInstanceId: 'S2' }, roots)).toBe('run');
    // The root holding its own conversation stays as it was.
    expect(classifyTurnSource({ instanceId: 'CR', projectSlug: 'p', memberInstanceId: 'CR' }, roots)).toBe('conversation');
    expect(classifyTurnSource({ instanceId: 'MQ', projectSlug: 'p', memberInstanceId: 'MQ' }, roots)).toBe('machine');
  });
  it('an ordinary run → run; a root not found → run (conservative)', () => {
    expect(classifyTurnSource({ instanceId: 'R', projectSlug: 'p' }, describeRoot({ R: {} }))).toBe('run');
    expect(classifyTurnSource({ instanceId: 'gone', projectSlug: 'p' }, describeRoot({}))).toBe('run');
  });
});

describe('cutErrorSummary', () => {
  it('keeps short summaries, cuts long ones to the bound with a mark', () => {
    expect(cutErrorSummary(undefined)).toBeUndefined();
    expect(cutErrorSummary('boom')).toBe('boom');
    const cut = cutErrorSummary('x'.repeat(NEWS_LIMITS.errorSummaryChars + 50))!;
    expect(cut.length).toBe(NEWS_LIMITS.errorSummaryChars + 1);
    expect(cut.endsWith('…')).toBe(true);
  });
});

describe('RepresentativeNewsService — the list', () => {
  const residenceSlug = getRepresentativeResidenceSlug();

  it('1 · an unread ordinary conversation with a conversation-sourced detail → one conversation item, titled by name then first prompt', async () => {
    const { service } = world({
      projects: {
        proj: project('/p', { s1: detail(), s2: detail({ endedAt: T('02:00:00') }) }, { names: { s1: 'Named' }, prompts: { s2: 'first prompt text' } }),
      },
    });
    const list = await service.list();
    expect(list.items).toEqual([
      { id: 'c|proj|s2', kind: 'conversation', projectSlug: 'proj', title: 'first prompt text', at: T('02:00:00'), sessionId: 's2', outcome: 'success' },
      { id: 'c|proj|s1', kind: 'conversation', projectSlug: 'proj', title: 'Named', at: T('01:00:00'), sessionId: 's1', outcome: 'success' },
    ]);
    expect(list).toMatchObject({ omitted: 0, asOf: T('10:00:00') });
  });

  it('2 · the same in the residence → hamiReply', async () => {
    const { service } = world({ projects: { [residenceSlug]: project('/res', { r1: detail() }) } });
    expect((await service.list()).items).toMatchObject([{ kind: 'hamiReply', projectSlug: residenceSlug, sessionId: 'r1' }]);
  });

  it('3 · run- / machine-sourced unread marks are not news (and stay marked)', async () => {
    const { service, w } = world({ projects: { proj: project('/p', { a: detail({ source: 'run' }), b: detail({ source: 'machine' }) }) } });
    expect((await service.list()).items).toEqual([]);
    expect(w.projects.proj.unread).toEqual(['a', 'b']);
  });

  it('4 · an unread mark without a detail (from before the sidecar) is not news', async () => {
    const { service } = world({ projects: { proj: project('/p', { old: null }) } });
    expect((await service.list()).items).toEqual([]);
  });

  it('5 · an ended root after the baseline and not read → runEnded', async () => {
    const { service } = world({
      classified: classified({ ended: [inst({ instanceId: 'E', state: 'completed', endedAt: iso('03:00:00'), displayName: 'nightly #1' })] }),
      state: baseline('02:00:00'),
    });
    expect((await service.list()).items).toEqual([
      { id: 'e|proj|E', kind: 'runEnded', projectSlug: 'proj', title: 'nightly #1', at: T('03:00:00'), instanceId: 'E', state: 'completed' },
    ]);
  });

  it('5b · ended before the baseline, or with no end time → read', async () => {
    const { service } = world({
      classified: classified({
        ended: [
          inst({ instanceId: 'old', state: 'completed', endedAt: iso('01:00:00') }),
          inst({ instanceId: 'untimed', state: 'aborted' }),
        ],
        stopped: [inst({ instanceId: 'P', state: 'paused' })], // stopped before stoppedAt existed
      }),
      state: baseline('02:00:00'),
    });
    expect((await service.list()).items).toEqual([]);
  });

  it('6 · reading a runEnded item records its key and drops it from the next list', async () => {
    const { service, w, deps } = world({
      classified: classified({ ended: [inst({ instanceId: 'E', state: 'completed', endedAt: iso('03:00:00') })] }),
      state: baseline('02:00:00'),
    });
    const [item] = (await service.list()).items;
    expect(await service.markRead({ items: [{ id: item.id, at: item.at }] })).toEqual({ read: [item.id], refused: [] });
    expect(w.state.news!.readRuns).toEqual(['e|proj|E']);
    expect(deps.notifyChanged).toHaveBeenCalled();
    expect((await service.list()).items).toEqual([]);
  });

  it('7 · stop → read → resume → stop again (a new stoppedAt) is news again', async () => {
    const { service, w } = world({
      classified: classified({ stopped: [inst({ instanceId: 'P', state: 'error-paused', stoppedAt: iso('03:00:00') })] }),
      state: baseline('02:00:00'),
    });
    const [first] = (await service.list()).items;
    expect(first).toMatchObject({ kind: 'runStopped', id: `s|proj|P|${T('03:00:00')}` });
    await service.markRead({ items: [{ id: first.id, at: first.at }] });
    expect((await service.list()).items).toEqual([]);

    w.classified = classified({ stopped: [inst({ instanceId: 'P', state: 'paused', stoppedAt: iso('04:00:00') })] });
    const [second] = (await service.list()).items;
    expect(second).toMatchObject({ kind: 'runStopped', id: `s|proj|P|${T('04:00:00')}`, at: T('04:00:00') });
  });

  it('8 · a conversation run or a machine query at a root gives no runner item — the scripts it started do (SR-B v2 #24)', async () => {
    const { service } = world({
      classified: classified({
        ended: [
          inst({ instanceId: 'CR', state: 'completed', endedAt: iso('03:00:00'), conversationRun: true }),
          inst({ instanceId: 'MQ', state: 'completed', endedAt: iso('03:00:00'), unattended: true }),
          inst({ instanceId: 'job', state: 'completed', endedAt: iso('03:10:00'), unattended: true, parentInstanceId: 'MQ', rootInstanceId: 'MQ' }),
        ],
        runs: [inst({ instanceId: 'CR2', state: 'awaiting-children', conversationRun: true })],
        stopped: [
          inst({ instanceId: 'CR3', state: 'error-paused', stoppedAt: iso('03:20:00'), conversationRun: true }),
          inst({ instanceId: 'child', state: 'error-paused', stoppedAt: iso('03:30:00'), parentInstanceId: 'CR2', rootInstanceId: 'CR2' }),
        ],
      }),
      state: baseline('02:00:00'),
    });
    expect((await service.list()).items.map((i) => [i.kind, i.instanceId])).toEqual([
      ['runStopped', 'child'],
      ['runEnded', 'job'],
    ]);
  });

  it('9 · without a residence: no runner items and nothing is written', async () => {
    const { service, deps } = world({
      residence: false,
      classified: classified({ ended: [inst({ instanceId: 'E', state: 'completed', endedAt: iso('03:00:00') })] }),
      projects: { proj: project('/p', { s1: detail() }) },
    });
    expect((await service.list()).items.map((i) => i.kind)).toEqual(['conversation']);
    await service.markRead({ all: true, upTo: T('11:00:00') });
    expect(deps.readState).not.toHaveBeenCalled();
    expect(deps.writeState).not.toHaveBeenCalled();
  });

  it('10 · a residence without a baseline seeds it once from lastSeenAt; runs before it are read', async () => {
    const { service, w, deps } = world({
      classified: classified({
        ended: [
          inst({ instanceId: 'before', state: 'completed', endedAt: iso('01:00:00') }),
          inst({ instanceId: 'after', state: 'completed', endedAt: iso('03:00:00') }),
        ],
      }),
      state: { lastSeenAt: iso('02:00:00') },
    });
    expect((await service.list()).items.map((i) => i.instanceId)).toEqual(['after']);
    expect(w.state).toEqual({ lastSeenAt: iso('02:00:00'), news: { baselineAt: iso('02:00:00'), readRuns: [] } });
    await service.list();
    expect(deps.writeState).toHaveBeenCalledTimes(1);
  });

  it('10b · no lastSeenAt either → the baseline is now', async () => {
    const { service, w } = world({ classified: classified({ ended: [inst({ instanceId: 'E', state: 'completed', endedAt: iso('03:00:00') })] }) });
    expect((await service.list()).items).toEqual([]);
    expect(w.state.news!.baselineAt).toBe(iso('10:00:00'));
  });

  it('11 · errors and stops first, newest first in each group', async () => {
    const { service } = world({
      projects: {
        proj: project('/p', {
          ok1: detail({ endedAt: T('05:00:00') }),
          err: detail({ endedAt: T('01:00:00'), outcome: 'error' }),
          tmo: detail({ endedAt: T('02:00:00'), outcome: 'timeout' }),
          ok2: detail({ endedAt: T('06:00:00'), outcome: 'aborted' }),
        }),
      },
      classified: classified({
        stopped: [inst({ instanceId: 'P', state: 'paused', stoppedAt: iso('03:00:00') })],
        ended: [inst({ instanceId: 'E', state: 'completed', endedAt: iso('04:00:00') })],
      }),
      state: baseline('00:00:00'),
    });
    expect((await service.list()).items.map((i) => i.sessionId ?? i.instanceId)).toEqual(['P', 'tmo', 'err', 'ok2', 'ok1', 'E']);
  });

  it('12 · over the cap: items = cap, omitted = the rest; the snapshot keeps all', async () => {
    const sessions = Object.fromEntries(Array.from({ length: NEWS_LIMITS.items + 7 }, (_, i) => [`s${i}`, detail({ endedAt: T('01:00:00') + i })]));
    const { service } = world({ projects: { proj: project('/p', sessions) } });
    const list = await service.list();
    expect(list.items).toHaveLength(NEWS_LIMITS.items);
    expect(list.omitted).toBe(7);
    expect((await service.snapshot()).items).toHaveLength(NEWS_LIMITS.items + 7);
  });
});

describe('RepresentativeNewsService — a failing source empties only its own items', () => {
  it('a broken project scan leaves the runner items; a broken state file leaves the conversations', async () => {
    const a = world({
      classified: classified({ ended: [inst({ instanceId: 'E', state: 'completed', endedAt: iso('03:00:00') })] }),
      state: baseline('01:00:00'),
    });
    vi.mocked(a.deps.scanProjects).mockImplementation(() => { throw new Error('scan down'); });
    expect((await a.service.list()).items.map((i) => i.kind)).toEqual(['runEnded']);

    const b = world({ projects: { proj: project('/p', { s1: detail() }) } });
    vi.mocked(b.deps.readState).mockRejectedValue(new Error('EACCES'));
    expect((await b.service.list()).items.map((i) => i.kind)).toEqual(['conversation']);
  });
});

describe('RepresentativeNewsService — reads', () => {
  it('13 · an item read whose server time moved past the seen time is refused', async () => {
    const { service, w, deps } = world({ projects: { proj: project('/p', { s1: detail({ endedAt: T('01:00:00') }) }) } });
    const [seen] = (await service.list()).items;
    // A new turn end overwrote the detail; the unread write announced the project.
    w.projects.proj.details.s1 = detail({ endedAt: T('02:00:00'), outcome: 'error' });
    service.invalidateProject('proj');
    expect(await service.markRead({ items: [{ id: seen.id, at: seen.at }] })).toEqual({ read: [], refused: [seen.id] });
    expect(deps.clearConversationUnread).not.toHaveBeenCalled();
    expect(w.projects.proj.unread).toEqual(['s1']);
  });

  it('13b · an item that is gone is refused', async () => {
    const { service } = world();
    expect(await service.markRead({ items: [{ id: 'c|proj|nope', at: 1 }] })).toEqual({ read: [], refused: ['c|proj|nope'] });
  });

  it('14 · read all up to upTo: later items stay, the runner baseline rises to upTo and earlier keys go', async () => {
    const { service, w } = world({
      projects: { proj: project('/p', { early: detail({ endedAt: T('02:00:00') }), late: detail({ endedAt: T('08:00:00') }) }) },
      classified: classified({
        ended: [
          inst({ instanceId: 'E1', state: 'completed', endedAt: iso('03:00:00') }),
          inst({ instanceId: 'E2', state: 'completed', endedAt: iso('09:00:00') }),
          inst({ instanceId: 'E3', state: 'completed', endedAt: iso('09:30:00') }),
        ],
      }),
      state: baseline('01:00:00', ['e|proj|E1', 'e|proj|E3']),
    });
    const res = await service.markRead({ all: true, upTo: T('05:00:00') });
    expect(res.refused).toEqual([]);
    expect(res.read.sort()).toEqual(['c|proj|early']);
    expect(w.projects.proj.unread).toEqual(['late']);
    // E1's key is before the new baseline (dropped); E3's is after it (kept — still read).
    expect(w.state.news).toEqual({ baselineAt: iso('05:00:00'), readRuns: ['e|proj|E3'] });
    expect((await service.list()).items.map((i) => i.sessionId ?? i.instanceId)).toEqual(['E2', 'late']);
  });

  it('14b · the baseline never moves back', async () => {
    const { service, w } = world({ state: baseline('06:00:00') });
    await service.markRead({ all: true, upTo: T('05:00:00') });
    expect(w.state.news!.baselineAt).toBe(iso('06:00:00'));
  });

  it('14c · a read prunes keys of runs that no longer exist', async () => {
    const { service, w } = world({
      classified: classified({ ended: [inst({ instanceId: 'E', state: 'completed', endedAt: iso('03:00:00') })] }),
      state: baseline('01:00:00', ['e|proj|deleted']),
    });
    await service.markRead({ items: [{ id: 'e|proj|E', at: T('03:00:00') }] });
    expect(w.state.news!.readRuns).toEqual(['e|proj|E']);
  });

  // SR-D v2 #20: the prune runs on the runner items as they are when the record is written,
  // not on the request's opening snapshot — a run that ended (and was read by another
  // screen) while this request waited on its conversation clears keeps its read key.
  it('SR-D v2 #20 · a read waiting on its conversation clears keeps a runner read key written meanwhile', async () => {
    const { service, w, deps } = world({
      projects: { proj: project('/p', { s1: detail({ endedAt: T('02:00:00') }) }) },
      state: baseline('01:00:00'),
    });
    let releaseClear!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });
    const realClear = vi.mocked(deps.clearConversationUnread).getMockImplementation()!;
    vi.mocked(deps.clearConversationUnread).mockImplementationOnce(async (...args) => {
      await gate;
      return realClear(...args);
    });

    const first = service.markRead({ all: true, upTo: T('05:00:00') });
    await vi.waitFor(() => expect(deps.clearConversationUnread).toHaveBeenCalledTimes(1));

    // Runner B ends after the first request's snapshot; another screen reads it.
    w.classified = classified({ ended: [inst({ instanceId: 'B', state: 'completed', endedAt: iso('09:00:00') })] });
    expect(await service.markRead({ items: [{ id: 'e|proj|B', at: T('09:00:00') }] })).toEqual({ read: ['e|proj|B'], refused: [] });
    expect(w.state.news!.readRuns).toEqual(['e|proj|B']);

    releaseClear();
    await first;
    expect(w.state.news).toEqual({ baselineAt: iso('05:00:00'), readRuns: ['e|proj|B'] });
    expect((await service.list()).items).toEqual([]);
  });

  it('15 · a conversation read clears the unread mark through the screens\' clear', async () => {
    const { service, w, deps } = world({ projects: { proj: project('/p', { s1: detail() }) } });
    const [item] = (await service.list()).items;
    expect(await service.markRead({ items: [{ id: item.id, at: item.at }] })).toEqual({ read: [item.id], refused: [] });
    expect(deps.clearConversationUnread).toHaveBeenCalledWith('proj', 's1', item.at);
    expect(w.projects.proj.unread).toEqual([]);
  });

  it('15b · read all leaves run- / machine-sourced and detail-less marks alone', async () => {
    const { service, w } = world({
      projects: { proj: project('/p', { conv: detail(), run: detail({ source: 'run' }), mq: detail({ source: 'machine' }), old: null }) },
    });
    await service.markRead({ all: true, upTo: T('11:00:00') });
    expect(w.projects.proj.unread).toEqual(['run', 'mq', 'old']);
  });

  it('18 · a new turn end that only overwrote the detail: after invalidation the item carries the new time and outcome, an old-time read is refused', async () => {
    const { service, w } = world({ projects: { proj: project('/p', { s1: detail({ endedAt: T('01:00:00') }) }) } });
    const [old] = (await service.list()).items;
    w.projects.proj.details.s1 = detail({ endedAt: T('03:00:00'), outcome: 'timeout' });
    service.invalidateProject('proj');
    const [fresh] = (await service.list()).items;
    expect(fresh).toMatchObject({ id: old.id, at: T('03:00:00'), outcome: 'timeout' });
    expect((await service.markRead({ items: [{ id: old.id, at: old.at }] })).refused).toEqual([old.id]);
    expect((await service.markRead({ items: [{ id: fresh.id, at: fresh.at }] })).read).toEqual([fresh.id]);
  });

  it('19 · read all with the list asOf as upTo covers the items the cap left out; later ones stay', async () => {
    const sessions = Object.fromEntries(Array.from({ length: NEWS_LIMITS.items + 5 }, (_, i) => [`s${i}`, detail({ endedAt: T('01:00:00') + i })]));
    const { service, w } = world({ projects: { proj: project('/p', sessions) } });
    const list = await service.list();
    expect(list.omitted).toBe(5);
    w.projects.proj.unread.push('later');
    w.projects.proj.details.later = detail({ endedAt: list.asOf + 1 });
    service.invalidateProject('proj');
    const res = await service.markRead({ all: true, upTo: list.asOf });
    expect(res.read).toHaveLength(NEWS_LIMITS.items + 5);
    expect(w.projects.proj.unread).toEqual(['later']);
  });
});

describe('RepresentativeNewsService — the index', () => {
  it('16 · after the first scan only an announced project is re-read', async () => {
    const { service, deps, w } = world({
      projects: { a: project('/a', { s1: detail() }), b: project('/b', { s2: detail() }) },
    });
    await service.list();
    expect(deps.scanProjects).toHaveBeenCalledTimes(1);
    vi.mocked(deps.readUnreadSessions).mockClear();
    w.projects.a.unread.push('s3');
    w.projects.a.details.s3 = detail({ endedAt: T('04:00:00') });
    service.invalidateProject('a');
    const list = await service.list();
    expect(deps.scanProjects).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.readUnreadSessions).mock.calls).toEqual([['/a']]);
    expect(list.items.map((i) => i.sessionId)).toEqual(['s3', 's1', 's2']);
    // Nothing announced → no file reads at all.
    vi.mocked(deps.readUnreadSessions).mockClear();
    await service.list();
    expect(deps.readUnreadSessions).not.toHaveBeenCalled();
  });

  it('16b · first prompts are looked up only for sessions new to the index', async () => {
    const { service, deps, w } = world({ projects: { a: project('/a', { s1: detail() }, { prompts: { s1: 'one', s2: 'two' } }) } });
    await service.list();
    w.projects.a.unread.push('s2');
    w.projects.a.details.s2 = detail();
    service.invalidateProject('a');
    await service.list();
    expect(vi.mocked(deps.readFirstPrompts).mock.calls).toEqual([['a', ['s1']], ['a', ['s2']]]);
  });

  it('16c · a project the scan did not know is read when announced', async () => {
    const { service, w } = world({ projects: {} });
    await service.list();
    w.projects.fresh = project('/f', { s1: detail() });
    service.invalidateProject('fresh');
    expect((await service.list()).items.map((i) => i.projectSlug)).toEqual(['fresh']);
  });

  it('16d · a computation starting while another re-reads an announced project waits for that read (no read against the old time)', async () => {
    const { service, deps, w } = world({ projects: { proj: project('/p', { s1: detail({ endedAt: T('01:00:00') }) }) } });
    const [old] = (await service.list()).items;
    w.projects.proj.details.s1 = detail({ endedAt: T('03:00:00') });
    service.invalidateProject('proj');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(deps.readUnreadSessions).mockImplementationOnce(async () => {
      await gate;
      return [...w.projects.proj.unread];
    });
    const summary = service.list(); // takes the announcement, its re-read held at the gate
    const read = service.markRead({ items: [{ id: old.id, at: old.at }] });
    release();
    expect((await summary).items[0].at).toBe(T('03:00:00'));
    expect((await read).refused).toEqual([old.id]);
    expect(w.projects.proj.unread).toEqual(['s1']);
  });

  it('17 · a mark cleared by the delete cleanup leaves the list once announced', async () => {
    const { service, w } = world({ projects: { proj: project('/p', { s1: detail() }) } });
    expect((await service.list()).items).toHaveLength(1);
    w.projects.proj.unread = []; // sessionTidyService's setSessionUnread(false) — the write announces it
    service.invalidateProject('proj');
    expect((await service.list()).items).toEqual([]);
  });
});

describe('RepresentativeNewsService — preview (reads nothing as read)', () => {
  it('a successful conversation → its last assistant answer (Claude and Codex records alike)', async () => {
    const { service, deps, w } = world({ projects: { proj: project('/p', { s1: detail() }) } });
    vi.mocked(deps.readLatestMessages).mockResolvedValue([
      { type: 'user', content: 'q' },
      { type: 'assistant', content: 'first answer' },
      { type: 'tool_use', content: '' },
      { type: 'assistant', content: 'final answer' },
    ]);
    expect(await service.preview('c|proj|s1')).toEqual({ id: 'c|proj|s1', text: 'final answer', truncated: false });
    expect(deps.readLatestMessages).toHaveBeenCalledWith('proj', 's1', 20);
    expect(w.projects.proj.unread).toEqual(['s1']);
    expect(deps.clearConversationUnread).not.toHaveBeenCalled();
  });

  it('an error conversation → the error card, else the detail summary', async () => {
    const { service, deps } = world({ projects: { proj: project('/p', { s1: detail({ outcome: 'error', errorSummary: 'gist' }) }) } });
    vi.mocked(deps.readLastTurnError).mockResolvedValueOnce({ result: 'API Error 529', errors: ['overloaded'] });
    expect((await service.preview('c|proj|s1'))!.text).toBe('API Error 529\noverloaded');
    vi.mocked(deps.readLastTurnError).mockResolvedValueOnce(null);
    expect((await service.preview('c|proj|s1'))!.text).toBe('gist');
    expect(deps.readLatestMessages).not.toHaveBeenCalled();
  });

  it('an ended run → its final value (string or JSON), else nothing but the last log', async () => {
    const { service, deps } = world({
      classified: classified({ ended: [inst({ instanceId: 'E', state: 'completed', endedAt: iso('03:00:00') })] }),
      state: baseline('01:00:00'),
    });
    vi.mocked(deps.lastLog).mockReturnValue('done.');
    vi.mocked(deps.readRunMeta).mockReturnValueOnce({ finalValue: 'all green' });
    expect(await service.preview('e|proj|E')).toEqual({ id: 'e|proj|E', text: 'all green', truncated: false, lastLog: 'done.' });
    vi.mocked(deps.readRunMeta).mockReturnValueOnce({ finalValue: { ok: 2 } });
    expect((await service.preview('e|proj|E'))!.text).toBe('{\n  "ok": 2\n}');
    vi.mocked(deps.readRunMeta).mockReturnValueOnce({});
    expect(await service.preview('e|proj|E')).toEqual({ id: 'e|proj|E', truncated: false, lastLog: 'done.' });
  });

  // RU-03.2.2 v2 #21: the screens tell a stop someone meant from an error stop by the reason.
  it('a stopped run item carries its stop reason; one without a reason carries none', async () => {
    const { service } = world({
      classified: classified({ stopped: [
        inst({ instanceId: 'P', state: 'error-paused', stoppedAt: iso('03:00:00'), stateReason: 'SCRIPT_RUNNER_TURN_STOPPED: the turn was stopped' }),
        inst({ instanceId: 'Q', state: 'paused', stoppedAt: iso('02:00:00') }),
      ] }),
      state: baseline('01:00:00'),
    });
    const { items } = await service.list();
    expect(items.find((i) => i.instanceId === 'P')).toMatchObject({ kind: 'runStopped', state: 'error-paused', stateReason: 'SCRIPT_RUNNER_TURN_STOPPED: the turn was stopped' });
    expect(items.find((i) => i.instanceId === 'Q')).not.toHaveProperty('stateReason');
  });

  // RU-03.2.2 v2 #29: a project the project list leaves out (its folder gone, its root
  // still resolving) is named by the runner item, not shown by its slug.
  it('a runner item carries its project folder name; a root that does not resolve names none', async () => {
    const { service, deps } = world({
      classified: classified({
        stopped: [inst({ projectSlug: '-root-Moved-App', instanceId: 'P', state: 'paused', stoppedAt: iso('03:00:00') })],
        ended: [
          inst({ projectSlug: '-root-Moved-App', instanceId: 'E', state: 'completed', endedAt: iso('04:00:00') }),
          inst({ projectSlug: 'gone', instanceId: 'G', state: 'completed', endedAt: iso('05:00:00') }),
        ],
      }),
      state: baseline('01:00:00'),
    });
    vi.mocked(deps.runProjectName).mockImplementation(async (slug) => (slug === '-root-Moved-App' ? 'App' : undefined));
    const { items } = await service.list();
    expect(items.find((i) => i.instanceId === 'P')).toMatchObject({ kind: 'runStopped', projectSlug: '-root-Moved-App', projectName: 'App' });
    expect(items.find((i) => i.instanceId === 'E')).toMatchObject({ kind: 'runEnded', projectName: 'App' });
    expect(items.find((i) => i.instanceId === 'G')).not.toHaveProperty('projectName');
    // One lookup per project.
    expect(vi.mocked(deps.runProjectName).mock.calls.map(([slug]) => slug).sort()).toEqual(['-root-Moved-App', 'gone']);
  });

  it('a stopped run → its stop reason and last log', async () => {
    const { service, deps } = world({
      classified: classified({ stopped: [inst({ instanceId: 'P', state: 'error-paused', stoppedAt: iso('03:00:00'), stateReason: 'usage limit' })] }),
      state: baseline('01:00:00'),
    });
    vi.mocked(deps.lastLog).mockReturnValue('step 3');
    expect(await service.preview(`s|proj|P|${T('03:00:00')}`)).toEqual({ id: `s|proj|P|${T('03:00:00')}`, text: 'usage limit', truncated: false, lastLog: 'step 3' });
  });

  it('long text is cut at the preview bound and marked; an unknown id → null', async () => {
    const { service, deps } = world({ projects: { proj: project('/p', { s1: detail() }) } });
    vi.mocked(deps.readLatestMessages).mockResolvedValue([{ type: 'assistant', content: 'y'.repeat(NEWS_LIMITS.previewChars + 10) }]);
    const preview = (await service.preview('c|proj|s1'))!;
    expect(preview.truncated).toBe(true);
    expect(preview.text!.length).toBe(NEWS_LIMITS.previewChars + 1);
    expect(await service.preview('c|proj|zzz')).toBeNull();
  });
});

describe('default state-file deps (temp Hammoc home)', () => {
  let home: string;
  const saved = process.env.HAMMOC_HOME_OVERRIDE;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), 'rep-news-'));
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

  it('writes atomically next to the retired lastSeenAt, keeps other fields, survives a re-read (restart)', async () => {
    mkdirSync(path.dirname(stateFile()), { recursive: true });
    const deps = defaultNewsDeps();
    expect(deps.residenceExists()).toBe(true);
    await deps.writeState({ lastSeenAt: iso('01:00:00'), news: { baselineAt: iso('02:00:00'), readRuns: ['e|p|E'] } });
    expect(JSON.parse(readFileSync(stateFile(), 'utf8'))).toEqual({ lastSeenAt: iso('01:00:00'), news: { baselineAt: iso('02:00:00'), readRuns: ['e|p|E'] } });
    expect(existsSync(`${stateFile()}.${process.pid}.tmp`)).toBe(false);
    resetRepresentativeStateCache(); // = a restart
    expect(await deps.readState()).toEqual({ lastSeenAt: iso('01:00:00'), news: { baselineAt: iso('02:00:00'), readRuns: ['e|p|E'] } });
  });

  it('a missing or broken file reads as no record; no residence ⇒ residenceExists false', async () => {
    const deps = defaultNewsDeps();
    expect(deps.residenceExists()).toBe(false);
    expect(await deps.readState()).toEqual({});
  });
});

describe('RU-05.2 v2 #22 — a stopped run an interjection holds says why, as its runner row does', () => {
  const id = `s|proj|P|${T('03:00:00')}`;
  const stoppedWorld = (stateReason?: string) =>
    world({
      classified: classified({ stopped: [inst({ instanceId: 'P', state: 'paused', stoppedAt: iso('03:00:00'), ...(stateReason ? { stateReason } : {}) })] }),
      state: baseline('01:00:00'),
    });
  const cause = { sessionId: 's9', by: 'person' as const, via: 'direct' as const, sessionTitle: 'Fix login' };

  it('held with a known cause → the hold and the titled cause, no text', async () => {
    const { service, deps } = stoppedWorld();
    vi.mocked(deps.interjectionNote).mockResolvedValue({ held: true, cause });
    expect(await service.preview(id)).toEqual({ id, truncated: false, interjectionHeld: true, interjection: cause });
    expect(deps.interjectionNote).toHaveBeenCalledWith('proj', 'P');
  });

  it('held with the cause unknown → the hold alone', async () => {
    const { service, deps } = stoppedWorld();
    vi.mocked(deps.interjectionNote).mockResolvedValue({ held: true });
    expect(await service.preview(id)).toEqual({ id, truncated: false, interjectionHeld: true });
  });

  it('a pause a person pressed in the hub (not held) → neither field; the log line stays', async () => {
    const { service, deps } = stoppedWorld();
    vi.mocked(deps.lastLog).mockReturnValue('step 3');
    expect(await service.preview(id)).toEqual({ id, truncated: false, lastLog: 'step 3' });
  });

  it('a stop reason and a hold → both', async () => {
    const { service, deps } = stoppedWorld('usage limit');
    vi.mocked(deps.interjectionNote).mockResolvedValue({ held: true, cause });
    expect(await service.preview(id)).toEqual({ id, text: 'usage limit', truncated: false, interjectionHeld: true, interjection: cause });
  });

  it('a hold read that fails only loses the hold fields', async () => {
    const { service, deps } = stoppedWorld('usage limit');
    vi.mocked(deps.lastLog).mockReturnValue('step 3');
    vi.mocked(deps.interjectionNote).mockRejectedValue(new Error('checkpoint locked'));
    expect(await service.preview(id)).toEqual({ id, text: 'usage limit', truncated: false, lastLog: 'step 3' });
    vi.mocked(deps.interjectionNote).mockImplementation(() => {
      throw new Error('sync throw');
    });
    expect(await service.preview(id)).toEqual({ id, text: 'usage limit', truncated: false, lastLog: 'step 3' });
  });

  it('an ended run is not asked about a hold', async () => {
    const { service, deps } = world({
      classified: classified({ ended: [inst({ instanceId: 'E', state: 'completed', endedAt: iso('03:00:00') })] }),
      state: baseline('01:00:00'),
    });
    await service.preview('e|proj|E');
    expect(deps.interjectionNote).not.toHaveBeenCalled();
  });
});

describe('RU-05.2 v2 #23 — runs of a project whose runner tab does not open are no news', () => {
  it('its stop is left out of the unread list and the summary, and returns with the verdict', async () => {
    let goneOpens = false;
    const instances = [
      inst({ instanceId: 'G', projectSlug: 'gone', state: 'paused', stoppedAt: iso('03:00:00') }),
      inst({ instanceId: 'GR', projectSlug: 'gone', state: 'running' }),
      inst({ instanceId: 'P', state: 'paused', stoppedAt: iso('04:00:00') }),
    ];
    const { service, deps } = world({ state: baseline('01:00:00') });
    vi.mocked(deps.classify).mockImplementation(() =>
      classifyOverview({
        listPendingInteractions: () => [],
        listRunningStreams: () => [],
        getSessionRunnerOwner: () => undefined,
        listAllInstances: () => instances,
        projectOpens: (slug) => slug !== 'gone' || goneOpens,
      }),
    );
    const before = await service.snapshot();
    expect(before.items.map((i) => i.id)).toEqual([`s|proj|P|${T('04:00:00')}`]);
    expect(buildRepresentativeSummary(before.classified, before.items)).toMatchObject({ unread: 1, inProgress: 0 });
    expect(await service.preview(`s|gone|G|${T('03:00:00')}`)).toBeNull();

    goneOpens = true; // its record folder came back
    const after = await service.snapshot();
    expect(after.items.map((i) => i.id).sort()).toEqual([`s|gone|G|${T('03:00:00')}`, `s|proj|P|${T('04:00:00')}`]);
    expect(buildRepresentativeSummary(after.classified, after.items)).toMatchObject({ unread: 2, inProgress: 1 });
  });
});

describe('RU-05.2 v2 verify13 신규-A — hiding a project keeps its runs\' read keys', () => {
  const G = `s|gone|G|${T('03:00:00')}`;
  const P = `s|proj|P|${T('04:00:00')}`;
  const Q = `s|proj|Q|${T('05:00:00')}`;
  /** The production split: the visible classification hides `gone` while its verdict says
   * it does not open; the one with hidden projects (`includeHidden`) keeps every run. */
  function hiding(instances: InstanceDescriptor[], state: RepresentativeState) {
    const v = { goneOpens: true };
    const ctx = world({ state });
    vi.mocked(ctx.deps.classify).mockImplementation((includeHidden?: boolean) =>
      classifyOverview({
        listPendingInteractions: () => [],
        listRunningStreams: () => [],
        getSessionRunnerOwner: () => undefined,
        listAllInstances: () => instances,
        projectOpens: (slug) => includeHidden === true || slug !== 'gone' || v.goneOpens,
      }),
    );
    return { ...ctx, v };
  }

  it('a run read before its project hid stays read after another item is read and the project returns', async () => {
    const instances = [
      inst({ instanceId: 'G', projectSlug: 'gone', state: 'paused', stoppedAt: iso('03:00:00') }),
      inst({ instanceId: 'P', state: 'paused', stoppedAt: iso('04:00:00') }),
    ];
    const { service, w, v } = hiding(instances, baseline('01:00:00'));
    expect(await service.markRead({ items: [{ id: G, at: T('03:00:00') }] })).toEqual({ read: [G], refused: [] });
    v.goneOpens = false; // its record folder went away
    expect(await service.markRead({ items: [{ id: P, at: T('04:00:00') }] })).toEqual({ read: [P], refused: [] });
    expect(w.state.news?.readRuns.sort()).toEqual([G, P].sort());
    v.goneOpens = true; // and came back
    expect((await service.snapshot()).items).toEqual([]);
  });

  it('a key whose run left the registry is still dropped', async () => {
    const instances = [inst({ instanceId: 'Q', state: 'paused', stoppedAt: iso('05:00:00') })];
    const { service, w } = hiding(instances, baseline('01:00:00', [G]));
    await service.markRead({ items: [{ id: Q, at: T('05:00:00') }] });
    expect(w.state.news?.readRuns).toEqual([Q]);
  });
});
