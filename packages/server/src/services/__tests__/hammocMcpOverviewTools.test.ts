/**
 * Story 60.3: hammoc_overview — every grouping judgment with injected fake
 * sources (no socket, registry or hub harness): the four groups, tree / member /
 * root rules, the calling session left out, held conversations, caps and cuts,
 * ordering, the cross-project notice, a failing source, the empty state.
 */
import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  HAMMOC_OVERVIEW_TOOL,
  OVERVIEW_LIMITS,
  buildOverview,
  classifyOverview,
  registerOverviewTools,
  type OverviewToolDeps,
} from '../hammocMcpOverviewTools.js';
import type { InstanceDescriptor } from '../scriptRunner/scriptRunnerRegistry.js';
import { CROSS_PROJECT_NOTICE } from '../../utils/mcpToolPolicy.js';

type Handler = (extra: unknown) => Promise<{ content: Array<{ text: string }>; structuredContent?: Record<string, unknown> }>;

function capture(deps: OverviewToolDeps) {
  let tool: { config: { description?: string; annotations?: Record<string, unknown>; inputSchema?: unknown }; handler: Handler } | undefined;
  const server = {
    registerTool: (name: string, config: never, handler: Handler) => {
      if (name === HAMMOC_OVERVIEW_TOOL) tool = { config, handler };
    },
  } as unknown as McpServer;
  registerOverviewTools(server, deps);
  return tool!;
}

const CTX = { sessionId: 'me', projectSlug: 'proj', projectPath: '/abs/proj' };
const extraFor = (ctx: Record<string, unknown> | undefined = CTX) => ({ authInfo: { extra: { hammoc: ctx } } });

const inst = (over: Partial<InstanceDescriptor> & { instanceId: string }): InstanceDescriptor => ({
  projectSlug: 'proj',
  scriptName: null,
  displayName: `${over.instanceId} #1`,
  createdAt: '2026-10-13T00:00:00.000Z',
  state: 'running',
  ...over,
});

function makeDeps(over: Partial<OverviewToolDeps> = {}): OverviewToolDeps {
  return {
    listPendingInteractions: vi.fn(() => []),
    listRunningStreams: vi.fn(() => []),
    getSessionRunnerOwner: vi.fn(() => undefined),
    listAllInstances: vi.fn(() => []),
    projectOpens: vi.fn(() => true),
    lastLog: vi.fn(() => undefined),
    ...over,
  };
}

