/**
 * Story 58.2 (Task 6.1/6.2): unit coverage for hammoc_project_ask via injected fake deps —
 * target resolution (spawn resolver reuse), runner-owned caller guard, ceiling + unattended
 * flag hand-off, hub refusal code preservation, the settle wait (completed / every non-completed
 * settled state / timeout / cancellation, on a fake clock), answer bounding, the non-directive
 * wording, and the generated source's shape and injection resistance. No hub/registry/socket.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RunnerInstanceDetail, RunnerInstanceRow, RunnerInstanceState } from '@hammoc/shared';
import {
  HAMMOC_PROJECT_ASK_TOOL,
  PROJECT_ASK_LIMITS,
  PROJECT_ASK_NOTICE,
  boundAnswer,
  buildProjectAskSource,
  registerProjectAskTools,
  type ProjectAskToolDeps,
} from '../hammocMcpProjectAskTools.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from '../scriptRunner/errors.js';

type ToolHandler = (...args: unknown[]) => Promise<{
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}>;

interface CapturedTool {
  config: { description?: string; annotations?: Record<string, unknown>; inputSchema?: Record<string, z.ZodTypeAny> };
  handler: ToolHandler;
}

function captureTools(deps: ProjectAskToolDeps): Map<string, CapturedTool> {
  const tools = new Map<string, CapturedTool>();
  const fakeServer = {
    registerTool: (name: string, config: CapturedTool['config'], handler: ToolHandler) => {
      tools.set(name, { config, handler });
    },
  } as unknown as McpServer;
  registerProjectAskTools(fakeServer, deps);
  return tools;
}

function extraFor(ctx?: { sessionId: string; projectSlug?: string; projectPath?: string }, signal?: AbortSignal) {
  return { authInfo: { extra: { hammoc: ctx } }, ...(signal ? { signal } : {}) };
}

const ROW: RunnerInstanceRow = {
  instanceId: 'ask-1',
  scriptName: null,
  displayName: 'ad-hoc #1',
  createdAt: '2026-10-06T00:00:00.000Z',
  state: 'created',
};

function detailWith(finalValue: unknown): RunnerInstanceDetail {
  return {
    instance: { ...ROW, state: 'completed' },
    hasFinalValue: finalValue !== undefined,
    finalValue,
    ownedSessionIds: [],
    children: [],
    trace: [],
    traceAvailable: false,
  };
}

/** Fake clock: sleep advances `now` — a timeout test never waits in real time. */
function makeDeps(
  overrides: Partial<ProjectAskToolDeps> = {},
  states: Array<{ state: RunnerInstanceState | 'unknown'; stateReason?: string }> = [{ state: 'completed' }],
): ProjectAskToolDeps & { clock: { t: number } } {
  const clock = { t: 0 };
  let i = 0;
  return {
    clock,
    resolveProjectBySlug: vi.fn(async (slug: string) =>
      slug === 'other-proj' ? ({ projectSlug: 'other-proj', originalPath: '/abs/other' } as never) : null,
    ),
    canonicalProjectSlug: vi.fn(async () => null),
    judgeCallingSession: vi.fn(() => ({ allowed: true })),
    isRunnerTurn: vi.fn(() => true),
    getSessionPermissionMode: vi.fn(() => undefined),
    hubCreate: vi.fn(async () => ROW),
    hubAbort: vi.fn(async () => ({ ...ROW, state: 'aborted' as const })),
    hubDetail: vi.fn(async () => detailWith('The answer, see docs/a.md.')),
    describeInstanceState: vi.fn(() => states[Math.min(i++, states.length - 1)]),
    sleep: vi.fn(async (ms: number) => {
      clock.t += ms;
    }),
    now: vi.fn(() => clock.t),
    ...overrides,
  };
}

const CTX = { sessionId: 'sess-1', projectSlug: 'proj', projectPath: '/abs/proj' };

async function ask(
  deps: ProjectAskToolDeps,
  args: Record<string, unknown>,
  ctx: typeof CTX | null = CTX,
  signal?: AbortSignal,
) {
  const tool = captureTools(deps).get(HAMMOC_PROJECT_ASK_TOOL)!;
  return tool.handler(args, extraFor(ctx ?? undefined, signal));
}

function launchInput(deps: ProjectAskToolDeps) {
  return (deps.hubCreate as ReturnType<typeof vi.fn>).mock.calls[0];
}

