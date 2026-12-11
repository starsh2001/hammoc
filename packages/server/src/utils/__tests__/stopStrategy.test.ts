/**
 * Stop-strategy decision tests (Story 38.3).
 *
 * Deterministic, socket-free coverage for the abort/interrupt split (AC1) and the
 * user-interrupt suppression predicates (interrupt error suppression, completion
 * notification skip, resume-retry guard, background-hold skip). Closes the interim
 * path named in QA gate 38.3 TEST-COV-1 — the socket-level suite is blocked by a
 * pre-existing red, so the orchestration decisions are locked here as pure functions.
 */

import { describe, it, expect } from 'vitest';
import {
  resolveStopStrategy,
  shouldSuppressResultError,
  shouldNotifyComplete,
  shouldRetryResumeAfterError,
  shouldWaitForBackgroundTasks,
  shouldContinueBackgroundWait,
} from '../stopStrategy.js';

describe('resolveStopStrategy (Story 38.3 AC1)', () => {
  it('SDK engine with interrupt capability → turn-only interrupt', () => {
    expect(resolveStopStrategy({ engineMode: 'sdk', canInterrupt: true, engineAlive: true })).toBe('interrupt');
  });

  it('SDK engine WITHOUT interrupt (boot window, engine not yet created) → hard abort', () => {
    expect(resolveStopStrategy({ engineMode: 'sdk', canInterrupt: false, engineAlive: true })).toBe('abort');
  });

  it('CLI engine always hard-aborts, even if an interrupt capability were present', () => {
    expect(resolveStopStrategy({ engineMode: 'cli', canInterrupt: true, engineAlive: true })).toBe('abort');
    expect(resolveStopStrategy({ engineMode: 'cli', canInterrupt: false, engineAlive: true })).toBe('abort');
  });

  it('undefined engineMode with interrupt capability → interrupt (only cli opts out)', () => {
    expect(resolveStopStrategy({ engineMode: undefined, canInterrupt: true, engineAlive: true })).toBe('interrupt');
  });
});

describe('resolveStopStrategy liveness input (Story 47.2 AC1)', () => {
  it('(i) SDK + interrupt capability + ALIVE → interrupt (today\'s behavior preserved)', () => {
    expect(resolveStopStrategy({ engineMode: 'sdk', canInterrupt: true, engineAlive: true })).toBe('interrupt');
  });

  it('(ii) SDK + interrupt capability but NOT alive → abort — the hole this closes', () => {
    // The method exists on the class whether or not a query does, so `canInterrupt`
    // alone routed here and interrupt() returned silently, reaching nothing.
    expect(resolveStopStrategy({ engineMode: 'sdk', canInterrupt: true, engineAlive: false })).toBe('abort');
  });

  it('(iii) CLI hard-aborts regardless of liveness', () => {
    expect(resolveStopStrategy({ engineMode: 'cli', canInterrupt: true, engineAlive: true })).toBe('abort');
    expect(resolveStopStrategy({ engineMode: 'cli', canInterrupt: true, engineAlive: false })).toBe('abort');
  });

  it('(iv) an engine with NO isLive member (Codex/CLI shape) arrives as engineAlive:true → verdict unchanged', () => {
    // Absence is treated as live (the residency registry's convention). Reading it as
    // death would silently flip these branches — AC6's regression.
    expect(resolveStopStrategy({ engineMode: 'sdk', canInterrupt: false, engineAlive: true })).toBe('abort');
    expect(resolveStopStrategy({ engineMode: undefined, canInterrupt: true, engineAlive: true })).toBe('interrupt');
  });
});

describe('resolveStopStrategy queued-steer input (Story BS-32 AC3/AC4)', () => {
  const sdk = { engineMode: 'sdk', canInterrupt: true, engineAlive: true };

  it('a steer the engine has not taken yet routes an otherwise-interrupt stop to the hard stop', () => {
    expect(resolveStopStrategy({ ...sdk, hasQueuedSteers: true })).toBe('abort');
  });

  it('no queued steer (none, or all already taken) keeps the interrupt', () => {
    expect(resolveStopStrategy({ ...sdk, hasQueuedSteers: false })).toBe('interrupt');
    expect(resolveStopStrategy(sdk)).toBe('interrupt');
  });

  it('paths that already hard-abort stay abort either way', () => {
    expect(resolveStopStrategy({ engineMode: 'cli', canInterrupt: true, engineAlive: true, hasQueuedSteers: false })).toBe('abort');
    expect(resolveStopStrategy({ ...sdk, engineAlive: false, hasQueuedSteers: true })).toBe('abort');
  });
});

