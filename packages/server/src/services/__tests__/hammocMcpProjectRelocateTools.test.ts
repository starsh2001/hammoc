/**
 * Story BS-35 (AC25): hammoc_project_relocate — dry run, apply with a bounded wait (and
 * `inProgress` past it), status by relocationId, undo by journal id, refusals as errors.
 */
import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RelocationPlanView } from '@hammoc/shared';
import { HAMMOC_PROJECT_RELOCATE_TOOL, PROJECT_RELOCATE_WAIT_MS, registerProjectRelocateTools, type ProjectRelocateToolDeps } from '../hammocMcpProjectRelocateTools.js';
import { PROJECT_ASK_LIMITS } from '../hammocMcpProjectAskTools.js';

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean }>;

function capture(service: Record<string, unknown>, waitMs = 50): { handler: Handler; config: { description: string; annotations: Record<string, unknown> } } {
  let handler!: Handler;
  let config!: { description: string; annotations: Record<string, unknown> };
  const server = {
    registerTool: (name: string, c: typeof config, h: Handler) => {
      expect(name).toBe(HAMMOC_PROJECT_RELOCATE_TOOL);
      config = c;
      handler = h;
    },
  } as unknown as McpServer;
  registerProjectRelocateTools(server, { service: async () => service as unknown as Awaited<ReturnType<ProjectRelocateToolDeps['service']>>, waitMs });
  return { handler, config };
}

const view: RelocationPlanView = {
  fromPath: 'D:\\a',
  toPath: 'D:\\b',
  fromSlug: 'D--a',
  toSlug: 'D--b',
  merge: false,
  caseOnly: false,
  providers: [{ provider: 'claude', files: 2, replacements: 5, summary: '1 project folder(s)' }],
  notes: [{ code: 'DOCS_MENTION_OLD_PATH', level: 'info', provider: 'project', message: 'README.md mentions the old path 1 time(s)' }],
  blockers: [],
  backupBytes: 2048,
  canApply: true,
  needsConfirmation: false,
  residentEngines: 0,
  residentEnginesEndBackgroundWork: false,
};

const done = {
  relocationId: 'r1',
  kind: 'apply',
  status: 'succeeded',
  result: { relocationId: 'r1', kind: 'apply', fromSlug: 'D--a', toSlug: 'D--b', fromPath: 'D:\\a', toPath: 'D:\\b', journalId: 'j1', backupBytes: 2048, warnings: [] },
};

describe('hammoc_project_relocate', () => {
  it('waits as long as hammoc_project_ask (the restated bound stays in sync)', () => {
    expect(PROJECT_RELOCATE_WAIT_MS).toBe(PROJECT_ASK_LIMITS.timeoutMs);
  });

  it('documents that the calling session\'s own project is refused', () => {
    const { config } = capture({});
    expect(config.description).toMatch(/calling session's own project cannot be moved/);
    expect(config.annotations).toMatchObject({ readOnlyHint: false });
  });

  it('dry run by default', async () => {
    const service = { plan: vi.fn(async () => ({ plan: view })), apply: vi.fn() };
    const { handler } = capture(service);
    const res = await handler({ projectSlug: 'D--a', to: 'D:\\b' });
    expect(service.apply).not.toHaveBeenCalled();
    expect(res.content[0].text).toMatch(/Dry run/);
    expect(res.content[0].text).toMatch(/claude: 2 change\(s\), 5 replacement\(s\)/);
    expect(res.structuredContent).toMatchObject({ canApply: true, toSlug: 'D--b', backupBytes: 2048 });
  });

  it('apply waits and reports the new slug and the journal', async () => {
    const service = { apply: vi.fn(async () => ({ started: true, relocationId: 'r1' })), waitFor: vi.fn(async () => done) };
    const { handler } = capture(service);
    const res = await handler({ projectSlug: 'D--a', to: 'D:\\b', apply: true, confirmRecentWrites: true });
    expect(service.apply).toHaveBeenCalledWith('D--a', { to: 'D:\\b', confirmRecentWrites: true });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({ toSlug: 'D--b', journalId: 'j1', backupBytes: 2048 });
  });

  it('a move longer than the wait returns inProgress; relocationId reads it later', async () => {
    const running = { relocationId: 'r1', kind: 'apply', status: 'running' };
    const service = {
      apply: vi.fn(async () => ({ started: true, relocationId: 'r1' })),
      waitFor: vi.fn(async () => running),
      status: vi.fn(() => done),
    };
    const { handler } = capture(service);
    expect((await handler({ projectSlug: 'D--a', to: 'D:\\b', apply: true })).structuredContent).toEqual({ message: expect.any(String), inProgress: true, relocationId: 'r1' });
    expect((await handler({ projectSlug: 'D--a', relocationId: 'r1' })).structuredContent).toMatchObject({ journalId: 'j1' });
  });

  it('the wait cap counts the pre-response stages too', async () => {
    const service = {
      apply: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 120));
        return { started: true, relocationId: 'r1' };
      }),
      waitFor: vi.fn(async () => ({ relocationId: 'r1', kind: 'apply', status: 'running' })),
    };
    const { handler } = capture(service, 200);
    await handler({ projectSlug: 'D--a', to: 'D:\b', apply: true });
    const left = service.waitFor.mock.calls[0][1] as number;
    expect(left).toBeLessThanOrEqual(200 - 100);
    expect(left).toBeGreaterThanOrEqual(0);
  });

  it('refusals and failures are errors with their reason', async () => {
    const service = {
      apply: vi.fn(async () => ({ started: false, rejected: 'blocked', details: { blockers: [{ reason: 'active-turns', count: 1 }] } })),
      undo: vi.fn(async () => ({ started: true, relocationId: 'r2' })),
      waitFor: vi.fn(async () => ({ relocationId: 'r2', kind: 'undo', status: 'failed', failure: { code: 'BOTH_PATHS_EXIST', message: 'both', rollbackIncomplete: true, journalId: 'j1' } })),
    };
    const { handler } = capture(service);
    const refused = await handler({ projectSlug: 'D--a', to: 'D:\\b', apply: true });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/active-turns \(1\)/);
    const failed = await handler({ projectSlug: 'D--a', undoJournalId: 'j1' });
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toMatch(/BOTH_PATHS_EXIST[\s\S]*undoJournalId: j1/);
    expect((await handler({ projectSlug: 'D--a' })).isError).toBe(true); // no `to`
  });

  it('words each refusal code with why and what to do next (Story 64.1 AC 7)', async () => {
    const service = {
      plan: vi.fn(async () => ({ rejected: 'self-protected', details: { path: 'D:\\a\\hammoc' } })),
      undo: vi.fn(async () => ({ started: false, rejected: 'not-undoable' })),
      status: vi.fn(() => undefined),
    };
    const { handler } = capture(service);
    const guarded = await handler({ projectSlug: 'D--a', to: 'D:\\b' });
    expect(guarded.isError).toBe(true);
    expect(guarded.content[0].text).toMatch(/^Refused: self-protected — .*cannot be moved from Hammoc; tell the person/);
    const spent = await handler({ projectSlug: 'D--a', undoJournalId: 'j1' });
    expect(spent.content[0].text).toMatch(/^Refused: not-undoable — .*make a new move to the old folder/);
    const unknown = await handler({ projectSlug: 'D--a', relocationId: 'gone' });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toMatch(/hammoc_project_list/);
  });
});
