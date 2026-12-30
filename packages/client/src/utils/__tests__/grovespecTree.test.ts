/**
 * grovespecTree Tests
 * [Source: Story 42.3 - Task 1.3]
 */

import { describe, it, expect } from 'vitest';
import type { GrovespecTreeNode } from '@hammoc/shared';
import { buildGrovespecTreeMeta } from '../grovespecTree';

function node(
  id: string,
  name: string,
  status?: string,
  opts?: { blockedBy?: string[]; children?: GrovespecTreeNode[] },
): GrovespecTreeNode {
  return {
    id,
    name,
    ...(status !== undefined && { status }),
    blockedBy: opts?.blockedBy ?? [],
    children: opts?.children ?? [],
  };
}

/** 8-level spine (TASK-1 › … › TASK-8) plus a side child (TASK-9) under the root. */
function spineFixture(): GrovespecTreeNode[] {
  let current = node('TASK-8', 'level8', 'sketch');
  for (let level = 7; level >= 2; level--) {
    current = node(`TASK-${level}`, `level${level}`, 'done', { children: [current] });
  }
  return [
    node('TASK-1', 'level1', 'done', { children: [current, node('TASK-9', 'side', 'draft')] }),
  ];
}

describe('buildGrovespecTreeMeta — depth / parent / ancestors', () => {
  it('computes root=1 depth down an 8-level spine with correct parent links', () => {
    const meta = buildGrovespecTreeMeta(spineFixture());

    for (let level = 1; level <= 8; level++) {
      expect(meta.byId.get(`TASK-${level}`)?.depth).toBe(level);
    }
    expect(meta.byId.get('TASK-1')?.parent).toBeNull();
    expect(meta.byId.get('TASK-8')?.parent?.id).toBe('TASK-7');
    expect(meta.byId.get('TASK-9')?.depth).toBe(2);
    expect(meta.byId.get('TASK-9')?.parent?.id).toBe('TASK-1');
  });

  it('builds root-first ancestor chains excluding self', () => {
    const meta = buildGrovespecTreeMeta(spineFixture());

    expect(meta.byId.get('TASK-8')?.ancestors.map((a) => a.id)).toEqual([
      'TASK-1',
      'TASK-2',
      'TASK-3',
      'TASK-4',
      'TASK-5',
      'TASK-6',
      'TASK-7',
    ]);
    expect(meta.byId.get('TASK-1')?.ancestors).toEqual([]);
  });
});

describe('buildGrovespecTreeMeta — document order', () => {
  it('orders nodes DFS pre-order (document order, actionableIds parity)', () => {
    const meta = buildGrovespecTreeMeta(spineFixture());

    expect(meta.ordered.map((n) => n.id)).toEqual([
      'TASK-1',
      'TASK-2',
      'TASK-3',
      'TASK-4',
      'TASK-5',
      'TASK-6',
      'TASK-7',
      'TASK-8',
      'TASK-9',
    ]);
  });

  it('walks every root of a forest in order (lenient multi-root)', () => {
    const meta = buildGrovespecTreeMeta([
      node('TASK-1', 'root-a', 'done', { children: [node('TASK-2', 'child-a', 'sketch')] }),
      node('TASK-3', 'root-b', 'draft'),
    ]);

    expect(meta.ordered.map((n) => n.id)).toEqual(['TASK-1', 'TASK-2', 'TASK-3']);
    expect(meta.byId.get('TASK-3')?.depth).toBe(1);
    expect(meta.byId.get('TASK-3')?.parent).toBeNull();
  });
});

describe('buildGrovespecTreeMeta — unresolved blockedBy', () => {
  it('treats non-done targets, out-of-enum statuses, and dangling ids as unresolved; done as resolved', () => {
    const meta = buildGrovespecTreeMeta([
      node('TASK-1', 'root', 'done', {
        children: [
          node('TASK-2', 'done-dep', 'done'),
          node('TASK-3', 'wip-dep', 'implemented'),
          // Out-of-enum verbatim status — conservatively not done.
          node('TASK-4', 'legacy-dep', 'in-progress'),
          node('TASK-5', 'consumer', 'sketch', {
            blockedBy: ['TASK-2', 'TASK-3', 'TASK-4', 'TASK-99'],
          }),
        ],
      }),
    ]);

    expect(meta.unresolvedBlockedBy.get('TASK-5')).toEqual(['TASK-3', 'TASK-4', 'TASK-99']);
  });

  it('omits entries for nodes whose blockers are all done (and for blocker-free nodes)', () => {
    const meta = buildGrovespecTreeMeta([
      node('TASK-1', 'root', 'done', {
        children: [
          node('TASK-2', 'dep', 'done'),
          node('TASK-3', 'consumer', 'sketch', { blockedBy: ['TASK-2'] }),
        ],
      }),
    ]);

    expect(meta.unresolvedBlockedBy.has('TASK-3')).toBe(false);
    expect(meta.unresolvedBlockedBy.size).toBe(0);
  });
});

describe('buildGrovespecTreeMeta — degradation', () => {
  it('returns empty structures for an empty tree', () => {
    const meta = buildGrovespecTreeMeta([]);

    expect(meta.byId.size).toBe(0);
    expect(meta.ordered).toEqual([]);
    expect(meta.unresolvedBlockedBy.size).toBe(0);
  });

  it('keeps the FIRST occurrence on duplicate ids (production buildIndex semantic pin)', () => {
    // A later same-id node must NOT overwrite byId — the mockup META
    // overwrite (last-wins) was a demo side effect and is not mirrored.
    const meta = buildGrovespecTreeMeta([
      node('TASK-1', 'root', 'done', {
        children: [
          node('TASK-2', 'first-occurrence', 'done'),
          node('TASK-3', 'mid', 'sketch', {
            children: [node('TASK-2', 'second-occurrence', 'sketch')],
          }),
          node('TASK-4', 'consumer', 'draft', { blockedBy: ['TASK-2'] }),
        ],
      }),
    ]);

    expect(meta.byId.get('TASK-2')?.node.name).toBe('first-occurrence');
    expect(meta.byId.get('TASK-2')?.depth).toBe(2);
    // The unresolved judgment consumes the first occurrence too: it is done → resolved.
    expect(meta.unresolvedBlockedBy.has('TASK-4')).toBe(false);
    // Document order still records every visited node.
    expect(meta.ordered).toHaveLength(5);
  });
});

describe('buildGrovespecTreeMeta — the finished status (doneStatus)', () => {
  const tree = () => [
    node('TASK-1', 'root', 'built', {
      children: [
        node('TASK-2', 'built-dep', 'built'),
        node('TASK-3', 'wip-dep', 'in-progress'),
        node('TASK-4', 'consumer', 'planned', { blockedBy: ['TASK-2', 'TASK-3'] }),
      ],
    }),
  ];

  it('resolves a blocker at the given finished status (format 2: built)', () => {
    expect(buildGrovespecTreeMeta(tree(), { doneStatus: 'built' }).unresolvedBlockedBy.get('TASK-4')).toEqual(['TASK-3']);
  });

  it('defaults to done, so a built blocker stays unresolved under format-1 reading', () => {
    expect(buildGrovespecTreeMeta(tree()).unresolvedBlockedBy.get('TASK-4')).toEqual(['TASK-2', 'TASK-3']);
  });
});
