/**
 * RU-01.1.2 v2 verdict regressions (Story 65.4) — #5 duplicated uuid line,
 * #6 notification ahead of user branches, #7 post-compact edit branch;
 * Story 65.7 — #16 branch carrier below turn-end records.
 */
import { describe, it, expect, vi } from 'vitest';
import type { RawJSONLMessage } from '@hammoc/shared';
import { ROOT_BRANCH_KEY } from '@hammoc/shared';
import {
  buildRawMessageTree,
  getDefaultRawBranchSelections,
  getActiveRawBranch,
  groupRawChildrenIntoBranches,
  repairPostCompactParenting,
} from '../messageTree.js';

vi.mock('../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() }),
}));

function msg(
  uuid: string,
  parentUuid: string | null,
  type: 'user' | 'assistant' | 'system',
  timestamp: string,
  extra?: Partial<RawJSONLMessage>,
): RawJSONLMessage {
  return {
    uuid,
    parentUuid: parentUuid ?? undefined,
    type,
    message: { role: type === 'user' ? 'user' : 'assistant', content: `msg-${uuid}` },
    timestamp,
    ...extra,
  } as RawJSONLMessage;
}

const ts = (min: number) => `2026-07-05T10:${String(min).padStart(2, '0')}:00Z`;

function activeUuids(messages: RawJSONLMessage[], selections?: Record<string, number>): string[] {
  const tree = buildRawMessageTree(messages);
  repairPostCompactParenting(tree);
  const { messages: active } = getActiveRawBranch(tree.roots, selections ?? getDefaultRawBranchSelections(tree.roots));
  return active.map((m) => m.uuid);
}

