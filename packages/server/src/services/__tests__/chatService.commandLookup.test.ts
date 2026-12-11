/**
 * Story BS-19 (Task 1) — the engine command-roster lookup and its cache.
 *
 * The palette refetches on mount, on project switch, on mobile resume, on workbench
 * edits, AND on every keystroke while a slash is being typed (no debounce). Each of
 * those is a REST round trip with no cache of its own, so without the cache here a
 * user typing `/security-review` would start one engine per character.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { lookupEngineCommands, clearEngineCommandCache } from '../chatService.js';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(),
}));

// RU-02 v2 #7: every SDK query() names the bundled engine — a fixed path makes that observable.
vi.mock('../../utils/bundledBinaryModelSupport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/bundledBinaryModelSupport.js')>()),
  resolveBundledBinaryPath: () => '/bundled/claude',
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: vi.fn().mockReturnValue({
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn(),
  }),
}));

type Roster = Array<{ name: string; description: string; argumentHint: string; aliases?: string[] }>;

/** A fake Query: an immediately-finished message stream plus a controllable answer. */
function fakeQuery(answer: () => Promise<Roster>) {
  return {
    async *[Symbol.asyncIterator]() { /* the real stream yields nothing for this lookup */ },
    supportedCommands: vi.fn(answer),
  };
}

const roster = (...names: string[]): Roster =>
  names.map((name) => ({ name, description: `${name} description`, argumentHint: '' }));

describe('Story BS-19: engine command roster lookup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearEngineCommandCache();
  });

  it("Story 62.2: readies the project's context-builder entry before the lookup engine loads it", async () => {
    const { contextBuilderService } = await import('../contextBuilderService.js');
    const prepare = vi.spyOn(contextBuilderService, 'prepareProject').mockResolvedValue();
    vi.mocked(query).mockImplementation(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      () => fakeQuery(async () => roster('simplify')) as any,
    );
    await lookupEngineCommands('/proj-62-2');
    expect(prepare).toHaveBeenCalledWith('/proj-62-2');
    expect(vi.mocked(query).mock.calls[0][0].options?.pathToClaudeCodeExecutable).toBe('/bundled/claude');
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(query).mock.invocationCallOrder[0]);
    prepare.mockRestore();
  });

  it('returns the roster and reuses it for the next call in the same project', async () => {
    vi.mocked(query).mockImplementation(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      () => fakeQuery(async () => roster('security-review', 'simplify')) as any,
    );

    const first = await lookupEngineCommands('/proj');
    const second = await lookupEngineCommands('/proj');

    expect(first?.map((c) => c.name)).toEqual(['security-review', 'simplify']);
    expect(second).toEqual(first);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('coalesces calls that overlap an in-flight lookup into one engine start', async () => {
    let release!: (r: Roster) => void;
    const pending = new Promise<Roster>((resolve) => { release = resolve; });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(query).mockImplementation(() => fakeQuery(() => pending) as any);

    // Caching the RESULT is not enough: for the seconds the lookup takes, the cache
    // is empty and every arriving request would start its own engine. Typing a slash
    // fires a request per character, so that window is the normal path.
    const inFlight = [
      lookupEngineCommands('/proj'),
      lookupEngineCommands('/proj'),
      lookupEngineCommands('/proj'),
    ];
    await new Promise((r) => setTimeout(r, 10));
    release(roster('compact'));
    const results = await Promise.all(inFlight);

    expect(query).toHaveBeenCalledTimes(1);
    for (const r of results) expect(r?.map((c) => c.name)).toEqual(['compact']);
  });

  it('never throws — a failed lookup answers null and is NOT cached', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(query).mockImplementationOnce(() => fakeQuery(async () => { throw new Error('not authenticated'); }) as any);
    expect(await lookupEngineCommands('/proj')).toBeNull();

    // Authentication coming back has to take effect immediately, which is why a
    // failure is evicted instead of remembered.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(query).mockImplementationOnce(() => fakeQuery(async () => roster('compact')) as any);
    expect((await lookupEngineCommands('/proj'))?.map((c) => c.name)).toEqual(['compact']);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('treats "succeeded with an empty roster" as a failure', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(query).mockImplementation(() => fakeQuery(async () => []) as any);

    // The roster decides what the palette contains. Accepting an empty success would
    // empty the palette outright WITHOUT opening the disk fallback — and the
    // rejection-stub fallback test would stay green the whole time.
    expect(await lookupEngineCommands('/proj')).toBeNull();
  });

  // SR-C v2 #11: a command created or a skill switched off changes what the roster is
  // built from — the palette must not keep the old roster for the rest of the TTL.
  it('does not reuse a roster built from other inputs', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(query).mockImplementationOnce(() => fakeQuery(async () => roster('compact')) as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(query).mockImplementationOnce(() => fakeQuery(async () => roster('compact', 'deploy')) as any);

    await lookupEngineCommands('/proj', 'inputs-1');
    expect(await lookupEngineCommands('/proj', 'inputs-1')).toEqual(roster('compact'));
    const after = await lookupEngineCommands('/proj', 'inputs-2');

    expect(after?.map((c) => c.name)).toEqual(['compact', 'deploy']);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('caches per project path', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(query).mockImplementation(() => fakeQuery(async () => roster('compact')) as any);

    await lookupEngineCommands('/proj-a');
    await lookupEngineCommands('/proj-b');
    await lookupEngineCommands('/proj-a');

    expect(query).toHaveBeenCalledTimes(2);
  });

  it('opens the lookup with the minimal option set (no hooks, no MCP, no model)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(query).mockImplementation(() => fakeQuery(async () => roster('compact')) as any);
    await lookupEngineCommands('/proj');

    const options = vi.mocked(query).mock.calls[0][0].options!;
    // Setting sources MUST match the conversation path — that is what makes the
    // user's skills, plugins and project commands appear, and what carries the
    // skill off-switch.
    expect(options.settingSources).toEqual(['user', 'project', 'local']);
    expect(options.cwd).toBe('/proj');
    // Reusing the conversation option builder would spawn an MCP server and fire
    // Hammoc's own hook bridge on every palette refresh.
    expect(options.hooks).toBeUndefined();
    expect(options.mcpServers).toBeUndefined();
    expect(options.systemPrompt).toBeUndefined();
    expect(options.model).toBeUndefined();
    expect(options.includePartialMessages).toBeUndefined();
  });
});
