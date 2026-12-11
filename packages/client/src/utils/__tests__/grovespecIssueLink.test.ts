/**
 * grovespecIssueLink tests (Story BS-42)
 */

import { describe, it, expect } from 'vitest';
import type { GrovespecStatusResponse, GrovespecTreeNode, GrovespecRecheckState } from '@hammoc/shared';
import { buildGrovespecLinkIndex, resolveIssueLinks } from '../grovespecIssueLink';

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
      buildGrovespecLinkIndex(payload({ formatVersion: { state, declared: '2' }, tree: [] })),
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
