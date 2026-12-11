/**
 * RU-09.1.2 verify11 new-A — a full dashboard status read right after a change answers the state
 * after it. Screens fix a row first and then re-read the whole status, taking the answer as the
 * set at their request; a 5-second cache that no change dropped answered the snapshot from before
 * (a deleted project's row came back, a new one stayed missing, terminal counts went back).
 *
 * Real services on real files under the suite's sandboxed home (vitest.setup.ts): the REST
 * controller, dashboardService, projectService, the create/delete entry points and the socket
 * handler's own change funnels (no socket server — their emits fail quietly). The terminal
 * service, the runner hub and the MCP service are stubbed; the clock is pinned so the cache
 * never lapses on its own.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { Request, Response } from 'express';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DashboardProjectStatus } from '@hammoc/shared';

const terminals = vi.hoisted(() => new Map<string, number>());

vi.mock('../../handlers/websocket.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../handlers/websocket.js')>()),
  stopProjectConversations: vi.fn(async () => ({ stoppedTurns: 0, closedEngines: 0 })),
}));
vi.mock('../../services/ptyService.js', () => ({
  ptyService: {
    getSessionsByProject: (slug: string) => Array.from({ length: terminals.get(slug) ?? 0 }, (_, i) => ({ terminalId: `t${i}` })),
    closeProjectSessions: vi.fn(async (slug: string) => {
      const n = terminals.get(slug) ?? 0;
      terminals.delete(slug);
      return n;
    }),
  },
}));
vi.mock('../../services/scriptRunnerHubService.js', () => ({
  scriptRunnerHub: { liveRunCount: vi.fn(() => 0), deleteProjectRecords: vi.fn(() => true) },
}));
vi.mock('../../services/hammocMcpService.js', () => ({ hammocMcpService: { refreshToolVisibility: vi.fn() } }));

import { dashboardController } from '../dashboardController.js';
import { dashboardService } from '../../services/dashboardService.js';
import { projectService } from '../../services/projectService.js';
import { createProjectAndAnnounce, deleteProjectWithRecords } from '../../services/projectAdminService.js';
import { triggerDashboardStatusChange } from '../../handlers/websocket.js';
import { HAMMOC_DASHBOARD_STATUS_TOOL, registerDashboardStatusTool } from '../../services/hammocMcpOverviewTools.js';
import type { GradeGateDeps } from '../../services/hammocMcpGradeGate.js';
import { classifyHammocMcpTool, gradeOf, RUNNER_LAUNCH_TOOL_NAMES } from '../../utils/mcpToolPolicy.js';

const savedOverride = process.env.HAMMOC_HOME_OVERRIDE;
const dirs: string[] = [];
const spies: Array<{ mockRestore(): void }> = [];

async function newProject(prefix: string): Promise<{ dir: string; slug: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  const res = await projectService.createProject({ path: dir, methodology: 'none' });
  return { dir, slug: res.project.projectSlug };
}

/** The status the screen reads (REST), as the screen gets it. */
async function readStatus(): Promise<DashboardProjectStatus[]> {
  let body: { projects: DashboardProjectStatus[] } | undefined;
  const res = {
    json: (b: typeof body) => { body = b; },
    status: () => res,
  } as unknown as Response;
  await dashboardController.getStatus({ t: (k: string) => k } as unknown as Request, res);
  return body!.projects;
}
const rowOf = (rows: DashboardProjectStatus[], slug: string) => rows.find((r) => r.projectSlug === slug);

