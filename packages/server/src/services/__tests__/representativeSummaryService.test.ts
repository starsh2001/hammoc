/**
 * Story 60.5: the representative row's summary.
 *
 * The pure counter (buildRepresentativeSummary) over a fake classification and
 * Story 63.2's unread news items, and the getter over a fake news snapshot —
 * the summary and the news list share one computation.
 */
import { describe, expect, it, vi } from 'vitest';
import type { RepresentativeNewsItem } from '@hammoc/shared';
import { buildRepresentativeSummary, getRepresentativeSummary } from '../representativeSummaryService.js';
import { NEWS_LIMITS, RepresentativeNewsService, sortNews } from '../representativeNewsService.js';
import type { ClassifiedOverview } from '../hammocMcpOverviewTools.js';
import type { InstanceDescriptor } from '../scriptRunner/scriptRunnerRegistry.js';
import type { PendingInteractionSummary } from '../../handlers/websocket.js';

const T = (iso: string) => Date.parse(`2026-10-13T${iso}.000Z`);
const iso = (time: string) => `2026-10-13T${time}.000Z`;

const inst = (over: Partial<InstanceDescriptor> & { instanceId: string }): InstanceDescriptor => ({
  projectSlug: 'proj',
  scriptName: null,
  displayName: `${over.instanceId} #1`,
  createdAt: iso('00:00:00'),
  state: 'running',
  ...over,
});

