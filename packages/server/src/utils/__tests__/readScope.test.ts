/**
 * Story 66.3 (AC 4): inside one read (a project-list read, one guarded settings read) a path's
 * spelling on disk and whether a move holds a record folder are judged once, until a slug record
 * changes; outside a read, every time. And the watch that tells whether a making may be reused.
 * The journal loads once per read are asserted in agentRepoMoveBundle.journalSnapshot.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const counts = vi.hoisted(() => ({ unfinishedMoves: 0 }));
vi.mock('../../services/agentRepoMoveBundle.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/agentRepoMoveBundle.js')>();
  return {
    ...actual,
    // Every hold judgment looks the unfinished moves up once: counted.
    unfinishedMoves: async (home: string) => {
      counts.unfinishedMoves++;
      return actual.unfinishedMoves(home);
    },
  };
});

import {
  forgetReadScopeJudgments,
  inReadScope,
  judgedInReadScope,
  markNotReusable,
  watchReusable,
  withReadScope,
} from '../readScope.js';
import { claudeEnginePath } from '../claudeProjectSlug.js';
import { forgetSettledSlugRecords, slugRecordHold } from '../slugRecordAside.js';

let dir = '';

/** Counts the path resolutions on disk (`fs.realpathSync` and its `.native`) until the mocks are restored. */
function countPathResolutions(): () => number {
  const native = vi.fn(fsSync.realpathSync.native);
  const plain = vi.spyOn(fsSync, 'realpathSync');
  Object.assign(fsSync.realpathSync, { native });
  return () => plain.mock.calls.length + native.mock.calls.length;
}

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'read-scope-')));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('judgments in a read (Story 66.3, AC 4)', () => {
  it('once per key inside a read, again after the slug records change, every time outside one', async () => {
    let n = 0;
    const judge = (): number => ++n;
    judgedInReadScope('k', judge);
    judgedInReadScope('k', judge);
    expect(n).toBe(2);

    n = 0;
    await withReadScope(async () => {
      expect(inReadScope()).toBe(true);
      expect(judgedInReadScope('k', judge)).toBe(1);
      expect(judgedInReadScope('k', judge)).toBe(1);
      expect(judgedInReadScope('other', judge)).toBe(2);
      forgetReadScopeJudgments();
      expect(judgedInReadScope('k', judge)).toBe(3);
    });
    expect(inReadScope()).toBe(false);
  });

  it('a read inside a read joins it; each new read judges afresh', async () => {
    let n = 0;
    const judge = (): number => ++n;
    await withReadScope(async () => {
      judgedInReadScope('k', judge);
      await withReadScope(async () => {
        judgedInReadScope('k', judge);
      });
    });
    expect(n).toBe(1);
    await withReadScope(async () => {
      judgedInReadScope('k', judge);
    });
    expect(n).toBe(2);
  });

  it('a judgment that throws or rejects is not kept: the next ask judges again', async () => {
    await withReadScope(async () => {
      let rejected = 0;
      const rejecting = (): Promise<never> => {
        rejected++;
        return Promise.reject(new Error('no'));
      };
      await expect(judgedInReadScope('r', rejecting)).rejects.toThrow('no');
      await expect(judgedInReadScope('r', rejecting)).rejects.toThrow('no');
      expect(rejected).toBe(2);

      let thrown = 0;
      const throwing = (): never => {
        thrown++;
        throw new Error('no');
      };
      expect(() => judgedInReadScope('t', throwing)).toThrow('no');
      expect(() => judgedInReadScope('t', throwing)).toThrow('no');
      expect(thrown).toBe(2);
    });
  });

  it('work a read leaves running judges afresh once the read has ended', async () => {
    let n = 0;
    let after!: Promise<number>;
    await withReadScope(async () => {
      judgedInReadScope('k', () => ++n);
      after = new Promise((resolve) => setTimeout(() => resolve(judgedInReadScope('k', () => ++n)), 20));
    });
    expect(await after).toBe(2);
  });

  it('a path is spelled on disk once per read, again after a slug record changes, every time outside a read', async () => {
    const project = path.join(dir, 'Some', 'Project');
    await fs.mkdir(project, { recursive: true });
    const resolutions = countPathResolutions();

    const spelled = claudeEnginePath(project);
    const perAsk = resolutions();
    expect(perAsk).toBeGreaterThan(0);
    expect(claudeEnginePath(project)).toBe(spelled);
    expect(resolutions()).toBe(2 * perAsk);

    const before = resolutions();
    await withReadScope(async () => {
      expect(claudeEnginePath(project)).toBe(spelled);
      expect(claudeEnginePath(project)).toBe(spelled);
      expect(resolutions() - before).toBe(perAsk);
      forgetSettledSlugRecords();
      expect(claudeEnginePath(project)).toBe(spelled);
      expect(resolutions() - before).toBe(2 * perAsk);
    });
  });

  it('whether a move holds a record folder is judged once per (folder, path) in a read, again after a slug record changes, every time outside', async () => {
    const records = path.join(dir, 'records');
    const owner = path.join(dir, 'a');
    counts.unfinishedMoves = 0;
    await slugRecordHold(path.join(records, 'C--a'), owner);
    await slugRecordHold(path.join(records, 'C--a'), owner);
    expect(counts.unfinishedMoves).toBe(2);

    counts.unfinishedMoves = 0;
    await withReadScope(async () => {
      expect(await slugRecordHold(path.join(records, 'C--a'), owner)).toBeNull();
      expect(await slugRecordHold(path.join(records, 'C--a'), owner)).toBeNull();
      expect(counts.unfinishedMoves).toBe(1);
      await slugRecordHold(path.join(records, 'C--b'), owner);
      expect(counts.unfinishedMoves).toBe(2);
      forgetSettledSlugRecords();
      await slugRecordHold(path.join(records, 'C--a'), owner);
      expect(counts.unfinishedMoves).toBe(3);
    });
  });
});

describe('watchReusable (Story 66.3)', () => {
  it('a making that met nothing unsound is reusable; one marked anywhere in it is not', async () => {
    expect(await watchReusable(async () => 1)).toEqual({ value: 1, reusable: true });
    const marked = await watchReusable(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await Promise.resolve().then(() => markNotReusable());
      return 2;
    });
    expect(marked).toEqual({ value: 2, reusable: false });
  });

  it('a mark in a nested watch passes to the outer one; a watch beside it stays clean', async () => {
    const outer = await watchReusable(async () => {
      const inner = await watchReusable(async () => {
        markNotReusable();
        return 'inner';
      });
      expect(inner.reusable).toBe(false);
      return 'outer';
    });
    expect(outer.reusable).toBe(false);
    expect((await watchReusable(async () => 'beside')).reusable).toBe(true);
  });

  it('a making that throws passes its mark on all the same; outside a watch a mark does nothing', async () => {
    let inner: Promise<unknown> | null = null;
    const outer = await watchReusable(async () => {
      inner = watchReusable(async () => {
        markNotReusable();
        throw new Error('broken');
      }).catch(() => 'caught');
      return inner;
    });
    expect(await inner).toBe('caught');
    expect(outer.reusable).toBe(false);
    expect(() => markNotReusable()).not.toThrow();
  });
});
