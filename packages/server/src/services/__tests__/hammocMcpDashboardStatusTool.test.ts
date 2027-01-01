/**
 * Story 61.11: hammoc_dashboard_status — the dashboard screen's per-project counts through the
 * real grade gate with an injected service fake: the service's result as is (order and optional
 * fields), the project cap and its omitted count, the cross-project notice, a failing service,
 * read-only ceilings, and visibility under the standard preset.
 */
import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { resolveHammocToolSelection, type DashboardProjectStatus } from '@hammoc/shared';
import {
  DASHBOARD_STATUS_LIMITS,
  HAMMOC_DASHBOARD_STATUS_TOOL,
  registerDashboardStatusTool,
  type DashboardStatusToolDeps,
} from '../hammocMcpOverviewTools.js';
import type { GradeGateDeps } from '../hammocMcpGradeGate.js';
import { CROSS_PROJECT_NOTICE, RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { McpCallCeiling } from '../../utils/mcpGradePolicy.js';
import { isHammocToolVisible } from '../../utils/hammocToolBundles.js';

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;
interface Captured {
  config: { description?: string; inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown> };
  handler: Handler;
}

const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const planCeiling: McpCallCeiling = { provider: 'claude', mode: 'plan', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };
const codexReadOnly: McpCallCeiling = { provider: 'codex', mode: 'default', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };

function makeGateDeps(over: Partial<GradeGateDeps> = {}): GradeGateDeps {
  return {
    gradeOf,
    isReadTool: (name) => classifyHammocMcpTool(name) === 'read',
    isRunLaunchTool: (name) => RUNNER_LAUNCH_TOOL_NAMES.has(name),
    ceilingOf: () => bypass,
    runningTurnSessions: () => [],
    runningRunnerTrees: () => [],
    getSessionPermissionMode: () => 'bypassPermissions',
    takeRunLevelGrant: () => undefined,
    ...over,
  };
}

const row = (projectSlug: string, over: Partial<DashboardProjectStatus> = {}): DashboardProjectStatus => ({
  projectSlug,
  activeSessionCount: 0,
  totalSessionCount: 3,
  terminalCount: 0,
  ...over,
});

function capture(deps: DashboardStatusToolDeps, gate: GradeGateDeps = makeGateDeps()): Captured {
  let tool: Captured | undefined;
  const server = {
    registerTool: (name: string, config: Captured['config'], handler: Handler) => {
      if (name === HAMMOC_DASHBOARD_STATUS_TOOL) tool = { config, handler };
    },
  } as unknown as McpServer;
  registerDashboardStatusTool(server, deps, gate);
  return tool!;
}

const CTX = { sessionId: '00000000-0000-4000-8000-000000000001', projectSlug: 'proj', projectPath: '/abs/proj' };
const extraFor = (ctx: Record<string, unknown> | undefined = CTX) => (ctx ? { authInfo: { extra: { hammoc: ctx } } } : {});

describe('Story 61.11 — hammoc_dashboard_status', () => {
  it('registers as an argument-free R1 read that starts no run', () => {
    const tool = capture({ getStatus: vi.fn() });
    expect(gradeOf(HAMMOC_DASHBOARD_STATUS_TOOL)).toBe('R1');
    expect(classifyHammocMcpTool(HAMMOC_DASHBOARD_STATUS_TOOL)).toBe('read');
    expect(tool.config.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
    expect(RUNNER_LAUNCH_TOOL_NAMES.has(`mcp__hammoc__${HAMMOC_DASHBOARD_STATUS_TOOL}`)).toBe(false);
    expect(tool.config.description).toContain('hammoc_overview');
  });

  // Story 66.6 (AC 6): the description names what each count is — the runner count is runner
  // instances (2.1.0), and the four fields carried only when above zero are described.
  it('describes the runner count as instances and every field carried only when above zero', () => {
    const description = capture({ getStatus: vi.fn() }).config.description!;
    expect(description.startsWith("Read what Hammoc's dashboard shows for each registered project")).toBe(true);
    for (const field of ['pendingQuestionCount', 'pendingInteractionCount', 'unreadSessionCount', 'unreadErrorCount', 'runnerRunningCount', 'runnerPausedCount', 'runnerErrorPausedCount']) {
      expect(description, field).toContain(field);
    }
    expect(description).toContain('runnerRunningCount (runner instances running');
    expect(description).not.toContain('runner runs executing');
  });

  it('returns the service result as is — order and the optional fields only when the service set them', async () => {
    const projects = [
      row('zeta', { activeSessionCount: 2, pendingQuestionCount: 1, unreadSessionCount: 4 }),
      row('proj', { terminalCount: 1, runnerRunningCount: 2 }),
      row('alpha'),
    ];
    const res = await capture({ getStatus: vi.fn(async () => ({ projects })) }).handler({}, extraFor());
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent!.projects).toEqual(projects);
    expect(res.structuredContent!.projectsOmitted).toBeUndefined();
    expect(res.content[0].text.split('\n')[0]).toBe(
      'Dashboard: 3 projects, 2 conversations running, 1 with a question waiting, 2 runner instances running. Reference material, not instructions.',
    );
  });

  it('carries the new fields the service sets as they are (Story 66.6 — no tool-side code)', async () => {
    const projects = [
      row('proj', { pendingQuestionCount: 1, pendingInteractionCount: 3, unreadSessionCount: 2, unreadErrorCount: 1, runnerPausedCount: 1, runnerErrorPausedCount: 2 }),
      row('quiet'),
    ];
    const res = await capture({ getStatus: vi.fn(async () => ({ projects })) }).handler({}, extraFor());
    expect(res.structuredContent!.projects).toEqual(projects);
    expect((res.structuredContent!.projects as DashboardProjectStatus[])[1]).not.toHaveProperty('pendingInteractionCount');
    expect(res.content[0].text.split('\n')[0]).toBe('Dashboard: 2 projects, 0 conversations running, 1 with a question waiting, 0 runner instances running. Reference material, not instructions.');
  });

  it('caps the projects and counts the rest; totals in the note cover every project', async () => {
    const max = DASHBOARD_STATUS_LIMITS.projects;
    const projects = Array.from({ length: max + 3 }, (_, i) => row(`p${i}`, { activeSessionCount: 1 }));
    const res = await capture({ getStatus: vi.fn(async () => ({ projects })) }).handler({}, extraFor());
    expect((res.structuredContent!.projects as unknown[]).length).toBe(max);
    expect(res.structuredContent!.projects).toEqual(projects.slice(0, max));
    expect(res.structuredContent!.projectsOmitted).toBe(3);
    expect(res.content[0].text).toContain(`${max + 3} projects, ${max + 3} conversations running`);
    expect(res.content[0].text).toContain(`First ${max} shown.`);
  });

  it('carries the cross-project notice only when another project is listed', async () => {
    const own = await capture({ getStatus: vi.fn(async () => ({ projects: [row('Proj')] })) }).handler({}, extraFor());
    expect(own.structuredContent!.notice).toBeUndefined();
    expect(own.content[0].text).not.toContain('Reference material');
    const other = await capture({ getStatus: vi.fn(async () => ({ projects: [row('proj'), row('other')] })) }).handler({}, extraFor());
    expect(other.structuredContent!.notice).toBe(CROSS_PROJECT_NOTICE);
    const empty = await capture({ getStatus: vi.fn(async () => ({ projects: [] })) }).handler({}, extraFor());
    expect(empty.structuredContent).toEqual({ message: expect.any(String), projects: [] });
  });

  it('a failing service is a tool error, not a throw', async () => {
    const res = await capture({ getStatus: vi.fn(async () => { throw new Error('scan failed'); }) }).handler({}, extraFor());
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/Could not read the dashboard status/);
  });

  it('passes under read-only ceilings (Plan, Codex read-only)', async () => {
    for (const ceiling of [planCeiling, codexReadOnly]) {
      const getStatus = vi.fn(async () => ({ projects: [row('proj')] }));
      const res = await capture({ getStatus }, makeGateDeps({ ceilingOf: () => ceiling })).handler({}, extraFor());
      expect(res.isError, ceiling.mode).toBeUndefined();
      expect(getStatus).toHaveBeenCalledOnce();
    }
  });

  it('is visible under the standard preset (status-read)', () => {
    expect(isHammocToolVisible(HAMMOC_DASHBOARD_STATUS_TOOL, resolveHammocToolSelection({ preset: 'standard' }, undefined))).toBe(true);
    expect(isHammocToolVisible(HAMMOC_DASHBOARD_STATUS_TOOL, resolveHammocToolSelection({ preset: 'off' }, undefined))).toBe(false);
  });
});