const pending = (over: Partial<PendingInteractionSummary> & { requestId: string }): PendingInteractionSummary => ({
  projectSlug: 'proj',
  sessionId: 's1',
  interactionType: 'permission',
  toolName: 'Bash',
  requestedAt: T('00:00:00'),
  provider: 'claude',
  request: {} as PendingInteractionSummary['request'],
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

const news = (over: Partial<RepresentativeNewsItem> & { id: string }): RepresentativeNewsItem => ({
  kind: 'runEnded',
  projectSlug: 'proj',
  at: T('00:00:00'),
  ...over,
});

describe('buildRepresentativeSummary', () => {
  it('all zero → three zeros and no latest', () => {
    expect(buildRepresentativeSummary(classified(), [])).toEqual({ decisions: 0, inProgress: 0, unread: 0, hamiReplies: 0, conversationsByProject: {}, decisionsBySession: {} });
  });

  it('counts every card, progressing trees plus conversations, and every unread news item (Story 63.2)', () => {
    const summary = buildRepresentativeSummary(
      classified({
        pendings: [pending({ requestId: 'a' }), pending({ requestId: 'b', sessionId: 's2' })],
        runs: [inst({ instanceId: 'R' })],
        conversations: [{ projectSlug: 'proj', sessionId: 'c', startedAt: T('00:00:00') }],
        // Ended / stopped runs count only through the news (the read state lives there).
        ended: [inst({ instanceId: 'after', state: 'completed', endedAt: iso('02:00:00') })],
      }),
      [news({ id: 'e1' }), news({ id: 'c1', kind: 'conversation', sessionId: 'x', outcome: 'success' })],
    );
    expect(summary).toMatchObject({ decisions: 2, inProgress: 2, unread: 2 });
    expect(summary).not.toHaveProperty('endedSinceSeen');
  });

  it('BS-47: splits the cards by project — approvals and questions alike', () => {
    const summary = buildRepresentativeSummary(
      classified({
        pendings: [
          pending({ requestId: 'a' }),
          pending({ requestId: 'b', interactionType: 'question' }),
          pending({ requestId: 'c', projectSlug: 'other' }),
        ],
      }),
      [],
    );
    expect(summary.decisionsByProject).toEqual({ proj: 2, other: 1 });
  });

  // RU-03.2.2 v2 #16: a screen showing a conversation leaves its own cards out of the bubble.
  it('splits the cards by conversation too, with each one’s project', () => {
    const summary = buildRepresentativeSummary(
      classified({
        pendings: [
          pending({ requestId: 'a', sessionId: 's1' }),
          pending({ requestId: 'b', sessionId: 's1', interactionType: 'question' }),
          pending({ requestId: 'c', sessionId: 's2' }),
          pending({ requestId: 'd', sessionId: 's3', projectSlug: 'other' }),
        ],
      }),
      [],
    );
    expect(summary.decisionsBySession).toEqual({
      s1: { projectSlug: 'proj', count: 2 },
      s2: { projectSlug: 'proj', count: 1 },
      s3: { projectSlug: 'other', count: 1 },
    });
  });

  it('counts the Hami replies among the unread apart', () => {
    const unread = [news({ id: 'a' }), news({ id: 'b', kind: 'hamiReply' }), news({ id: 'c', kind: 'hamiReply' })];
    const summary = buildRepresentativeSummary(classified(), unread);
    expect(summary.unread).toBe(3);
    expect(summary.hamiReplies).toBe(2);
  });

  // Epic 66 decision 14: the split carries no residence judgment — the screens pick Hami's share.
  it('splits the running conversations by project, keyed by the slug comparison key', () => {
    const summary = buildRepresentativeSummary(classified({
      conversations: [
        { projectSlug: 'Proj', sessionId: 'a', startedAt: 1 },
        { projectSlug: 'Proj', sessionId: 'b', startedAt: 2 },
        { projectSlug: 'other', sessionId: 'c', startedAt: 3 },
      ],
    }), []);
    expect(summary.inProgress).toBe(3);
    const key = process.platform === 'win32' ? 'proj' : 'Proj';
    expect(summary.conversationsByProject).toEqual({ [key]: 2, other: 1 });
  });

  it('latest = the newest event across the groups; a run is titled by its display name, news by its title', () => {
    const base = {
      pendings: [pending({ requestId: 'a', requestedAt: T('01:00:00'), firstPrompt: 'fix it' })],
      runs: [inst({ instanceId: 'R', displayName: 'bmad-auto #3', createdAt: iso('02:00:00') })],
      conversations: [{ projectSlug: 'other', sessionId: 'c', startedAt: T('03:00:00'), firstPrompt: 'write docs' }],
    };
    const unread = [news({ id: 'e', title: 'nightly #1', at: T('04:00:00') })];
    expect(buildRepresentativeSummary(classified(base), unread).latest).toEqual({
      kind: 'unread', projectSlug: 'proj', title: 'nightly #1', at: T('04:00:00'),
    });
    expect(buildRepresentativeSummary(classified(base), []).latest).toEqual({
      kind: 'inProgress', projectSlug: 'other', title: 'write docs', at: T('03:00:00'),
    });
    expect(buildRepresentativeSummary(classified({ ...base, conversations: [] }), []).latest).toEqual({
      kind: 'inProgress', projectSlug: 'proj', title: 'bmad-auto #3', at: T('02:00:00'),
    });
    expect(buildRepresentativeSummary(classified({ pendings: base.pendings }), []).latest).toEqual({
      kind: 'decision', projectSlug: 'proj', title: 'fix it', at: T('01:00:00'),
    });
  });

  it('a conversation title is folded and cut to 120 chars; no first prompt → no title', () => {
    const long = `line one\n\n   ${'x'.repeat(200)}`;
    const withPrompt = buildRepresentativeSummary(classified({ pendings: [pending({ requestId: 'a', firstPrompt: long })] }), []);
    expect(withPrompt.latest!.title!.startsWith('line one x')).toBe(true);
    expect(withPrompt.latest!.title!.endsWith('…')).toBe(true);
    expect(withPrompt.latest!.title!.length).toBe(121);

    const without = buildRepresentativeSummary(classified({ pendings: [pending({ requestId: 'a' })] }), []);
    expect(without.latest).not.toHaveProperty('title');
  });
});

describe('getRepresentativeSummary — the news computation shared with the list', () => {
  it('builds from one news snapshot: its classification and every unread item, uncapped', async () => {
    const items = Array.from({ length: 130 }, (_, i) => news({ id: `e${i}`, at: T('01:00:00') + i }));
    const snapshot = vi.fn(async () => ({
      classified: classified({ pendings: [pending({ requestId: 'r' })] }),
      items,
      asOf: T('05:00:00'),
    }));
    const summary = await getRepresentativeSummary({ snapshot });
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ decisions: 1, inProgress: 0, unread: 130 });
    expect(summary.latest).toMatchObject({ kind: 'unread', at: T('01:00:00') + 129 });
  });

  // Story 66.5 (SM 결정 1): the floating button's and Hami's tab's dot read hamiReplies — a
  // Hami reply the news list cuts off past its cap still counts, so the dot stays.
  it('counts the Hami replies the news list cuts off past its cap', async () => {
    const items = sortNews([
      ...Array.from({ length: NEWS_LIMITS.items }, (_, i) => news({ id: `n${i}`, at: T('02:00:00') + i })),
      // Older than every other item: sorted past the cap.
      ...Array.from({ length: 3 }, (_, i) => news({ id: `r${i}`, kind: 'hamiReply', at: T('01:00:00') + i })),
    ]);
    const service = new RepresentativeNewsService();
    vi.spyOn(service, 'snapshot').mockResolvedValue({ classified: classified(), items, asOf: T('05:00:00') });

    const list = await service.list();
    expect(list.omitted).toBe(3);
    expect(list.items.some((item) => item.kind === 'hamiReply')).toBe(false);
    const summary = await getRepresentativeSummary(service, () => ({ running: 0, paused: 0, errors: 0 }));
    expect(summary).toMatchObject({ unread: NEWS_LIMITS.items + 3, hamiReplies: 3 });
  });

  // 2026-10-21: the runs chip's numbers ride the same summary.
  it("carries the runs view's numbers, and still goes out when they cannot be read", async () => {
    const snapshot = vi.fn(async () => ({ classified: classified(), items: [], asOf: T('05:00:00') }));
    const runs = { running: 2, paused: 1, errors: 1 };
    expect((await getRepresentativeSummary({ snapshot }, () => runs)).runs).toEqual(runs);
    const failed = await getRepresentativeSummary({ snapshot }, () => {
      throw new Error('registry unavailable');
    });
    expect(failed).toEqual({ decisions: 0, inProgress: 0, unread: 0, hamiReplies: 0, conversationsByProject: {}, decisionsBySession: {} });
  });
});

describe('buildRepresentativeSummary — runs (2026-10-21)', () => {
  it('passes the runs numbers through, and leaves the field out without them', () => {
    expect(buildRepresentativeSummary(classified(), [], { running: 0, paused: 0, errors: 0 }).runs).toEqual({ running: 0, paused: 0, errors: 0 });
    expect(buildRepresentativeSummary(classified(), [])).not.toHaveProperty('runs');
  });
});