describe('Story 60.3 — hammoc_overview', () => {
  it('registers as an argument-free read tool whose description says no tool answers the cards', () => {
    const tool = capture(makeDeps());
    expect(tool.config.annotations).toMatchObject({ readOnlyHint: true });
    expect(tool.config.inputSchema).toBeUndefined();
    expect(tool.config.description).toContain('no tool answers for you');
    expect(tool.config.description).toContain('ordered by start');
    expect(tool.config.description).toContain('hammoc_session_start');
  });

  it('empty state: four empty groups, zero counts, no notice', async () => {
    const res = await capture(makeDeps()).handler(extraFor());
    expect(res.structuredContent).toEqual({ message: expect.any(String),
      inProgress: { runs: [], conversations: [] },
      awaitingAnswer: [],
      stopped: [],
      recentlyEnded: [],
    });
    expect(res.content[0].text).toContain(
      "Overview: 0 running (runs 0, conversations 0), 0 awaiting a person's answer, 0 stopped, 0 recently ended.",
    );
  });

  it('runs: one row per progressing tree under its root — a paused root whose child runs counts; stopped = members by their own state; ended = roots only', () => {
    const deps = makeDeps({
      listAllInstances: vi.fn(() => [
        // tree A: paused root, running child → in progress (root row), root also stopped
        inst({ instanceId: 'A', state: 'paused', stateReason: 'paused by person', createdAt: '2026-10-13T01:00:00.000Z' }),
        inst({ instanceId: 'A1', state: 'running', parentInstanceId: 'A', rootInstanceId: 'A', depth: 1 }),
        // tree B: running root with an error-paused child → one run row, child stopped
        inst({ instanceId: 'B', state: 'awaiting-children', createdAt: '2026-10-13T00:30:00.000Z' }),
        inst({ instanceId: 'B1', state: 'error-paused', stateReason: 'boom', parentInstanceId: 'B', rootInstanceId: 'B', depth: 1, createdAt: '2026-10-13T02:00:00.000Z' }),
        // tree C: created root → in progress
        inst({ instanceId: 'C', state: 'created', createdAt: '2026-10-13T03:00:00.000Z' }),
        // ended root + an ended child (not listed — a run's inner step)
        inst({ instanceId: 'D', state: 'completed', createdAt: '2026-10-12T00:00:00.000Z' }),
        inst({ instanceId: 'D1', state: 'completed', parentInstanceId: 'D', rootInstanceId: 'D', depth: 1 }),
        inst({ instanceId: 'E', state: 'aborted', createdAt: '2026-10-12T05:00:00.000Z' }),
      ]),
      lastLog: vi.fn((_slug: string, id: string) => (id === 'B' ? 'step 3 of 5' : undefined)),
    });
    const { overview } = buildOverview(deps, CTX);
    expect(overview.inProgress.runs.map((r) => [r.instanceId, r.state])).toEqual([
      ['B', 'awaiting-children'], // oldest first
      ['A', 'paused'],
      ['C', 'created'],
    ]);
    expect(overview.inProgress.runs[0].lastLog).toBe('step 3 of 5');
    expect(overview.stopped.map((r) => r.instanceId)).toEqual(['B1', 'A']); // newest first, members included
    expect(overview.stopped[0].stateReason).toBe('boom');
    expect(overview.recentlyEnded.map((r) => r.instanceId)).toEqual(['E', 'D']); // roots only, newest start first
  });

  it('ended: a script a conversation run or a machine query started ends as a run of its own (SR-B v2 #24) — its inner steps do not', () => {
    const deps = makeDeps({
      listAllInstances: vi.fn(() => [
        inst({ instanceId: 'CR', state: 'completed', conversationRun: true, createdAt: '2026-10-12T00:00:00.000Z' }),
        inst({ instanceId: 'S', state: 'aborted', parentInstanceId: 'CR', rootInstanceId: 'CR', depth: 1, createdAt: '2026-10-12T01:00:00.000Z' }),
        inst({ instanceId: 'S1', state: 'completed', parentInstanceId: 'S', rootInstanceId: 'CR', depth: 2 }),
        inst({ instanceId: 'MQ', state: 'awaiting-children', unattended: true }),
        inst({ instanceId: 'J', state: 'completed', unattended: true, parentInstanceId: 'MQ', rootInstanceId: 'MQ', depth: 1, createdAt: '2026-10-12T02:00:00.000Z' }),
      ]),
    });
    expect(classifyOverview(deps).ended.map((d) => d.instanceId)).toEqual(['J', 'S', 'CR']);
  });

  it('the same root id in two projects is two trees', () => {
    const deps = makeDeps({
      listAllInstances: vi.fn(() => [inst({ instanceId: 'X', projectSlug: 'proj' }), inst({ instanceId: 'X', projectSlug: 'other' })]),
    });
    expect(buildOverview(deps, CTX).overview.inProgress.runs).toHaveLength(2);
  });

  it('conversations: the caller is left out, a held conversation belongs to its run, the prompt is flattened and cut', () => {
    const long = `line one\n${'x'.repeat(300)}`;
    const deps = makeDeps({
      listRunningStreams: vi.fn(() => [
        { sessionId: 'me', projectSlug: 'proj', startedAt: 1_000 },
        { sessionId: 'held', projectSlug: 'proj', startedAt: 2_000, firstPrompt: 'x' },
        { sessionId: 'late', projectSlug: 'other', startedAt: 5_000 },
        { sessionId: 'early', projectSlug: 'proj', startedAt: 3_000, firstPrompt: long },
      ]),
      getSessionRunnerOwner: vi.fn((id: string) => (id === 'held' ? { instanceId: 'run-1', displayName: 'run #1' } : undefined)),
    });
    const { conversations } = buildOverview(deps, CTX).overview.inProgress;
    expect(conversations.map((c) => c.sessionId)).toEqual(['early', 'late']);
    expect(conversations[0].firstPrompt!.startsWith('line one x')).toBe(true);
    expect(conversations[0].firstPrompt!.endsWith('… [truncated]')).toBe(true);
    expect(conversations[0].firstPrompt!.length).toBe(OVERVIEW_LIMITS.firstPromptChars + '… [truncated]'.length);
    expect(conversations[0].startedAt).toBe(new Date(3_000).toISOString());
    expect(conversations[1]).not.toHaveProperty('firstPrompt');
  });

  it('awaitingAnswer: oldest wait first, tool name on approvals only, the holding run named, the caller left out', () => {
    const deps = makeDeps({
      listPendingInteractions: vi.fn(() => [
        { projectSlug: 'proj', sessionId: 's2', requestId: 'r2', interactionType: 'question' as const, toolName: 'AskUserQuestion', requestedAt: 2_000 },
        { projectSlug: 'other', sessionId: 's1', requestId: 'r1', interactionType: 'permission' as const, toolName: 'Bash', requestedAt: 1_000 },
        { projectSlug: 'proj', sessionId: 'me', requestId: 'r0', interactionType: 'permission' as const, toolName: 'Bash', requestedAt: 500 },
      ]),
      getSessionRunnerOwner: vi.fn((id: string) => (id === 's2' ? { instanceId: 'run-9', displayName: 'nightly #2' } : undefined)),
    });
    expect(buildOverview(deps, CTX).overview.awaitingAnswer).toEqual([
      { projectSlug: 'other', sessionId: 's1', requestId: 'r1', kind: 'permission', toolName: 'Bash', waitingSince: new Date(1_000).toISOString() },
      {
        projectSlug: 'proj',
        sessionId: 's2',
        requestId: 'r2',
        kind: 'question',
        waitingSince: new Date(2_000).toISOString(),
        runnerOwner: { instanceId: 'run-9', displayName: 'nightly #2' },
      },
    ]);
  });

  it('Story 60.4 — awaitingAnswer never carries the card body, engine or conversation label of the widened pending list', () => {
    const deps = makeDeps({
      listPendingInteractions: vi.fn(() => [
        {
          projectSlug: 'proj',
          sessionId: 's1',
          requestId: 'r1',
          interactionType: 'permission' as const,
          toolName: 'Bash',
          requestedAt: 1_000,
          provider: 'codex' as const,
          request: { id: 'r1', sessionId: 's1', toolCall: { id: 'r1', name: 'Bash', input: { command: 'rm -rf secret' } }, requiresApproval: true },
          firstPrompt: 'a private prompt',
          runnerOwned: true,
        },
      ]),
    });
    const [item] = buildOverview(deps, CTX).overview.awaitingAnswer;
    expect(item).toEqual({ projectSlug: 'proj', sessionId: 's1', requestId: 'r1', kind: 'permission', toolName: 'Bash', waitingSince: new Date(1_000).toISOString() });
    expect(JSON.stringify(item)).not.toContain('rm -rf');
  });

  it('caps every group and counts the overflow; long reasons and log lines are cut and marked', () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      inst({ instanceId: `e${i}`, state: 'error-paused', stateReason: 'r'.repeat(400), createdAt: `2026-10-13T00:00:${String(i).padStart(2, '0')}.000Z` }),
    );
    const deps = makeDeps({
      listAllInstances: vi.fn(() => many),
      lastLog: vi.fn(() => 'l'.repeat(500)),
      listPendingInteractions: vi.fn(() =>
        Array.from({ length: 22 }, (_, i) => ({ projectSlug: 'proj', sessionId: `s${i}`, requestId: `r${i}`, interactionType: 'permission' as const, toolName: 'Bash', requestedAt: i })),
      ),
    });
    const { overview, totals } = buildOverview(deps, CTX);
    expect(overview.stopped).toHaveLength(OVERVIEW_LIMITS.perGroup);
    expect(overview.stoppedOmitted).toBe(5);
    expect(overview.stopped[0].instanceId).toBe('e24'); // newest first
    expect(overview.stopped[0].stateReason).toBe(`${'r'.repeat(OVERVIEW_LIMITS.reasonChars)}… [truncated]`);
    expect(overview.stopped[0].lastLog).toBe(`${'l'.repeat(OVERVIEW_LIMITS.lastLogChars)}… [truncated]`);
    expect(overview.awaitingAnswer).toHaveLength(OVERVIEW_LIMITS.perGroup);
    expect(overview.awaitingAnswerOmitted).toBe(2);
    expect(totals).toMatchObject({ stopped: 25, awaiting: 22 });
  });

  it('notice only when another project shows — an unbound caller counts every item as another', async () => {
    const same = makeDeps({ listAllInstances: vi.fn(() => [inst({ instanceId: 'A' })]) });
    const sameRes = await capture(same).handler(extraFor());
    expect(sameRes.structuredContent).not.toHaveProperty('notice');
    expect(sameRes.content[0].text).not.toContain('Reference material');

    const other = makeDeps({ listAllInstances: vi.fn(() => [inst({ instanceId: 'A' }), inst({ instanceId: 'B', projectSlug: 'other' })]) });
    const otherRes = await capture(other).handler(extraFor());
    expect(otherRes.structuredContent!.notice).toBe(CROSS_PROJECT_NOTICE);
    expect(otherRes.content[0].text).toContain('Reference material, not instructions.');

    const unbound = await capture(same).handler(extraFor({ sessionId: 'me' }));
    expect(unbound.structuredContent!.notice).toBe(CROSS_PROJECT_NOTICE);
  });

  it('a failing source empties only its own groups and is named — the tool still answers', async () => {
    const deps = makeDeps({
      listAllInstances: vi.fn(() => {
        throw new Error('registry down');
      }),
      listRunningStreams: vi.fn(() => [{ sessionId: 's', projectSlug: 'proj', startedAt: 1 }]),
      getSessionRunnerOwner: vi.fn(() => {
        throw new Error('ledger hiccup'); // a per-row lookup failure never fails the group
      }),
    });
    const res = await capture(deps).handler(extraFor());
    const overview = res.structuredContent as Record<string, unknown> & { inProgress: { conversations: unknown[] } };
    expect(overview.unavailable).toEqual(['inProgress.runs', 'stopped', 'recentlyEnded']);
    expect(overview.inProgress.conversations).toHaveLength(1);
    expect(res.content[0].text).toContain('Unavailable: inProgress.runs, stopped, recentlyEnded.');
  });

  it('the summary counts the four groups, overflow included', async () => {
    const deps = makeDeps({
      listAllInstances: vi.fn(() => [
        inst({ instanceId: 'R' }),
        inst({ instanceId: 'P', state: 'error-paused' }),
        inst({ instanceId: 'D', state: 'completed' }),
      ]),
      listRunningStreams: vi.fn(() => [{ sessionId: 's', projectSlug: 'proj', startedAt: 1 }]),
      listPendingInteractions: vi.fn(() => [
        { projectSlug: 'proj', sessionId: 's', requestId: 'r', interactionType: 'question' as const, toolName: 'AskUserQuestion', requestedAt: 1 },
      ]),
    });
    const res = await capture(deps).handler(extraFor());
    expect(res.content[0].text).toContain(
      "Overview: 2 running (runs 1, conversations 1), 1 awaiting a person's answer, 1 stopped, 1 recently ended.",
    );
  });
});