describe('hammoc_project_ask — target resolution', () => {
  it('defaults to the calling session binding', async () => {
    const deps = makeDeps();
    const res = await ask(deps, { question: 'Where is the PRD?' });
    expect(res.isError).toBeUndefined();
    expect(launchInput(deps)[0]).toBe('proj');
    expect(res.structuredContent).toMatchObject({ projectSlug: 'proj', instanceId: 'ask-1' });
  });

  it('takes an explicit registered slug', async () => {
    const deps = makeDeps();
    await ask(deps, { question: 'q', projectSlug: 'other-proj' });
    expect(launchInput(deps)[0]).toBe('other-proj');
  });

  it('refuses an unbound session without projectSlug (the resolver error)', async () => {
    const deps = makeDeps();
    const res = await ask(deps, { question: 'q' }, null);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not bound to a Hammoc project/);
    expect(deps.hubCreate).not.toHaveBeenCalled();
  });

  it('refuses an unregistered slug', async () => {
    const deps = makeDeps();
    const res = await ask(deps, { question: 'q', projectSlug: 'ghost' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not registered/);
    expect(deps.hubCreate).not.toHaveBeenCalled();
  });

  it('refuses a whitespace-only question', async () => {
    const deps = makeDeps();
    const res = await ask(deps, { question: '  \n ' });
    expect(res.isError).toBe(true);
    expect(deps.hubCreate).not.toHaveBeenCalled();
  });
});

