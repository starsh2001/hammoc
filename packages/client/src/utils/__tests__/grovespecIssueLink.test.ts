/**
 * grovespecIssueLink tests (Story BS-42)
 */

import { describe, it, expect } from 'vitest';
import type { GrovespecStatusResponse, GrovespecTreeNode, GrovespecRecheckState } from '@hammoc/shared';
import { buildGrovespecLinkIndex, resolveIssueLinks } from '../grovespecIssueLink';
import { grovespecStatusV2 } from '../../test-utils/grovespecV2Fixtures';

const node = (id: string, status: string, children: GrovespecTreeNode[] = [], filePath?: string): GrovespecTreeNode => ({
  id,
  name: `${id} name`,
  status,
  blockedBy: [],
  children,
  ...(filePath && { filePath }),
});

const recheck = (over: Partial<GrovespecRecheckState> = {}): GrovespecRecheckState => ({
  state: 'empty',
  path: '.grovespec/review/candidates.yaml',
  open: [],
  armed: [],
  waiting: [],
  broken: null,
  ...over,
});

const payload = (over: Partial<GrovespecStatusResponse> = {}): GrovespecStatusResponse =>
  ({
    formatVersion: { state: 'supported', declared: '1' },
    tree: [node('TASK-1', 'done', [node('TASK-2', 'done', [], 'tasks/TASK-2.md'), node('TASK-3', 'implemented')])],
    recheck: recheck(),
    ...over,
  }) as GrovespecStatusResponse;

const candidate = (nodeId: string) => ({ node: nodeId, from: 'TASK-1', need: 'x', declared: 'd', closed: '', verdict: '' });

describe('resolveIssueLinks', () => {
  it('undefined for an issue without links', () => {
    expect(resolveIssueLinks(undefined, buildGrovespecLinkIndex(payload()))).toBeUndefined();
    expect(resolveIssueLinks([], buildGrovespecLinkIndex(payload()))).toBeUndefined();
  });

  it('all done, no open recheck → complete; nested nodes resolve with name/status/filePath', () => {
    const r = resolveIssueLinks(['TASK-1', 'TASK-2'], buildGrovespecLinkIndex(payload()))!;
    expect(r.complete).toBe(true);
    expect(r.nodes[1]).toEqual({
      id: 'TASK-2', kind: 'present', name: 'TASK-2 name', status: 'done', filePath: 'tasks/TASK-2.md', recheckOpen: false,
    });
  });

  it('one node in progress → not complete', () => {
    expect(resolveIssueLinks(['TASK-2', 'TASK-3'], buildGrovespecLinkIndex(payload()))!.complete).toBe(false);
  });

  it('an open recheck candidate → flagged and not complete', () => {
    const r = resolveIssueLinks(
      ['TASK-2'],
      buildGrovespecLinkIndex(payload({ recheck: recheck({ state: 'armed', open: [candidate('TASK-2')] }) })),
    )!;
    expect(r.nodes[0]).toMatchObject({ kind: 'present', recheckOpen: true });
    expect(r.complete).toBe(false);
  });

  it('not in tree → missing and not complete', () => {
    const r = resolveIssueLinks(['TASK-2', 'TASK-99'], buildGrovespecLinkIndex(payload()))!;
    expect(r.nodes[1]).toEqual({ id: 'TASK-99', kind: 'missing' });
    expect(r.complete).toBe(false);
  });

  it('unread status (null payload) → every node unknown, not complete', () => {
    expect(resolveIssueLinks(['TASK-2'], buildGrovespecLinkIndex(null))).toEqual({
      nodes: [{ id: 'TASK-2', kind: 'unknown' }],
      complete: false,
    });
  });

  it.each(['mismatch', 'ambiguous'] as const)('closed format gate (%s) → unknown, not "missing"', (state) => {
    const r = resolveIssueLinks(
      ['TASK-2'],
      buildGrovespecLinkIndex(payload({ formatVersion: { state, declared: '3' }, tree: [] })),
    )!;
    expect(r.nodes[0].kind).toBe('unknown');
    expect(r.complete).toBe(false);
  });

  it('broken recheck ledger → node states shown, completion withheld', () => {
    const r = resolveIssueLinks(
      ['TASK-2'],
      buildGrovespecLinkIndex(payload({ recheck: recheck({ state: 'broken', broken: 'bad yaml' }) })),
    )!;
    expect(r.nodes[0]).toMatchObject({ kind: 'present', status: 'done', recheckOpen: false });
    expect(r.complete).toBe(false);
  });

  it('missing recheck field → completion withheld', () => {
    const r = resolveIssueLinks(['TASK-2'], buildGrovespecLinkIndex(payload({ recheck: undefined })))!;
    expect(r.complete).toBe(false);
  });
});

describe('resolveIssueLinks — format 2 (GroveSpec 1.0)', () => {
  it('a built node completes its link — the record status is the whole answer, no recheck ledger', () => {
    const r = resolveIssueLinks(['SPEC-1'], buildGrovespecLinkIndex(grovespecStatusV2()))!;
    expect(r.nodes[0]).toEqual({
      id: 'SPEC-1', kind: 'present', name: 'app shell', status: 'built', filePath: 'docs/specs/SPEC-1.md', recheckOpen: false,
    });
    expect(r.complete).toBe(true);
  });

  it('a node still in progress or planned keeps the link open', () => {
    const index = buildGrovespecLinkIndex(grovespecStatusV2());
    expect(resolveIssueLinks(['SPEC-1', 'SPEC-2'], index)!.complete).toBe(false);
    expect(resolveIssueLinks(['SPEC-3'], index)!.complete).toBe(false);
  });

  it('each format finishes on its own status: done is not a format-2 record, built is not a format-1 status', () => {
    const v2 = grovespecStatusV2();
    const doneInV2 = { ...v2, tree: [{ ...v2.tree[0], status: 'done', children: [] }] };
    expect(resolveIssueLinks(['SPEC-1'], buildGrovespecLinkIndex(doneInV2))!.complete).toBe(false);
    expect(resolveIssueLinks(['SPEC-1'], buildGrovespecLinkIndex(payload({ tree: [node('SPEC-1', 'built')] })))!.complete).toBe(false);
  });

  it('a closed format gate on a format-2 payload still reads every link as unknown', () => {
    const r = resolveIssueLinks(
      ['SPEC-1'],
      buildGrovespecLinkIndex({ ...grovespecStatusV2(), formatVersion: { state: 'mismatch', declared: '3' } }),
    )!;
    expect(r.nodes[0].kind).toBe('unknown');
    expect(r.complete).toBe(false);
  });
});