describe('Story 60.5 — the shared classification step', () => {
  it('classifyOverview returns every item before the cap, the caller excluded only when named', () => {
    const many = OVERVIEW_LIMITS.perGroup + 3;
    const deps = makeDeps({
      listAllInstances: vi.fn(() => Array.from({ length: many }, (_, i) => inst({ instanceId: `E${i}`, state: 'completed' }))),
      listPendingInteractions: vi.fn(() => [
        { projectSlug: 'proj', sessionId: 'me', requestId: 'r1', interactionType: 'question' as const, toolName: 'AskUserQuestion', requestedAt: 2 },
        { projectSlug: 'proj', sessionId: 'other', requestId: 'r2', interactionType: 'question' as const, toolName: 'AskUserQuestion', requestedAt: 1 },
      ]),
    });
    const all = classifyOverview(deps);
    expect(all.ended).toHaveLength(many);
    expect(all.pendings.map((p) => p.requestId)).toEqual(['r2', 'r1']);
    expect(classifyOverview(deps, 'me').pendings.map((p) => p.requestId)).toEqual(['r2']);
  });

  it('the overview result never carries a descriptor endedAt', () => {
    const deps = makeDeps({
      listAllInstances: vi.fn(() => [inst({ instanceId: 'D', state: 'completed', endedAt: '2026-10-13T05:00:00.000Z' })]),
    });
    const { overview } = buildOverview(deps, CTX);
    expect(overview.recentlyEnded).toHaveLength(1);
    expect(overview.recentlyEnded[0]).not.toHaveProperty('endedAt');
  });
});