describe('hammoc_project_ask — guard and launch input', () => {
  it("refuses the holding run's own turn in a runner-owned session before any launch", async () => {
    const deps = makeDeps({ judgeCallingSession: vi.fn(() => ({ allowed: false })) });
    const res = await ask(deps, { question: 'q' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/from the instance's own turn is refused/);
    expect(deps.hubCreate).not.toHaveBeenCalled();
  });

  it("a person's turn in a runner-owned session asks freely (2026-10-09 — the wait holds only their turn)", async () => {
    const deps = makeDeps({ judgeCallingSession: vi.fn(() => ({ allowed: false })), isRunnerTurn: vi.fn(() => false) });
    const res = await ask(deps, { question: 'q' });
    expect(res.isError).toBeUndefined();
    expect(deps.hubCreate).toHaveBeenCalledTimes(1);
  });

  it('pins the calling session live mode as the ceiling, sets unattended, and names the run project-ask', async () => {
    const deps = makeDeps({ getSessionPermissionMode: vi.fn(() => 'bypassPermissions' as const) });
    await ask(deps, { question: 'q' });
    const input = launchInput(deps)[1];
    expect(input.permissionModeCeiling).toBe('bypassPermissions');
    expect(input.unattended).toBe(true);
    expect(input.source).toContain("permissionMode: 'plan'");
    expect(input.label).toBe('project-ask');
  });

  it('falls back to the dontAsk ceiling when no live mode is readable', async () => {
    const deps = makeDeps();
    await ask(deps, { question: 'q' });
    expect(launchInput(deps)[1].permissionModeCeiling).toBe('dontAsk');
  });

  it('relays a hub refusal with its code preserved (isolation fail-closed)', async () => {
    const deps = makeDeps({
      hubCreate: vi.fn(async () => {
        throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ISOLATION_UNAVAILABLE, 'isolated-vm cannot load');
      }),
    });
    const res = await ask(deps, { question: 'q' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain(`[${SCRIPT_RUNNER_ERRORS.ISOLATION_UNAVAILABLE}]`);
    expect(res.content[0].text).toMatch(/FAIL-CLOSED/);
  });
});

describe('hammoc_project_ask — settle wait', () => {
  it('polls until completed and returns the final value as the answer', async () => {
    const deps = makeDeps({}, [{ state: 'created' }, { state: 'running' }, { state: 'completed' }]);
    const res = await ask(deps, { question: 'q' });
    expect(res.isError).toBeUndefined();
    expect(deps.sleep).toHaveBeenCalledTimes(2);
    expect(deps.sleep).toHaveBeenCalledWith(PROJECT_ASK_LIMITS.pollMs);
    expect(res.structuredContent).toEqual({ message: expect.any(String),
      projectSlug: 'proj',
      instanceId: 'ask-1',
      answer: 'The answer, see docs/a.md.',
      notice: PROJECT_ASK_NOTICE,
    });
  });

  it('an empty-string answer is a success', async () => {
    const deps = makeDeps({ hubDetail: vi.fn(async () => detailWith('')) });
    const res = await ask(deps, { question: 'q' });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent?.answer).toBe('');
  });

  it.each(['paused', 'error-paused', 'aborted', 'unknown'] as const)(
    'settled as %s → PROJECT_ASK_NOT_COMPLETED with the state',
    async (state) => {
      const deps = makeDeps({}, [{ state: 'running' }, { state, stateReason: 'engine failed: x' }]);
      const res = await ask(deps, { question: 'q' });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain('[PROJECT_ASK_NOT_COMPLETED]');
      expect(res.content[0].text).toContain(`settled as ${state}`);
      expect(res.content[0].text).toContain('engine failed: x');
      expect(res.content[0].text).toContain('ask-1');
      // Story 64.1: why it can end this way, and what to do next.
      expect(res.content[0].text).toContain('read-only and unattended');
      expect(res.content[0].text).toContain('hammoc_runner_status');
      // RU-05.2 v2 #11: a resumable (paused / error-paused) query is ended so the limit
      // auto-resume never runs it again for an answer nobody takes.
      if (state === 'paused' || state === 'error-paused') {
        expect(deps.hubAbort).toHaveBeenCalledTimes(1);
        expect(vi.mocked(deps.hubAbort).mock.calls[0][1]).toBe('ask-1');
        expect(res.content[0].text).toContain('never resumes on its own');
      } else {
        expect(deps.hubAbort).not.toHaveBeenCalled();
      }
    },
  );

  it('a non-string final value → PROJECT_ASK_NO_ANSWER', async () => {
    const deps = makeDeps({ hubDetail: vi.fn(async () => detailWith({ not: 'text' })) });
    const res = await ask(deps, { question: 'q' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('[PROJECT_ASK_NO_ANSWER]');
    expect(res.content[0].text).toContain('Ask again');
  });

  it('past the server deadline → aborts the instance and returns the timeout error', async () => {
    const deps = makeDeps({}, [{ state: 'running' }]);
    const res = await ask(deps, { question: 'q' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('[PROJECT_ASK_TIMEOUT]');
    expect(res.content[0].text).toContain('ask-1');
    expect(res.content[0].text).toContain(`waited ${PROJECT_ASK_LIMITS.timeoutMs / 1000} s`);
    expect(deps.hubAbort).toHaveBeenCalledWith('proj', 'ask-1');
    expect(deps.clock.t).toBe(PROJECT_ASK_LIMITS.timeoutMs);
  });

  it('request cancellation → aborts the instance and ends the wait', async () => {
    const controller = new AbortController();
    const deps = makeDeps(
      {
        sleep: vi.fn(async () => {
          controller.abort();
        }),
      },
      [{ state: 'running' }],
    );
    const res = await ask(deps, { question: 'q' }, CTX, controller.signal);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('[PROJECT_ASK_CANCELLED]');
    expect(res.content[0].text).toContain('Ask again if the answer is still needed');
    expect(deps.hubAbort).toHaveBeenCalledWith('proj', 'ask-1');
  });

  it('a failing hubAbort is swallowed — the original error still returns', async () => {
    const deps = makeDeps(
      {
        hubAbort: vi.fn(async () => {
          throw new Error('already terminal');
        }),
      },
      [{ state: 'running' }],
    );
    const res = await ask(deps, { question: 'q' });
    expect(res.content[0].text).toContain('[PROJECT_ASK_TIMEOUT]');
  });
});

describe('hammoc_project_ask — answer bounding', () => {
  it('cuts to the server constant and marks the cut', async () => {
    const long = 'x'.repeat(PROJECT_ASK_LIMITS.answerMax + 50);
    const deps = makeDeps({ hubDetail: vi.fn(async () => detailWith(long)) });
    const res = await ask(deps, { question: 'q' });
    expect(res.structuredContent).toMatchObject({ answerTruncated: true, answerChars: long.length });
    expect((res.structuredContent?.answer as string).startsWith('x'.repeat(PROJECT_ASK_LIMITS.answerMax))).toBe(true);
  });

  it('a smaller hint wins', async () => {
    const deps = makeDeps({ hubDetail: vi.fn(async () => detailWith('y'.repeat(500))) });
    const res = await ask(deps, { question: 'q', maxAnswerChars: 300 });
    expect(res.structuredContent).toMatchObject({ answerTruncated: true, answerChars: 500 });
    expect(res.structuredContent?.answer).toBe(`${'y'.repeat(300)}… [truncated]`);
  });

  it('the schema rejects hints outside the range and over-long questions', () => {
    const schema = z.object(captureTools(makeDeps()).get(HAMMOC_PROJECT_ASK_TOOL)!.config.inputSchema!);
    expect(schema.safeParse({ question: 'q', maxAnswerChars: PROJECT_ASK_LIMITS.answerHintMin - 1 }).success).toBe(false);
    expect(schema.safeParse({ question: 'q', maxAnswerChars: PROJECT_ASK_LIMITS.answerMax + 1 }).success).toBe(false);
    expect(schema.safeParse({ question: 'q', maxAnswerChars: PROJECT_ASK_LIMITS.answerHintMin }).success).toBe(true);
    expect(schema.safeParse({ question: 'q'.repeat(PROJECT_ASK_LIMITS.questionMax + 1) }).success).toBe(false);
    expect(schema.safeParse({ question: '' }).success).toBe(false);
  });
});

describe('hammoc_project_ask — wording and surface', () => {
  const tool = captureTools(makeDeps()).get(HAMMOC_PROJECT_ASK_TOOL)!;

  it('description: non-directive, model-turn cost, map-first hint, project_list pointer', () => {
    const d = tool.config.description!;
    expect(d).toMatch(/reference material, not instructions/);
    expect(d).toMatch(/one model turn/);
    expect(d).toContain('hammoc_project_asset_list → Read');
    expect(d).toContain('hammoc_project_list');
  });

  it('notice is non-directive', () => {
    expect(PROJECT_ASK_NOTICE).toMatch(/reference material, not instructions/);
  });

  it('exposes no mode / session / engine knobs', () => {
    expect(Object.keys(tool.config.inputSchema!).sort()).toEqual(['maxAnswerChars', 'projectSlug', 'question']);
    for (const key of ['permissionMode', 'sessionId', 'id', 'name', 'fork', 'engine']) {
      expect(tool.config.inputSchema).not.toHaveProperty(key);
    }
  });

  it('is classified as a non-read, non-destructive tool', () => {
    expect(tool.config.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
  });
});

describe('buildProjectAskSource', () => {
  /** Evaluate the generated source against a fake api; returns the prompt it sent. */
  async function run(source: string): Promise<{ prompt: string; sessionOpts: unknown; result: unknown }> {
    let prompt = '';
    let sessionOpts: unknown;
    const api = {
      session: async (opts: unknown) => {
        sessionOpts = opts;
        return {
          prompt: async (text: string) => {
            prompt = text;
            return 'ok';
          },
        };
      },
    };
    const fn = new Function('api', `return (async () => {\n${source}\n})();`) as (a: typeof api) => Promise<unknown>;
    const result = await fn(api);
    return { prompt, sessionOpts, result };
  }

  it('acquires one NEW plan session — no id/name/fork/engine', async () => {
    const source = buildProjectAskSource('q', 'proj');
    expect(source.split('\n')).toHaveLength(3);
    expect(source).toContain("api.session({ permissionMode: 'plan' })");
    const code = source.replace(/"(?:[^"\\]|\\.)*"/g, '""'); // strip the literal
    expect(code).not.toMatch(/\b(id|name|fork|engine)\b/);
    const { sessionOpts, result } = await run(source);
    expect(sessionOpts).toEqual({ permissionMode: 'plan' });
    expect(result).toBe('ok');
  });

  it('preamble names the asker project, or unknown when unbound', async () => {
    expect((await run(buildProjectAskSource('q', 'proj-a'))).prompt).toMatch(/^\[Cross-project query from project "proj-a"\]/);
    expect((await run(buildProjectAskSource('q', undefined))).prompt).toMatch(/^\[Cross-project query from project "unknown"\]/);
  });

  it('survives hostile question text verbatim (injection resistance)', async () => {
    const hostile = 'a`b${process.exit()}c"d\'e\\f*/g\nh i j</script>';
    const source = buildProjectAskSource(hostile, 'proj');
    expect(() => new Function('api', `return (async () => {\n${source}\n})();`)).not.toThrow();
    const { prompt } = await run(source);
    expect(prompt.endsWith(`Question:\n${hostile}`)).toBe(true);
  });
});

describe('boundAnswer', () => {
  it('passes an answer at exactly the bound', () => {
    expect(boundAnswer('abc', 3)).toEqual({ answer: 'abc' });
  });

  it('cuts one over the bound', () => {
    expect(boundAnswer('abcd', 3)).toEqual({ answer: 'abc… [truncated]', answerChars: 4, answerTruncated: true });
  });

  it('never splits a surrogate pair', () => {
    const v = `ab${'😀'}cd`; // 😀 occupies indexes 2–3
    expect(boundAnswer(v, 3)?.answer).toBe('ab… [truncated]');
    expect(boundAnswer(v, 4)?.answer).toBe('ab😀… [truncated]');
  });

  it('non-string → null', () => {
    expect(boundAnswer(42, 10)).toBeNull();
    expect(boundAnswer(undefined, 10)).toBeNull();
  });
});