describe('#5 a uuid whose line was written twice is one node', () => {
  it('does not replay the conversation after the duplicated line', () => {
    const b = msg('b', 'a', 'assistant', ts(1));
    const records = [
      msg('a', null, 'user', ts(0)),
      b,
      msg('c', 'b', 'user', ts(2)),
      msg('d', 'c', 'assistant', ts(3)),
      { ...b },
    ];
    const tree = buildRawMessageTree(records);
    expect(tree.nodeMap.get('a')!.children).toHaveLength(1);
    expect(activeUuids(records)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('lists a duplicated root once', () => {
    const a = msg('a', null, 'user', ts(0));
    const tree = buildRawMessageTree([a, msg('b', 'a', 'assistant', ts(1)), { ...a }]);
    expect(tree.roots).toHaveLength(1);
  });
});

describe('#6 a task notification ahead of the user branches is not a branch', () => {
  const notification = (uuid: string, parent: string, t: string): RawJSONLMessage => ({
    ...msg(uuid, parent, 'user', t),
    message: { role: 'user', content: '<task-notification><task-id>t1</task-id><status>completed</status></task-notification>' },
  } as RawJSONLMessage);

  it('folds the leading notification into the first user branch', () => {
    const tree = buildRawMessageTree([
      msg('p', null, 'assistant', ts(0)),
      notification('n', 'p', ts(1)),
      msg('orig', 'p', 'user', ts(2)),
      msg('edit', 'p', 'user', ts(3)),
    ]);
    const branches = groupRawChildrenIntoBranches(tree.nodeMap.get('p')!.children);
    expect(branches.map((b) => b.map((n) => n.message.uuid))).toEqual([['n', 'orig'], ['edit']]);
  });

  it('shows the original conversation on the first branch and counts two branches', () => {
    const records = [
      msg('p', null, 'assistant', ts(0)),
      notification('n', 'p', ts(1)),
      msg('orig', 'p', 'user', ts(2)),
      msg('orig-a', 'orig', 'assistant', ts(3)),
      msg('edit', 'p', 'user', ts(4)),
      msg('edit-a', 'edit', 'assistant', ts(5)),
    ];
    const tree = buildRawMessageTree(records);
    const { branchPoints } = getActiveRawBranch(tree.roots, getDefaultRawBranchSelections(tree.roots));
    expect(Object.values(branchPoints).map((b) => b.total)).toEqual([2]);
    expect(activeUuids(records, { p: 0 })).toEqual(['p', 'n', 'orig', 'orig-a']);
    expect(activeUuids(records)).toEqual(['p', 'edit', 'edit-a']);
  });
});

describe('#7 an edit of misparented post-compact dialogue stays a branch', () => {
  // The SDK parented the post-compact exchange under the pre-compact tail `a1`; the
  // edit resumes at that same `a1`, so the edited copy is written as its sibling there.
  const records = [
    msg('r1', null, 'user', '2026-07-04T11:00:00Z'),
    msg('a1', 'r1', 'assistant', '2026-07-04T11:01:00Z'),
    msg('cb', null, 'system', ts(0), { subtype: 'compact_boundary' }),
    msg('summary', 'cb', 'user', ts(0)),
    msg('orig-u', 'a1', 'user', ts(10)),
    msg('orig-a', 'orig-u', 'assistant', ts(11)),
    msg('edit-u', 'a1', 'user', ts(20)),
    msg('edit-a', 'edit-u', 'assistant', ts(21)),
  ];

  it('attaches the original and the edit side by side at the epoch tail', () => {
    const tree = buildRawMessageTree(records);
    repairPostCompactParenting(tree);
    expect(tree.nodeMap.get('summary')!.children.map((c) => c.message.uuid)).toEqual(['orig-u', 'edit-u']);
    expect(tree.nodeMap.get('orig-a')!.children).toHaveLength(0);
  });

  it('shows one version at a time and lets the branch selector switch them', () => {
    expect(activeUuids(records)).toEqual(['cb', 'summary', 'edit-u', 'edit-a']);
    expect(activeUuids(records, { [ROOT_BRANCH_KEY]: 1, summary: 0 })).toEqual(['cb', 'summary', 'orig-u', 'orig-a']);
  });

  it('still chains a later fragment that resumed elsewhere onto the newest tail', () => {
    const tree = buildRawMessageTree([
      ...records,
      // A later misparented exchange resumed from a different pre-compact assistant.
      msg('r2', null, 'user', '2026-07-04T12:00:00Z'),
      msg('a2', 'r2', 'assistant', '2026-07-04T12:01:00Z'),
      msg('next-u', 'a2', 'user', ts(30)),
      msg('next-a', 'next-u', 'assistant', ts(31)),
    ]);
    repairPostCompactParenting(tree);
    expect(tree.nodeMap.get('edit-a')!.children.map((c) => c.message.uuid)).toEqual(['next-u']);
  });
});

describe('#16 the original branch keeps its pagination when its prompt sits below turn-end records', () => {
  // The engine ends a turn with a prompt-snapshot attachment and a Stop-hook summary,
  // and the next prompt chains onto them; an edit resumes at the assistant itself.
  const records = [
    msg('u1', null, 'user', ts(0)),
    msg('a1', 'u1', 'assistant', ts(1)),
    msg('att', 'a1', 'user', ts(2), { type: 'attachment' } as Partial<RawJSONLMessage>),
    msg('hook', 'att', 'system', ts(3), { subtype: 'stop_hook_summary' }),
    msg('orig', 'hook', 'user', ts(4)),
    msg('orig-a', 'orig', 'assistant', ts(5)),
    msg('orig-att', 'orig-a', 'user', ts(6), { type: 'attachment' } as Partial<RawJSONLMessage>),
    msg('orig-next', 'orig-att', 'user', ts(7)),
    msg('edit1', 'a1', 'user', ts(10)),
    msg('edit1-a', 'edit1', 'assistant', ts(11)),
    msg('edit2', 'a1', 'user', ts(20)),
    msg('edit2-a', 'edit2', 'assistant', ts(21)),
  ];
  const pointsFor = (selections: Record<string, number>) => {
    const tree = buildRawMessageTree(records);
    repairPostCompactParenting(tree);
    return getActiveRawBranch(tree.roots, { ...getDefaultRawBranchSelections(tree.roots), ...selections }).branchPoints;
  };

  it('tags the original prompt, not the branch-point assistant, on the original branch', () => {
    expect(pointsFor({ a1: 0 })).toEqual({ orig: { total: 3, current: 0, selectionKey: 'a1' } });
  });

  it('keeps tagging the edits directly under the assistant', () => {
    expect(pointsFor({ a1: 1 })).toEqual({ edit1: { total: 3, current: 1, selectionKey: 'a1' } });
    expect(pointsFor({})).toEqual({ edit2: { total: 3, current: 2, selectionKey: 'a1' } });
  });

  it('splits and tags a prompt one intermediary (progress, Stop-hook summary) below the branch point', () => {
    for (const between of [
      msg('mid', 'p', 'user', ts(1), { type: 'progress' } as Partial<RawJSONLMessage>),
      msg('mid', 'p', 'system', ts(1), { subtype: 'stop_hook_summary' }),
    ]) {
      const records = [
        msg('p', null, 'assistant', ts(0)),
        between,
        msg('o', 'mid', 'user', ts(2)),
        msg('e', 'p', 'user', ts(3)),
      ];
      const tree = buildRawMessageTree(records);
      expect(getActiveRawBranch(tree.roots, { p: 0 }).branchPoints).toEqual({ o: { total: 2, current: 0, selectionKey: 'p' } });
      // One version at a time — the original and its edit are never shown in sequence.
      expect(activeUuids(records, { p: 0 })).toEqual(['p', 'mid', 'o']);
      expect(activeUuids(records)).toEqual(['p', 'e']);
    }
  });

  it('never tags a later turn prompt below an assistant of the branch', () => {
    // The branch reaches an assistant before any prompt — the prompt below it starts the next turn.
    const tree = buildRawMessageTree([
      msg('p', null, 'assistant', ts(0)),
      msg('att', 'p', 'user', ts(1), { type: 'attachment' } as Partial<RawJSONLMessage>),
      msg('x', 'att', 'assistant', ts(2)),
      msg('later', 'x', 'user', ts(3)),
      msg('e', 'p', 'user', ts(4)),
    ]);
    expect(Object.keys(getActiveRawBranch(tree.roots, { p: 0 }).branchPoints)).not.toContain('later');
  });

  it('skips a task notification folded ahead of the original prompt', () => {
    const tree = buildRawMessageTree([
      msg('p', null, 'assistant', ts(0)),
      {
        ...msg('n', 'p', 'user', ts(1)),
        message: { role: 'user', content: '<task-notification><task-id>t1</task-id></task-notification>' },
      } as RawJSONLMessage,
      msg('o', 'p', 'user', ts(2)),
      msg('e', 'p', 'user', ts(3)),
    ]);
    expect(getActiveRawBranch(tree.roots, { p: 0 }).branchPoints).toEqual({ o: { total: 2, current: 0, selectionKey: 'p' } });
  });
});
