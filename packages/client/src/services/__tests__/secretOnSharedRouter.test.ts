/**
 * Story 30.7 (Task B.3): tests for the secret-on-shared router.
 *
 * Three concerns:
 *   1. `getActionLabelKey` returns the correct i18n key per domain.
 *   2. `routeToLocal` dispatches to the right API per domain.
 *   3. The pre-flight share-scope check surfaces `gitignorePatternMissing`
 *      when the would-be local sibling is still classified as `shared`, and
 *      the API failure path surfaces `apiError`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../api/client', async () => {
  const actual = await vi.importActual<typeof import('../api/client')>('../api/client');
  return {
    ...actual,
    api: {
      get: vi.fn(),
      put: vi.fn(),
      post: vi.fn(),
      delete: vi.fn(),
      patch: vi.fn(),
    },
  };
});

vi.mock('../api/harnessShareScopeApi', () => ({
  fetchShareScope: vi.fn(),
}));

vi.mock('../api/harnessMcpsApi', () => ({
  updateMcp: vi.fn(),
}));

import { api, ApiError } from '../api/client';
import { fetchShareScope } from '../api/harnessShareScopeApi';
import { updateMcp } from '../api/harnessMcpsApi';
import { describeEnvRefFailure, describeSiblingNotIgnorable, getActionLabelKey, routeToLocal } from '../secretOnSharedRouter';

beforeEach(() => {
  vi.clearAllMocks();
  // Default: the sibling is gitignored (verdict 'local') so routing proceeds.
  vi.mocked(fetchShareScope).mockResolvedValue({
    mode: 'A',
    cards: { '.mcp.local.json': 'local', '.claude/settings.local.json': 'local' },
  });
});

describe('getActionLabelKey', () => {
  it('returns routeToLocalMcp for the mcp domain', () => {
    expect(getActionLabelKey('mcp')).toBe('harness.tools.secretOnShared.action.routeToLocalMcp');
  });
  it('returns routeToLocalHook for the hook domain', () => {
    expect(getActionLabelKey('hook')).toBe('harness.tools.secretOnShared.action.routeToLocalHook');
  });
  it('returns replaceWithEnvRefCommand for the command domain', () => {
    expect(getActionLabelKey('command')).toBe(
      'harness.tools.secretOnShared.action.replaceWithEnvRefCommand',
    );
  });
  it('returns replaceWithEnvRefAgent for the agent domain', () => {
    expect(getActionLabelKey('agent')).toBe(
      'harness.tools.secretOnShared.action.replaceWithEnvRefAgent',
    );
  });
});

describe('routeToLocal', () => {
  // RU-10.1.2 verify3 #7: the local scope is the engine's ~/.claude.json — outside the project, nothing to pre-check.
  it('mcp: calls updateMcp with {scope:"local"} without a share-scope pre-check', async () => {
    vi.mocked(updateMcp).mockResolvedValue({ success: true, mtime: 't' } as never);
    const result = await routeToLocal({
      domain: 'mcp',
      projectSlug: 'slug',
      card: { name: 'context7' },
      payload: { mcpConfig: { command: 'node' } },
    });
    expect(result).toEqual({ ok: true });
    expect(fetchShareScope).not.toHaveBeenCalled();
    expect(updateMcp).toHaveBeenCalledWith(
      'context7',
      { scope: 'project', projectSlug: 'slug' },
      expect.objectContaining({ scope: 'local', config: { command: 'node' } }),
    );
  });

  it('hook: pre-checks share-scope, then PUTs the {scope:"local"} body branch', async () => {
    vi.mocked(api.put).mockResolvedValue({ success: true });
    const result = await routeToLocal({
      domain: 'hook',
      projectSlug: 'slug',
      card: { hookEvent: 'PreToolUse', hookGroupIndex: 0, hookIndex: 0, matcher: 'Bash' },
      payload: { hookConfig: { type: 'command', command: 'echo' } },
    });
    expect(result).toEqual({ ok: true });
    expect(fetchShareScope).toHaveBeenCalledWith('slug', ['.claude/settings.local.json']);
    expect(api.put).toHaveBeenCalledWith(
      expect.stringContaining('/harness/hooks/PreToolUse/0/0?scope=project&projectSlug=slug'),
      expect.objectContaining({ scope: 'local', config: { type: 'command', command: 'echo' } }),
    );
  });

  // RU-10.1.2 v2 #5: the server keeps the edited hook's fields outside the form only if it knows which hook it is.
  it('hook: addresses the edited card (position + backup), and a raw save sends the typed JSON as is', async () => {
    vi.mocked(api.put).mockResolvedValue({ success: true });
    await routeToLocal({
      domain: 'hook',
      projectSlug: 'slug',
      card: { hookEvent: 'Stop', hookGroupIndex: 2, hookIndex: 1, disabledByBackup: true, matcher: 'Bash' },
      payload: { hookConfig: { type: 'command', command: 'echo' } },
    });
    expect(api.put).toHaveBeenLastCalledWith(
      '/harness/hooks/Stop/2/1?scope=project&projectSlug=slug&disabledByBackup=true',
      { config: { type: 'command', command: 'echo' }, matcher: 'Bash', scope: 'local' },
    );
    const raw = '{"hooks":[{"type":"command","command":"echo","async":true}]}';
    await routeToLocal({
      domain: 'hook',
      projectSlug: 'slug',
      card: { hookEvent: 'Stop', hookGroupIndex: 2, hookIndex: 1, matcher: 'Bash' },
      payload: { hookRaw: raw },
    });
    expect(api.put).toHaveBeenLastCalledWith('/harness/hooks/Stop/2/1?scope=project&projectSlug=slug', { raw, scope: 'local' });
  });

  // RU-10.1.2 verify2 new-A: the form save carries the card's mtime, and a changed card file comes back as `stale`.
  it('hook: a form save sends the card mtime and surfaces STALE_WRITE as stale', async () => {
    vi.mocked(api.put).mockRejectedValue(new ApiError(409, 'HARNESS_STALE_WRITE', 'file changed on disk', { staleFile: 'main' }));
    const result = await routeToLocal({
      domain: 'hook',
      projectSlug: 'slug',
      card: { hookEvent: 'Stop', hookGroupIndex: 0, hookIndex: 0, expectedMtime: 'm1' },
      payload: { hookConfig: { type: 'command', command: 'echo' } },
    });
    expect(api.put).toHaveBeenLastCalledWith(
      '/harness/hooks/Stop/0/0?scope=project&projectSlug=slug',
      { config: { type: 'command', command: 'echo' }, matcher: undefined, expectedMtime: 'm1', scope: 'local' },
    );
    expect(result).toEqual({ ok: false, reason: 'stale' });
  });

  // RU-11.3 v2 #5: the move removes the original by position, so a raw save carries the card
  // file's generation too; a turned-off hook goes to this PC's local backup (no project sibling).
  it('hook: a raw move carries the card generation; a turned-off hook skips the sibling pre-check', async () => {
    vi.mocked(api.put).mockResolvedValue({ success: true });
    const raw = '{"hooks":[{"type":"command","command":"echo"}]}';
    await routeToLocal({
      domain: 'hook',
      projectSlug: 'slug',
      card: { hookEvent: 'Stop', hookGroupIndex: 1, hookIndex: 0, disabledByBackup: true, expectedMtime: 'm1', expectedVersion: 'v1' },
      payload: { hookRaw: raw },
    });
    expect(fetchShareScope).not.toHaveBeenCalled();
    expect(api.put).toHaveBeenLastCalledWith(
      '/harness/hooks/Stop/1/0?scope=project&projectSlug=slug&disabledByBackup=true',
      { raw, expectedMtime: 'm1', expectedVersion: 'v1', scope: 'local' },
    );
  });

  // RU-11.3 v2 #5: a new hook names no original — it is created in the local file, not sent to a card path.
  it('hook: a new hook (no card position) is created in the local file', async () => {
    vi.mocked(api.post).mockResolvedValue({ success: true });
    const raw = '{"hooks":[{"type":"command","command":"echo"}]}';
    const result = await routeToLocal({
      domain: 'hook',
      projectSlug: 'slug',
      card: { hookEvent: 'Stop' },
      payload: { hookRaw: raw },
    });
    expect(result).toEqual({ ok: true });
    expect(api.put).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenCalledWith('/harness/hooks', { scope: 'local', projectSlug: 'slug', event: 'Stop', raw });
  });

  it('command: skips the share-scope pre-check and POSTs to replace-secret-with-env-ref', async () => {
    vi.mocked(api.post).mockResolvedValue({ success: true });
    const result = await routeToLocal({
      domain: 'command',
      projectSlug: 'slug',
      card: { relativePath: 'BMad/agents/dev.md', expectedMtime: 'mt' },
      payload: {},
    });
    expect(result).toEqual({ ok: true });
    expect(fetchShareScope).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenCalledWith(
      '/harness/commands/replace-secret-with-env-ref',
      expect.objectContaining({
        scope: 'project',
        projectSlug: 'slug',
        relativePath: 'BMad/agents/dev.md',
        expectedMtime: 'mt',
      }),
    );
  });

  it('agent: skips the share-scope pre-check and POSTs to replace-secret-with-env-ref', async () => {
    vi.mocked(api.post).mockResolvedValue({ success: true });
    const result = await routeToLocal({
      domain: 'agent',
      projectSlug: 'slug',
      card: { name: 'dev' },
      payload: {},
    });
    expect(result).toEqual({ ok: true });
    expect(fetchShareScope).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenCalledWith(
      '/harness/agents/replace-secret-with-env-ref',
      expect.objectContaining({ scope: 'project', projectSlug: 'slug', name: 'dev' }),
    );
  });

  // RU-10.1.2 verify3 #7 (and RU-10.2.1 #10): no .gitignore pattern is asked for an MCP server — the
  // pattern could not cover a root-level sibling, so the guidance looped and the server was never saved.
  it('mcp: saves to the local scope even where .gitignore has no local pattern', async () => {
    vi.mocked(fetchShareScope).mockResolvedValue({ mode: 'A', cards: { '.mcp.local.json': 'shared' } });
    vi.mocked(updateMcp).mockResolvedValue({ success: true, mtime: 't' } as never);
    const result = await routeToLocal({
      domain: 'mcp',
      projectSlug: 'slug',
      card: { name: 'context7' },
      payload: { mcpConfig: { command: 'node' } },
    });
    expect(result).toEqual({ ok: true });
    expect(updateMcp).toHaveBeenCalled();
  });

  // RU-10.1.2 verify3 #9: a card that already lives in the local file is saved where it is.
  it('hook: a local card is addressed in the local scope', async () => {
    vi.mocked(api.put).mockResolvedValue({ success: true });
    await routeToLocal({
      domain: 'hook',
      projectSlug: 'slug',
      card: { hookEvent: 'Stop', hookScope: 'local', hookGroupIndex: 0, hookIndex: 0, matcher: 'Bash' },
      payload: { hookConfig: { type: 'command', command: 'echo' } },
    });
    expect(api.put).toHaveBeenLastCalledWith(
      '/harness/hooks/Stop/0/0?scope=local&projectSlug=slug',
      expect.objectContaining({ scope: 'local', config: { type: 'command', command: 'echo' } }),
    );
  });

  it('returns gitignorePatternMissing when the hook sibling is still classified as shared', async () => {
    vi.mocked(fetchShareScope).mockResolvedValue({
      mode: 'A',
      cards: { '.claude/settings.local.json': 'shared' },
    });
    const result = await routeToLocal({
      domain: 'hook',
      projectSlug: 'slug',
      card: { hookEvent: 'PreToolUse' },
      payload: { hookConfig: { type: 'command', command: 'echo' } },
    });
    expect(result).toEqual({
      ok: false,
      reason: 'gitignorePatternMissing',
      siblingRelativePath: '.claude/settings.local.json',
    });
    expect(api.put).not.toHaveBeenCalled();
  });

  // RU-10.2.1 v2 신규-A: a sibling git tracks (or a nested `!` rule re-includes) stays shared
  // whatever pattern `.gitignore` gets — offering the pattern again looped forever.
  it('returns siblingNotIgnorable with the cause when git tracks the hook sibling', async () => {
    vi.mocked(fetchShareScope).mockResolvedValue({
      mode: 'A',
      cards: { '.claude/settings.local.json': 'shared' },
      sharedReasons: { '.claude/settings.local.json': { kind: 'tracked' } },
    });
    const result = await routeToLocal({
      domain: 'hook',
      projectSlug: 'slug',
      card: { hookEvent: 'PreToolUse', hookGroupIndex: 0, hookIndex: 0 },
      payload: { hookConfig: { type: 'command', command: 'echo' } },
    });
    expect(result).toEqual({
      ok: false,
      reason: 'siblingNotIgnorable',
      siblingRelativePath: '.claude/settings.local.json',
      cause: { kind: 'tracked' },
    });
    expect(api.put).not.toHaveBeenCalled();
  });

  it('returns siblingNotIgnorable naming the rule when a nested `!` rule re-includes the sibling', async () => {
    const cause = { kind: 'negated', source: '.claude/.gitignore', line: 1, pattern: '!settings.local.json' } as const;
    vi.mocked(fetchShareScope).mockResolvedValue({
      mode: 'A',
      cards: { '.claude/settings.local.json': 'shared' },
      sharedReasons: { '.claude/settings.local.json': cause },
    });
    const result = await routeToLocal({
      domain: 'hook',
      projectSlug: 'slug',
      card: { hookEvent: 'PreToolUse', hookGroupIndex: 0, hookIndex: 0 },
      payload: { hookConfig: { type: 'command', command: 'echo' } },
    });
    expect(result).toEqual({
      ok: false,
      reason: 'siblingNotIgnorable',
      siblingRelativePath: '.claude/settings.local.json',
      cause,
    });
    expect(describeSiblingNotIgnorable('.claude/settings.local.json', cause)).toEqual({
      key: 'harness.tools.shareBadge.siblingNotIgnorable.negated',
      params: { sibling: '.claude/settings.local.json', source: '.claude/.gitignore', line: 1, pattern: '!settings.local.json' },
    });
  });

  it('returns apiError when the share-scope pre-check itself rejects', async () => {
    vi.mocked(fetchShareScope).mockRejectedValue(new Error('network down'));
    const result = await routeToLocal({
      domain: 'hook',
      projectSlug: 'slug',
      card: { hookEvent: 'Stop', hookGroupIndex: 0, hookIndex: 0 },
      payload: { hookConfig: { type: 'command', command: 'echo' } },
    });
    expect(result).toEqual({ ok: false, reason: 'apiError', message: 'network down' });
  });

  it('returns apiError when the dispatched call rejects with a non-secret error', async () => {
    vi.mocked(updateMcp).mockRejectedValue(new Error('boom'));
    const result = await routeToLocal({
      domain: 'mcp',
      projectSlug: 'slug',
      card: { name: 'context7' },
      payload: { mcpConfig: { command: 'node' } },
    });
    expect(result).toEqual({ ok: false, reason: 'apiError', message: 'boom' });
  });

  it('re-surfaces gitignorePatternMissing when the server races and re-throws SECRET_ON_SHARED', async () => {
    // Pre-check passed (verdict 'local') but the server re-evaluated and
    // returned SECRET_ON_SHARED because the .gitignore was edited under us.
    vi.mocked(api.put).mockRejectedValue(
      new ApiError(409, 'HARNESS_SECRET_ON_SHARED', 'still shared', { relativePath: '.claude/settings.local.json' }),
    );
    const result = await routeToLocal({
      domain: 'hook',
      projectSlug: 'slug',
      card: { hookEvent: 'Stop', hookGroupIndex: 0, hookIndex: 0 },
      payload: { hookConfig: { type: 'command', command: 'echo' } },
    });
    expect(result).toEqual({
      ok: false,
      reason: 'gitignorePatternMissing',
      siblingRelativePath: '.claude/settings.local.json',
    });
  });
});

describe('routeToLocal — a reasoned server refusal (RU-11.1.1 v2 verify21 new-A)', () => {
  const agentInput = {
    domain: 'agent' as const,
    projectSlug: 'slug',
    card: { name: 'rev', expectedMtime: 'm0' },
    payload: { edit: { body: 'Bearer ghp_x' } },
  };

  it('carries the code, status and details of a coded 4xx instead of apiError', async () => {
    vi.mocked(api.post).mockRejectedValue(
      new ApiError(409, 'HARNESS_SECRET_ON_SHARED', 'still shared', { relativePath: '.claude/agents/rev.md', lines: [3] }),
    );
    const result = await routeToLocal(agentInput);
    expect(result).toEqual({
      ok: false,
      reason: 'serverRejected',
      status: 409,
      code: 'HARNESS_SECRET_ON_SHARED',
      message: 'still shared',
      details: { relativePath: '.claude/agents/rev.md', lines: [3] },
    });
  });

  it('keeps apiError for a 5xx, an uncoded response and a failed fetch', async () => {
    for (const err of [
      new ApiError(500, 'INTERNAL_ERROR', 'boom'),
      new ApiError(502, 'UNKNOWN_ERROR', 'Bad Gateway'),
      new ApiError(404, 'UNKNOWN_ERROR', 'Not Found'),
      new TypeError('Failed to fetch'),
    ]) {
      vi.mocked(api.post).mockRejectedValueOnce(err);
      const result = await routeToLocal(agentInput);
      expect(result).toEqual({ ok: false, reason: 'apiError', message: err.message });
    }
  });

  it('describes a remaining secret by its lines, another refusal by its sentence, the rest as a communication error', () => {
    expect(describeEnvRefFailure({
      ok: false, reason: 'serverRejected', status: 409, code: 'HARNESS_SECRET_ON_SHARED', message: 'm', details: { lines: [3, 7] },
    })).toEqual({ key: 'harness.tools.secretOnShared.routing.secretRemains', params: { lines: '3, 7' } });
    expect(describeEnvRefFailure({
      ok: false, reason: 'serverRejected', status: 409, code: 'HARNESS_SECRET_ON_SHARED', message: 'm',
    })).toEqual({ key: 'harness.tools.secretOnShared.routing.secretRemainsUnlocated' });
    expect(describeEnvRefFailure({
      ok: false, reason: 'serverRejected', status: 400, code: 'INVALID_REQUEST', message: 'The edit is not valid.',
    })).toEqual({ text: 'The edit is not valid.' });
    expect(describeEnvRefFailure({ ok: false, reason: 'apiError', message: 'x' }))
      .toEqual({ key: 'harness.tools.secretOnShared.routing.apiErrorToast' });
  });
});
