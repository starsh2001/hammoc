/**
 * grovespecIssueLink - board issue ↔ GroveSpec node link status (Story BS-42)
 *
 * The board reads an issue's `linkedGrovespecNodes` (written by the agent into
 * the issue file) against the GroveSpec status payload, and derives per-node
 * state plus the "linked work done" verdict that unlocks the manual
 * "Complete Issue" menu. One pure function pair so card, dialog, and menu
 * agree. An unreadable status is never rendered as done OR not-done: the
 * index is null and every link reads 'unknown' (ISSUE-124 principle).
 */

import { isGrovespecV2, type GrovespecAnyStatusResponse, type GrovespecTreeNode } from '@hammoc/shared';

interface IndexedNode {
  name: string;
  status?: string;
  filePath?: string;
}

export interface GrovespecLinkIndex {
  nodes: Map<string, IndexedNode>;
  /** Node ids that are open recheck candidates (`recheck.open[].node`). */
  openRecheck: Set<string>;
  /** False when the recheck ledger could not be read — completion can't be confirmed. */
  recheckReadable: boolean;
  /** The status a finished node carries: `done` (format 1), the record status `built` (format 2). */
  doneStatus: string;
}

export type LinkedNodeState =
  | { id: string; kind: 'unknown' }
  | { id: string; kind: 'missing' }
  | { id: string; kind: 'present'; name: string; status?: string; filePath?: string; recheckOpen: boolean };

export interface IssueLinkStatus {
  nodes: LinkedNodeState[];
  /** Every linked node is in the tree, done (format 2: built), and not an open recheck candidate. */
  complete: boolean;
}

/**
 * Build the lookup from a GroveSpec payload. Null when the payload is absent
 * or the format gate kept the tree unread (`mismatch`/`ambiguous` → the empty
 * skeleton would otherwise turn every link into "not in tree").
 */
export function buildGrovespecLinkIndex(data: GrovespecAnyStatusResponse | null): GrovespecLinkIndex | null {
  if (!data) return null;
  const gate = data.formatVersion?.state;
  if (gate === 'mismatch' || gate === 'ambiguous') return null;

  const nodes = new Map<string, IndexedNode>();
  const walk = (list: GrovespecTreeNode[]) => {
    for (const n of list) {
      nodes.set(n.id, { name: n.name, status: n.status, filePath: n.filePath });
      walk(n.children);
    }
  };
  walk(data.tree);

  // Format 2 keeps no recheck ledger: a node's record status is the whole answer.
  if (isGrovespecV2(data)) return { nodes, openRecheck: new Set(), recheckReadable: true, doneStatus: 'built' };
  const recheck = data.recheck;
  const recheckReadable = !!recheck && recheck.state !== 'broken';
  const openRecheck = new Set(recheckReadable ? recheck.open.map((c) => c.node) : []);
  return { nodes, openRecheck, recheckReadable, doneStatus: 'done' };
}

/** Undefined when the issue has no links; otherwise per-node state + completion. */
export function resolveIssueLinks(
  ids: string[] | undefined,
  index: GrovespecLinkIndex | null,
): IssueLinkStatus | undefined {
  if (!ids || ids.length === 0) return undefined;
  if (!index) {
    return { nodes: ids.map((id) => ({ id, kind: 'unknown' as const })), complete: false };
  }
  const nodes: LinkedNodeState[] = ids.map((id) => {
    const node = index.nodes.get(id);
    if (!node) return { id, kind: 'missing' as const };
    return { id, kind: 'present' as const, ...node, recheckOpen: index.openRecheck.has(id) };
  });
  const complete =
    index.recheckReadable &&
    nodes.every((n) => n.kind === 'present' && n.status === index.doneStatus && !n.recheckOpen);
  return { nodes, complete };
}