describe('shouldSuppressResultError (Story 38.3)', () => {
  it('suppresses the error result of an interrupted turn (intended stop, not failure)', () => {
    expect(shouldSuppressResultError(true)).toBe(true);
  });

  it('does not suppress a genuine error result when the turn was not interrupted', () => {
    expect(shouldSuppressResultError(false)).toBe(false);
  });
});

describe('shouldNotifyComplete (Story 38.3)', () => {
  it('notifies on a natural finish when there are notifiable viewers', () => {
    expect(shouldNotifyComplete(false, true)).toBe(true);
  });

  it('skips the completion notification for an interrupted turn even with viewers', () => {
    expect(shouldNotifyComplete(true, true)).toBe(false);
  });

  it('skips when there are no notifiable viewers regardless of interrupt state', () => {
    expect(shouldNotifyComplete(false, false)).toBe(false);
    expect(shouldNotifyComplete(true, false)).toBe(false);
  });
});

describe('shouldRetryResumeAfterError (Story 38.3)', () => {
  const base = {
    isError: true,
    isResumeAttempt: true,
    aborted: false,
    userInterrupted: false,
    hasEmittedOutput: false,
  };

  it('retries a resume that returned an error result before any output', () => {
    expect(shouldRetryResumeAfterError(base)).toBe(true);
  });

  it('does NOT retry when the error result came from a user interrupt', () => {
    expect(shouldRetryResumeAfterError({ ...base, userInterrupted: true })).toBe(false);
  });

  it('RU-01.2.1 v2 #45 — does NOT retry an engine that refused to start (a retry meets the same refusal)', () => {
    expect(shouldRetryResumeAfterError({ ...base, startupRefused: true })).toBe(false);
  });

  it('does NOT retry when the controller was aborted', () => {
    expect(shouldRetryResumeAfterError({ ...base, aborted: true })).toBe(false);
  });

  it('does NOT retry once user-visible output has been emitted (avoids duplication)', () => {
    expect(shouldRetryResumeAfterError({ ...base, hasEmittedOutput: true })).toBe(false);
  });

  it('does NOT retry a non-resume send or a non-error result', () => {
    expect(shouldRetryResumeAfterError({ ...base, isResumeAttempt: false })).toBe(false);
    expect(shouldRetryResumeAfterError({ ...base, isError: false })).toBe(false);
  });
});

describe('shouldWaitForBackgroundTasks (Story 38.3)', () => {
  it('holds the turn for in-flight background tasks on a natural end', () => {
    expect(shouldWaitForBackgroundTasks(false, true)).toBe(true);
  });

  it('does NOT hold when the user interrupted ("stop now")', () => {
    expect(shouldWaitForBackgroundTasks(true, true)).toBe(false);
  });

  it('does NOT hold when nothing is waiting', () => {
    expect(shouldWaitForBackgroundTasks(false, false)).toBe(false);
  });
});

describe('shouldContinueBackgroundWait (Story 47.2 AC3)', () => {
  // The loop-time twin of the entry gate above: same question, asked every iteration.
  it('keeps waiting while neither stop flag is set', () => {
    expect(shouldContinueBackgroundWait(false, false)).toBe(true);
  });

  it('stops waiting on a user interrupt (Stop button / chain cancel)', () => {
    expect(shouldContinueBackgroundWait(true, false)).toBe(false);
  });

  it('stops waiting on an inactivity timeout', () => {
    expect(shouldContinueBackgroundWait(false, true)).toBe(false);
  });

  it('stops waiting when both flags are set', () => {
    expect(shouldContinueBackgroundWait(true, true)).toBe(false);
  });
});