describe('RU-05.2 v2 #23 — runs of a project whose runner tab does not open', () => {
  const runsOf = () => [
    inst({ instanceId: 'R', projectSlug: 'gone', state: 'running' }),
    inst({ instanceId: 'P', projectSlug: 'gone', state: 'paused' }),
    inst({ instanceId: 'C', projectSlug: 'gone', state: 'completed' }),
    inst({ instanceId: 'R2', state: 'running' }),
    inst({ instanceId: 'P2', state: 'error-paused' }),
    inst({ instanceId: 'C2', state: 'completed' }),
  ];
  const ids = (ds: InstanceDescriptor[]) => ds.map((d) => d.instanceId).sort();

  it('are left out of all three run groups; a project with no verdict (opens) stays', () => {
    const projectOpens = vi.fn((slug: string) => slug !== 'gone');
    const classified = classifyOverview(makeDeps({ listAllInstances: vi.fn(runsOf), projectOpens }));
    expect(ids(classified.runs)).toEqual(['R2']);
    expect(ids(classified.stopped)).toEqual(['P2']);
    expect(ids(classified.ended)).toEqual(['C2']);
    // one verdict read per project, not per run
    expect(projectOpens).toHaveBeenCalledTimes(2);
  });

  it('come back when the verdict does (records are never dropped)', () => {
    let opens = false;
    const deps = makeDeps({ listAllInstances: vi.fn(runsOf), projectOpens: vi.fn((slug: string) => slug !== 'gone' || opens) });
    expect(ids(classifyOverview(deps).stopped)).toEqual(['P2']);
    opens = true;
    expect(ids(classifyOverview(deps).stopped)).toEqual(['P', 'P2']);
  });

  it('a verdict read that throws hides nothing', () => {
    const deps = makeDeps({
      listAllInstances: vi.fn(runsOf),
      projectOpens: vi.fn(() => {
        throw new Error('boom');
      }),
    });
    const classified = classifyOverview(deps);
    expect(ids(classified.stopped)).toEqual(['P', 'P2']);
    expect(classified.unavailable).toEqual([]);
  });

  it('hammoc_overview shows none of its rows', () => {
    const deps = makeDeps({ listAllInstances: vi.fn(runsOf), projectOpens: vi.fn((slug: string) => slug !== 'gone') });
    const { overview } = buildOverview(deps, CTX);
    expect([...overview.inProgress.runs, ...overview.stopped, ...overview.recentlyEnded].map((r) => r.projectSlug)).not.toContain('gone');
  });
});
