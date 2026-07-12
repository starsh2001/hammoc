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
} from '../stopStrategy.js';

describe('resolveStopStrategy (Story 38.3 AC1)', () => {
  it('SDK engine with interrupt capability → turn-only interrupt', () => {
    expect(resolveStopStrategy({ engineMode: 'sdk', canInterrupt: true })).toBe('interrupt');
  });

  it('SDK engine WITHOUT interrupt (boot window, engine not yet created) → hard abort', () => {
    expect(resolveStopStrategy({ engineMode: 'sdk', canInterrupt: false })).toBe('abort');
  });

  it('CLI engine always hard-aborts, even if an interrupt capability were present', () => {
    expect(resolveStopStrategy({ engineMode: 'cli', canInterrupt: true })).toBe('abort');
    expect(resolveStopStrategy({ engineMode: 'cli', canInterrupt: false })).toBe('abort');
  });

  it('undefined engineMode with interrupt capability → interrupt (only cli opts out)', () => {
    expect(resolveStopStrategy({ engineMode: undefined, canInterrupt: true })).toBe('interrupt');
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
