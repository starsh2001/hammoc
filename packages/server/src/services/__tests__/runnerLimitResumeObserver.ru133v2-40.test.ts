/**
 * RU-13.3 v2 #40 (docs/code-review/RU-13.3.verify26.v2.md 신규-B): the observer that sees every
 * runner state change ends the resume reservations of a run that finished, was stopped, or left
 * the list — and only on a change it saw (an ended run is re-read on every scan). A stop that
 * waits to be resumed (error-paused) keeps its reservation.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { RunnerInstanceState } from '@hammoc/shared';
import { RunnerLimitResumeObserver } from '../runnerLimitResumeObserver.js';

describe('RU-13.3 v2 #40 — an ended run takes its resume reservations with it', () => {
  let rows: Array<{ instanceId: string; state: RunnerInstanceState; stateReason?: string }>;
  let ended: Array<{ projectSlug: string; instanceIds: string[] }>;
  let observer: RunnerLimitResumeObserver;

  beforeEach(() => {
    rows = [];
    ended = [];
    observer = new RunnerLimitResumeObserver({
      listInstances: () => rows,
      resolveProject: async () => ({ originalPath: 'D:/proj' }),
      trigger: async () => ({ outcome: 'scheduled' }) as never,
      noteSuccess: () => {},
      endResumeReservations: (projectSlug, instanceIds) => { ended.push({ projectSlug, instanceIds }); },
    });
  });

  it('a stopped (aborted) run ends its reservations, once', () => {
    rows = [{ instanceId: 'i1', state: 'error-paused', stateReason: 'x' }];
    observer.evaluateProject('p');
    expect(ended).toEqual([]);
    rows = [{ instanceId: 'i1', state: 'aborted' }];
    observer.evaluateProject('p');
    observer.evaluateProject('p');
    expect(ended).toEqual([{ projectSlug: 'p', instanceIds: ['i1'] }]);
  });

  it('a completed run ends its reservations (an old pause after a manual resume)', () => {
    rows = [{ instanceId: 'i1', state: 'running' }];
    observer.evaluateProject('p');
    rows = [{ instanceId: 'i1', state: 'completed' }];
    observer.evaluateProject('p');
    expect(ended).toEqual([{ projectSlug: 'p', instanceIds: ['i1'] }]);
  });

  it('a run that left the list ends its reservations', () => {
    rows = [{ instanceId: 'i1', state: 'error-paused', stateReason: 'x' }, { instanceId: 'i2', state: 'running' }];
    observer.evaluateProject('p');
    rows = [{ instanceId: 'i2', state: 'running' }];
    observer.evaluateProject('p');
    expect(ended).toEqual([{ projectSlug: 'p', instanceIds: ['i1'] }]);
  });

  it('a pause or a resume ends nothing, nor does a first sighting of an old ending', () => {
    rows = [{ instanceId: 'old', state: 'aborted' }, { instanceId: 'i1', state: 'running' }];
    observer.evaluateProject('p');
    rows = [{ instanceId: 'old', state: 'aborted' }, { instanceId: 'i1', state: 'error-paused', stateReason: 'x' }];
    observer.evaluateProject('p');
    rows = [{ instanceId: 'old', state: 'aborted' }, { instanceId: 'i1', state: 'running' }];
    observer.evaluateProject('p');
    expect(ended).toEqual([]);
  });
});
