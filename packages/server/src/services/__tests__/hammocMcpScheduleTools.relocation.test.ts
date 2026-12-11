/**
 * Story BS-35 (AC10): the MCP schedule tools turn the ledger's `relocating` refusal
 * (create and cancel) into a "project is being relocated" error, not a generic one.
 */
import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { PromptScheduleEntry } from '@hammoc/shared';
import { registerScheduleTools, HAMMOC_SCHEDULE_CANCEL_TOOL, HAMMOC_SCHEDULE_CREATE_TOOL, type ScheduleToolDeps } from '../hammocMcpScheduleTools.js';

type Handler = (args: unknown, extra: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

function capture(deps: ScheduleToolDeps): Map<string, Handler> {
  const tools = new Map<string, Handler>();
  registerScheduleTools({ registerTool: (name: string, _c: unknown, h: Handler) => tools.set(name, h) } as unknown as McpServer, deps);
  return tools;
}

const CTX = { authInfo: { extra: { hammoc: { sessionId: 'sess-1', projectSlug: 'proj', projectPath: '/abs/proj' } } } };
const BASE = 1_800_000_000_000;

function deps(over: Partial<ScheduleToolDeps['schedule']> = {}): ScheduleToolDeps {
  const entry: PromptScheduleEntry = {
    id: 'e1',
    prompt: 'p',
    target: { kind: 'new-session', projectSlug: 'proj', workingDirectory: '/abs/proj' },
    recurrence: { kind: 'once', at: BASE },
    nextFireAt: BASE,
    permissionMode: 'default',
    origin: 'mcp',
    status: 'active',
    createdAt: BASE - 1,
    timezone: 'UTC',
    createdBySessionId: 'sess-1',
  };
  return {
    schedule: {
      create: vi.fn(async () => ({ ok: false as const, kind: 'relocating' as const })),
      list: vi.fn(async () => ({ entries: [entry], maxActiveEntries: 20 })),
      cancel: vi.fn(async () => ({ ok: false as const, kind: 'relocating' as const })),
      ...over,
    },
    getSessionPermissionMode: vi.fn(() => 'default' as const),
    getSessionCodexPolicyCap: vi.fn(() => ({ approvalPolicy: 'untrusted' as const, sandboxPolicy: 'read-only' as const })),
    isSessionStreamingInProject: vi.fn(() => false),
    sessionExists: vi.fn(async () => false),
    resolveProjectBySlug: vi.fn(async () => null),
  };
}

describe('MCP schedule tools × relocation', () => {
  it('create: a relocating refusal is reported as such', async () => {
    const tools = capture(deps());
    const res = await tools.get(HAMMOC_SCHEDULE_CREATE_TOOL)!({ prompt: 'x', recurrence: { kind: 'once', at: Date.now() + 60_000 } }, CTX);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/being relocated/);
  });

  it('cancel: a relocating refusal is reported as such (not "no longer active")', async () => {
    const tools = capture(deps());
    const res = await tools.get(HAMMOC_SCHEDULE_CANCEL_TOOL)!({ id: 'e1' }, CTX);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/being relocated/);
    expect(res.content[0].text).not.toMatch(/no longer active/);
  });
});
