/**
 * GroveSpec tree display metadata (Epic 42, Story 42.3; moved to @hammoc/shared in Story 61.13 —
 * the Hammoc methodology tools judge the same next steps)
 *
 * Single source of truth for the display-side tree derivations: per-node
 * depth / parent / ancestor chain, DFS pre-order (document order), and the
 * unresolved blocked_by map. The work-tree card and grovespecRecommendations
 * (its blocked derivation) both consume this module so the "unresolved"
 * definition lives in exactly one place — the tree sibling of the
 * grovespecPresentation single-source rule (Story 42.2).
 *
 * Degradation contract: duplicate ids and multiple roots never throw — the
 * first occurrence wins on duplicate ids (the buildIndex production semantic
 * this module absorbed) and every root is walked. The anomalies themselves
 * are already surfaced via parseErrors (Story 42.1), so the display layer
 * stays crash-free instead of re-alerting.
 */

import type { GrovespecTreeNode } from '../types/grovespecStatus.js';

export interface GrovespecNodeMeta {
  node: GrovespecTreeNode;
  parent: GrovespecTreeNode | null;
  /** Root = 1 (server `derived.maxDepth` contract parity). */
  depth: number;
  /** Root-first ancestor chain (excluding self). */
  ancestors: GrovespecTreeNode[];
}

export interface GrovespecTreeMeta {
  /** Keyed by node id — first occurrence wins on duplicates. */
  byId: Map<string, GrovespecNodeMeta>;
  /** DFS pre-order = document order (matches server actionableIds ordering). */
  ordered: GrovespecTreeNode[];
  /**
   * nodeId → blockedBy ids whose target is not done. Dangling ids (no such
   * node) count as unresolved, and the status comparison is a verbatim full
   * match — out-of-enum statuses are conservatively not done (42.1/42.2
   * parity). Nodes with no unresolved ids have no entry.
   */
  unresolvedBlockedBy: Map<string, string[]>;
}

export interface GrovespecTreeMetaOptions {
  /**
   * The status a finished node carries — what resolves a blocker. Format 1's
   * lifecycle ends at `done` (the default); format 2's record status ends at
   * `built`, and its `done`-free vocabulary would otherwise leave every
   * blocker unresolved.
   */
  doneStatus?: string;
}

export function buildGrovespecTreeMeta(
  roots: GrovespecTreeNode[],
  { doneStatus = 'done' }: GrovespecTreeMetaOptions = {},
): GrovespecTreeMeta {
  const byId = new Map<string, GrovespecNodeMeta>();
  const ordered: GrovespecTreeNode[] = [];

  const walk = (
    node: GrovespecTreeNode,
    parent: GrovespecTreeNode | null,
    depth: number,
    ancestors: GrovespecTreeNode[],
  ) => {
    ordered.push(node);
    if (!byId.has(node.id)) {
      byId.set(node.id, { node, parent, depth, ancestors });
    }
    for (const child of node.children) {
      walk(child, node, depth + 1, [...ancestors, node]);
    }
  };
  for (const root of roots) {
    walk(root, null, 1, []);
  }

  // Resolved after the full walk — a blocker can sit later in document order.
  const isDone = (id: string): boolean => byId.get(id)?.node.status === doneStatus;
  const unresolvedBlockedBy = new Map<string, string[]>();
  for (const meta of byId.values()) {
    const unresolved = meta.node.blockedBy.filter((id) => !isDone(id));
    if (unresolved.length > 0) {
      unresolvedBlockedBy.set(meta.node.id, unresolved);
    }
  }

  return { byId, ordered, unresolvedBlockedBy };
}
