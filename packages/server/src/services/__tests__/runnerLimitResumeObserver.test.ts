/**
 * Story 55.4: the runner limit observation rider — full-fake isolation
 * (registry list / project resolve / trigger / noteSuccess all injected;
 * the production singleton's lazy deps never load).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RunnerInstanceState } from '@hammoc/shared';
import {
  RunnerLimitResumeObserver,
  classifyRunnerErrorPause,
  type RunnerLimitResumeObserverDeps,
} from '../runnerLimitResumeObserver.js';
import type { LimitAutoResumeSignal } from '../limitAutoResumeService.js';

vi.mock('../limitAutoResumeService.js', () => ({ limitAutoResumeService: {} }));
vi.mock('../projectService.js', () => ({ projectService: {} }));
vi.mock('../scriptRunner/scriptRunnerRegistry.js', () => ({ sharedScriptRunnerRegistry: {} }));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }),
}));

const NOW = Date.parse('2026-09-29T00:00:00Z');

// The product adapter's measured envelopes (productEngine, Story 55.4 Dev Notes).
const claudeReason = (notice: string) =>
  `SCRIPT_RUNNER_ENGINE_ERROR: engine turn ended in an API error: ${notice}`;
const claudeSpawnReason = (notice: string) =>
  `SCRIPT_RUNNER_ENGINE_ERROR: spawned turn ended in an API error: ${notice}`;
const codexReason = (content: string) =>
  `SCRIPT_RUNNER_ENGINE_ERROR: codex turn ended in an API error: ${content}`;

describe('classifyRunnerErrorPause (pure, fail-closed)', () => {
  it('classifies the usage-limit notice family', () => {
    expect(classifyRunnerErrorPause(claudeReason("You've hit your session limit · resets 5pm (Asia/Seoul)"), NOW))
      .toEqual({ kind: 'usage-limit', notice: "You've hit your session limit · resets 5pm (Asia/Seoul)" });
    expect(classifyRunnerErrorPause(claudeReason('API error: rate_limit'), NOW).kind).toBe('usage-limit');
    // A parsable resets-phrase alone is positive evidence.
    expect(classifyRunnerErrorPause(claudeReason('quota exhausted, resets 5:30 PM'), NOW).kind).toBe('usage-limit');
  });

  it('recognizes the SPAWN-path envelope too (a session\'s first prompt — every turn of a one-prompt-per-session script)', () => {
    expect(classifyRunnerErrorPause(claudeSpawnReason("You've hit your session limit · resets 5pm (Asia/Seoul)"), NOW))
      .toEqual({ kind: 'usage-limit', notice: "You've hit your session limit · resets 5pm (Asia/Seoul)" });
    expect(classifyRunnerErrorPause(claudeSpawnReason('API Error: 529 Overloaded'), NOW).kind).toBe('transient');
    // The spawn harvest's no-text fallback is the bare literal `API error` —
    // code-less, so it stays fail-closed.
    expect(classifyRunnerErrorPause(claudeSpawnReason('API error'), NOW).kind).toBe('unknown');
  });

  it('classifies the transient (529/overloaded) family', () => {
    expect(classifyRunnerErrorPause(claudeReason('API Error: 529 Overloaded'), NOW).kind).toBe('transient');
    expect(classifyRunnerErrorPause(claudeReason('API error: overloaded'), NOW).kind).toBe('transient');
    expect(classifyRunnerErrorPause(claudeReason('Overloaded'), NOW).kind).toBe('transient');
  });

  it('identifies the codex envelope as codex (provider-guard territory)', () => {
    expect(classifyRunnerErrorPause(codexReason('anything at all'), NOW)).toEqual({ kind: 'codex' });
  });

  it('is fail-closed on everything else', () => {
    // Billing errors do not heal with time.
    expect(classifyRunnerErrorPause(claudeReason('There is a billing issue with your account'), NOW).kind).toBe('unknown');
    // No adapter envelope = engine unidentifiable (script errors, budget kills, raw engine throws).
    expect(classifyRunnerErrorPause('SCRIPT_RUNNER_ENGINE_ERROR: socket hang up', NOW).kind).toBe('unknown');
    expect(classifyRunnerErrorPause('script threw: TypeError: x is not a function', NOW).kind).toBe('unknown');
    expect(classifyRunnerErrorPause(undefined, NOW).kind).toBe('unknown');
  });
});

describe('RunnerLimitResumeObserver', () => {
  let rows: Array<{ instanceId: string; state: RunnerInstanceState; stateReason?: string }>;
  let triggers: LimitAutoResumeSignal[];
  let successes: string[];
  let resolveProject: ReturnType<typeof vi.fn>;
  let observer: RunnerLimitResumeObserver;

  const flush = () => new Promise((r) => setTimeout(r, 0));

  beforeEach(() => {
    rows = [];
    triggers = [];
    successes = [];
    resolveProject = vi.fn().mockResolvedValue({ originalPath: 'D:/proj/real' });
    const deps: RunnerLimitResumeObserverDeps = {
      listInstances: () => rows,
      resolveProject: (slug) => resolveProject(slug),
      trigger: async (signal) => {
        triggers.push(signal);
        return { outcome: 'scheduled' };
      },
      noteSuccess: (_kind, instanceId) => {
        successes.push(instanceId);
      },
      now: () => NOW,
    };
    observer = new RunnerLimitResumeObserver(deps);
  });

  it('fires ONE judgment per error-pause transition (dedupe across repeated notifications)', async () => {
    rows = [{ instanceId: 'i1', state: 'error-paused', stateReason: claudeReason('API error: rate_limit') }];
    observer.evaluateProject('proj');
    observer.evaluateProject('proj'); // same persisted state re-observed — no second judgment
    await flush();
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({
      kind: 'runner',
      provider: 'claude',
      projectSlug: 'proj',
      workingDirectory: 'D:/proj/real',
      instanceId: 'i1',
      errorKind: 'usage-limit',
    });
  });

  it('a NEW error-pause episode after progress fires again (transition-edge, not level)', async () => {
    rows = [{ instanceId: 'i1', state: 'error-paused', stateReason: claudeReason('API error: overloaded') }];
    observer.evaluateProject('proj');
    rows = [{ instanceId: 'i1', state: 'running' }];
    observer.evaluateProject('proj');
    rows = [{ instanceId: 'i1', state: 'error-paused', stateReason: claudeReason('API error: overloaded') }];
    observer.evaluateProject('proj');
    await flush();
    expect(triggers).toHaveLength(2);
    expect(triggers.every((t) => t.errorKind === 'transient')).toBe(true);
  });

  it('an unclassifiable reason fires NO judgment (fail-closed — the error-pause stays loud elsewhere)', async () => {
    rows = [{ instanceId: 'i1', state: 'error-paused', stateReason: 'script threw: boom' }];
    observer.evaluateProject('proj');
    await flush();
    expect(triggers).toHaveLength(0);
  });

  it('a codex-envelope reason reaches the trigger as provider codex (records not-eligible-codex there)', async () => {
    rows = [{ instanceId: 'i1', state: 'error-paused', stateReason: codexReason('some codex failure') }];
    observer.evaluateProject('proj');
    await flush();
    expect(triggers).toHaveLength(1);
    expect(triggers[0].provider).toBe('codex');
    expect(triggers[0].errorKind).toBeUndefined();
  });

  it('observed COMPLETION is the one streak-reset signal; aborted resets nothing', async () => {
    rows = [
      { instanceId: 'done', state: 'completed' },
      { instanceId: 'killed', state: 'aborted' },
    ];
    observer.evaluateProject('proj');
    await flush();
    expect(successes).toEqual(['done']);
    expect(triggers).toHaveLength(0);
  });

  it('two instances of one project are observed independently', async () => {
    rows = [
      { instanceId: 'i1', state: 'error-paused', stateReason: claudeReason('API error: rate_limit') },
      { instanceId: 'i2', state: 'running' },
    ];
    observer.evaluateProject('proj');
    rows = [
      { instanceId: 'i1', state: 'error-paused', stateReason: claudeReason('API error: rate_limit') },
      { instanceId: 'i2', state: 'error-paused', stateReason: claudeReason('API error: overloaded') },
    ];
    observer.evaluateProject('proj');
    await flush();
    expect(triggers.map((t) => [t.instanceId, t.errorKind])).toEqual([
      ['i1', 'usage-limit'],
      ['i2', 'transient'],
    ]);
  });

  it('an unresolved project drops the judgment with a log, never throws', async () => {
    resolveProject.mockResolvedValue(null);
    rows = [{ instanceId: 'i1', state: 'error-paused', stateReason: claudeReason('API error: rate_limit') }];
    observer.evaluateProject('proj');
    await flush();
    expect(triggers).toHaveLength(0);
  });

  it('vanished instances (retention) drop their dedupe entries', async () => {
    rows = [{ instanceId: 'i1', state: 'error-paused', stateReason: claudeReason('API error: rate_limit') }];
    observer.evaluateProject('proj');
    rows = []; // retention removed it
    observer.evaluateProject('proj');
    // Same id re-appearing later (hypothetically) is a fresh transition again.
    rows = [{ instanceId: 'i1', state: 'error-paused', stateReason: claudeReason('API error: rate_limit') }];
    observer.evaluateProject('proj');
    await flush();
    expect(triggers).toHaveLength(2);
  });
});