beforeAll(() => {
  process.env.HAMMOC_HOME_OVERRIDE = os.homedir();
});
afterAll(async () => {
  if (savedOverride === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = savedOverride;
});

let deleted: { slug: string };
let kept: { slug: string };

beforeEach(async () => {
  terminals.clear();
  deleted = await newProject('v11a-del-');
  kept = await newProject('v11a-keep-');
  // @ts-expect-error a fresh cache per test (private field)
  dashboardService.statusCache = null;
  spies.push(vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000));
});
afterEach(async () => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const slug of [deleted.slug, kept.slug]) await deleteProjectWithRecords(slug, false).catch(() => {});
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe('RU-09.1.2 verify11 new-A — a status read after a change is not the snapshot from before it', () => {
  it('a deleted project is gone from the very next read', async () => {
    terminals.set(deleted.slug, 1);
    expect(rowOf(await readStatus(), deleted.slug)).toMatchObject({ terminalCount: 1 });

    const res = await deleteProjectWithRecords(deleted.slug, false);
    expect(res).toMatchObject({ ok: true, closedTerminals: 1 });

    const after = await readStatus();
    expect(rowOf(after, deleted.slug)).toBeUndefined();
    expect(rowOf(after, kept.slug)).toBeDefined();
  });

  it('a registered project is in the very next read', async () => {
    await readStatus();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'v11a-new-'));
    dirs.push(dir);
    const created = await createProjectAndAnnounce({ path: dir, methodology: 'none' });
    expect(created.isExisting).toBe(false);

    expect(rowOf(await readStatus(), created.project.projectSlug)).toBeDefined();
    await deleteProjectWithRecords(created.project.projectSlug, false);
  });

  it("a row's change counts in the next read before its debounced broadcast went out", async () => {
    expect(rowOf(await readStatus(), kept.slug)).toMatchObject({ terminalCount: 0 });

    terminals.set(kept.slug, 1); // a terminal opened
    triggerDashboardStatusChange(kept.slug);
    expect(rowOf(await readStatus(), kept.slug)).toMatchObject({ terminalCount: 1 });

    terminals.delete(kept.slug); // and closed
    triggerDashboardStatusChange(kept.slug);
    expect(rowOf(await readStatus(), kept.slug)).toMatchObject({ terminalCount: 0 });
  });

  it('a read that a change overtook answers its request but is not kept for the next one', async () => {
    const scan = projectService.scanProjects.bind(projectService);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let first = true;
    spies.push(vi.spyOn(projectService, 'scanProjects').mockImplementation(async (...args) => {
      const list = await scan(...args);
      if (first) {
        first = false;
        await gate; // the read took its project list, then waits
      }
      return list;
    }));

    const overtaken = readStatus();
    await vi.waitFor(() => expect(first).toBe(false));
    expect(await deleteProjectWithRecords(deleted.slug, false)).toMatchObject({ ok: true });
    release();

    // Its request came before the delete — its answer may still hold the row…
    expect(rowOf(await overtaken, deleted.slug)).toBeDefined();
    // …but the read after the delete must not get it.
    expect(rowOf(await readStatus(), deleted.slug)).toBeUndefined();
  });

  it('with nothing changed, repeated reads still come from the cache', async () => {
    const scan = vi.spyOn(projectService, 'scanProjects');
    spies.push(scan);
    await readStatus();
    await readStatus();
    await readStatus();
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("hammoc_dashboard_status right after a delete doesn't list the deleted project", async () => {
    let handler: ((input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<{ structuredContent?: { projects: DashboardProjectStatus[] } }>) | undefined;
    const server = {
      registerTool: (name: string, _config: unknown, h: typeof handler) => { if (name === HAMMOC_DASHBOARD_STATUS_TOOL) handler = h; },
    } as unknown as McpServer;
    const gate: GradeGateDeps = {
      gradeOf,
      isReadTool: (name) => classifyHammocMcpTool(name) === 'read',
      isRunLaunchTool: (name) => RUNNER_LAUNCH_TOOL_NAMES.has(name),
      ceilingOf: () => ({ provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } }),
      runningTurnSessions: () => [],
      runningRunnerTrees: () => [],
      getSessionPermissionMode: () => 'bypassPermissions',
      takeRunLevelGrant: () => undefined,
    };
    registerDashboardStatusTool(server, undefined, gate); // the production service
    const call = async () => (await handler!({}, {})).structuredContent!.projects;

    expect(rowOf(await call(), deleted.slug)).toBeDefined();
    await deleteProjectWithRecords(deleted.slug, false);
    expect(rowOf(await call(), deleted.slug)).toBeUndefined();
  });
});
