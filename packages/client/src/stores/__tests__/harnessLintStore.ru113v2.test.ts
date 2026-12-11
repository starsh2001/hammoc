/**
 * RU-11.3 v2 #1 · #11 · #12 · #20 — the lint store.
 *
 *   #1 the watcher names a project harness file relative to `.claude/` — those
 *      paths (and the project-root `.mcp.json`) re-run the lint.
 *   #11 a lint answer for a project left behind (or an older read) does not land;
 *       a reload scheduled for that project does not run.
 *   #12 overlapping rule toggles each send the map as it is when they run, and a
 *       failed one rolls back only its own rule.
 *   N-1 (verify v2) a toggle request carries the map the server holds plus its
 *       own rule — never another toggle still queued.
 *   #20 a card of one scope gets only the diagnostics of its own scope.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { HarnessLintResponse, LintIssue, LintRuleId } from '@hammoc/shared';

vi.mock('../../services/api/harnessLintApi', () => ({ fetchLint: vi.fn() }));
vi.mock('../../services/api/preferences', () => ({ preferencesApi: { update: vi.fn() } }));

import { fetchLint } from '../../services/api/harnessLintApi';
import { preferencesApi } from '../../services/api/preferences';
import { issueMatchesCard, useHarnessLintStore } from '../harnessLintStore';

const mockedFetch = vi.mocked(fetchLint);
const mockedUpdate = vi.mocked(preferencesApi.update);

const PREFS: Record<LintRuleId, boolean> = {
  'naming/duplicate-across-sources': true,
  'hook/matcher-regex-invalid': true,
  'parse/yaml-json-error': true,
  'mcp/command-not-on-path': false,
  'mcp/url-invalid': true,
  'agent/tools-non-standard': true,
  'hook/env-var-undefined': true,
};

function issue(overrides: Partial<LintIssue> = {}): LintIssue {
  return {
    ruleId: 'agent/tools-non-standard',
    severity: 'warn',
    cardScope: 'project',
    cardName: 'dev',
    cardDomain: 'agent',
    location: { kind: 'card' } as LintIssue['location'],
    messageI18nKey: 'k',
    ...overrides,
  };
}

function response(issues: LintIssue[]): HarnessLintResponse {
  return { issues, rulePreferences: { ...PREFS }, evaluatedAt: '2026-10-27T00:00:00.000Z' };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  useHarnessLintStore.getState().reset();
  mockedFetch.mockReset();
  mockedUpdate.mockReset();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('#1 — the watcher path format', () => {
  it.each([
    'agents/dev.md',
    'commands/deploy.md',
    'commands/nested/x.md',
    'skills/x/SKILL.md',
    'settings.json',
    'settings.local.json',
    'hooks.disabled.json',
    'mcp.disabled.json',
    '.mcp.json',
  ])('re-runs the lint for %s', async (path) => {
    mockedFetch.mockResolvedValue(response([]));
    await useHarnessLintStore.getState().load('slug');
    mockedFetch.mockClear();
    useHarnessLintStore.getState().handleExternalChange({ scope: 'project', projectSlug: 'slug', path, type: 'modified' }, 'slug');
    await vi.advanceTimersByTimeAsync(310);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it.each(['../CLAUDE.md', '../.gitignore', 'projects/x/session.jsonl', 'agents-notes.txt'])('ignores %s', async (path) => {
    mockedFetch.mockResolvedValue(response([]));
    await useHarnessLintStore.getState().load('slug');
    mockedFetch.mockClear();
    useHarnessLintStore.getState().handleExternalChange({ scope: 'project', projectSlug: 'slug', path, type: 'modified' }, 'slug');
    await vi.advanceTimersByTimeAsync(310);
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});

describe('#11 — a project left behind', () => {
  it("drops the slower answer of the project left behind", async () => {
    const a = deferred<HarnessLintResponse>();
    mockedFetch.mockImplementationOnce(() => a.promise).mockResolvedValueOnce(response([issue({ cardName: 'b-agent' })]));
    const loadA = useHarnessLintStore.getState().load('a');
    await useHarnessLintStore.getState().load('b');
    a.resolve(response([issue({ cardName: 'a-agent' })]));
    await loadA;

    const s = useHarnessLintStore.getState();
    expect(s.issues.map((i) => i.cardName)).toEqual(['b-agent']);
    expect(s.lastProjectSlug).toBe('b');
  });

  it('does not run a reload scheduled for the project left behind', async () => {
    mockedFetch.mockResolvedValue(response([]));
    await useHarnessLintStore.getState().load('a');
    useHarnessLintStore.getState().handleExternalChange({ scope: 'project', projectSlug: 'a', path: '.mcp.json', type: 'modified' }, 'a');
    await useHarnessLintStore.getState().load('b');
    mockedFetch.mockClear();
    await vi.advanceTimersByTimeAsync(310);
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(useHarnessLintStore.getState().lastProjectSlug).toBe('b');
  });

  it("clears the other project's diagnostics as soon as the project changes", async () => {
    mockedFetch.mockResolvedValueOnce(response([issue()]));
    await useHarnessLintStore.getState().load('a');
    mockedFetch.mockImplementationOnce(() => new Promise(() => {}));
    void useHarnessLintStore.getState().load('b');
    expect(useHarnessLintStore.getState().issues).toEqual([]);
  });
});

describe('#12 — overlapping rule toggles', () => {
  it('sends each toggle with the map as it is when it runs, so the later one keeps the earlier', async () => {
    vi.useRealTimers();
    mockedFetch.mockResolvedValue(response([]));
    await useHarnessLintStore.getState().load('slug');
    const first = deferred<unknown>();
    mockedUpdate.mockImplementationOnce(() => first.promise as never).mockResolvedValueOnce({} as never);
    // The reloads after each toggle reflect what the server stored.
    mockedFetch.mockImplementation(async () => ({
      ...response([]),
      rulePreferences: { ...PREFS, ...(mockedUpdate.mock.calls.at(-1)?.[0].harnessLintRules ?? {}) },
    }));

    const a = useHarnessLintStore.getState().toggleRule('mcp/command-not-on-path', true);
    const b = useHarnessLintStore.getState().toggleRule('mcp/url-invalid', false);
    first.resolve({});
    await Promise.all([a, b]);

    expect(mockedUpdate).toHaveBeenCalledTimes(2);
    const last = mockedUpdate.mock.calls[1][0].harnessLintRules as Record<string, boolean>;
    expect(last['mcp/command-not-on-path']).toBe(true);
    expect(last['mcp/url-invalid']).toBe(false);
  });

  it('rolls back only the failed rule, keeping a later toggle of another', async () => {
    vi.useRealTimers();
    mockedFetch.mockResolvedValue(response([]));
    await useHarnessLintStore.getState().load('slug');
    const first = deferred<unknown>();
    mockedUpdate.mockImplementationOnce(() => first.promise as never).mockResolvedValueOnce({} as never);
    mockedFetch.mockImplementation(() => new Promise(() => {}));

    const a = useHarnessLintStore.getState().toggleRule('mcp/command-not-on-path', true);
    const b = useHarnessLintStore.getState().toggleRule('mcp/url-invalid', false);
    first.reject(new Error('disk full'));
    await expect(a).rejects.toThrow('disk full');
    await vi.waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    void b;

    const prefs = useHarnessLintStore.getState().rulePreferences;
    expect(prefs['mcp/command-not-on-path']).toBe(false);
    expect(prefs['mcp/url-invalid']).toBe(false);
    // The second request no longer carries the rolled-back rule.
    expect((mockedUpdate.mock.calls[1][0].harnessLintRules as Record<string, boolean>)['mcp/command-not-on-path']).toBe(false);
  });
});

describe('N-1 — a request carries no queued toggle of another rule', () => {
  it('a later toggle that fails leaves the server and the screen on the same value', async () => {
    vi.useRealTimers();
    mockedFetch.mockResolvedValue(response([]));
    await useHarnessLintStore.getState().load('slug');
    const first = deferred<unknown>();
    mockedUpdate
      .mockImplementationOnce(() => first.promise as never)
      .mockRejectedValueOnce(new Error('offline'));
    mockedFetch.mockImplementation(() => new Promise(() => {}));

    const a = useHarnessLintStore.getState().toggleRule('mcp/command-not-on-path', true);
    const b = useHarnessLintStore.getState().toggleRule('mcp/url-invalid', false);
    first.resolve({});
    await expect(b).rejects.toThrow('offline');
    void a;

    // A's request did not store B's queued value…
    const sentByA = mockedUpdate.mock.calls[0][0].harnessLintRules as Record<string, boolean>;
    expect(sentByA['mcp/command-not-on-path']).toBe(true);
    expect(sentByA['mcp/url-invalid']).toBe(true);
    // …so B rolling back on screen matches what the server holds.
    expect(useHarnessLintStore.getState().rulePreferences['mcp/url-invalid']).toBe(true);
    expect(useHarnessLintStore.getState().rulePreferences['mcp/command-not-on-path']).toBe(true);
  });

});

describe('#20 — a card gets its own scope only', () => {
  it('matches scope when the card names one', () => {
    const userIssue = issue({ cardScope: 'user' });
    expect(issueMatchesCard(userIssue, 'agent', 'dev', 'project')).toBe(false);
    expect(issueMatchesCard(userIssue, 'agent', 'dev', 'user')).toBe(true);
    // Skill / MCP cards merge every scope under one name and pass no scope.
    expect(issueMatchesCard(issue({ cardDomain: 'mcp', cardName: 'x', cardScope: 'local' }), 'mcp', 'x')).toBe(true);
  });

  it('issuesForCard filters by the scope', async () => {
    mockedFetch.mockResolvedValue(response([issue({ cardScope: 'user' }), issue({ cardScope: 'project', ruleId: 'parse/yaml-json-error' })]));
    await useHarnessLintStore.getState().load('slug');
    expect(useHarnessLintStore.getState().issuesForCard('agent', 'dev', 'project').map((i) => i.ruleId)).toEqual(['parse/yaml-json-error']);
  });
});
