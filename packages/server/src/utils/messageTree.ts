/**
 * Server-side message tree building utilities
 * Story 25.4: Branch-aware Message Pagination
 *
 * Pure functions that work with RawJSONLMessage to build a tree,
 * extract active branch paths, and compute branch points.
 *
 * Every walk here is iterative (an explicit stack, never recursion): a long
 * session is one parent chain thousands of messages deep, and a call frame per
 * message overflowed the call stack — a 3,614-deep session failed to load.
 * Each walk visits nodes in the order the recursive version did, so ties
 * (equal timestamps, duplicated JSONL lines) still resolve the same way.
 */

import type { RawJSONLMessage } from '@hammoc/shared';
import { ROOT_BRANCH_KEY } from '@hammoc/shared';
import { createLogger } from './logger.js';

const log = createLogger('messageTree');

// --- Types ---

export interface RawTreeNode {
  message: RawJSONLMessage;
  children: RawTreeNode[];
}

export interface RawMessageTree {
  roots: RawTreeNode[];
  nodeMap: Map<string, RawTreeNode>;
}

export interface BranchPointInfo {
  total: number;
  current: number;
  /** The key to use in branchSelections when navigating this branch point.
   *  For inner branches: the parent node's UUID. For root-level: ROOT_BRANCH_KEY. */
  selectionKey: string;
}

export interface ActiveBranchResult {
  messages: RawJSONLMessage[];
  branchPoints: Record<string, BranchPointInfo>;
}

// --- Helpers ---

/** Message types that participate in the conversation tree for branch selection */
const CONVERSATION_TYPES = new Set(['user', 'assistant', 'system']);

/**
 * Whether a root node should participate in conversation-root selection.
 * A root qualifies if it IS a conversation type, or if its subtree contains at
 * least one conversation-type descendant. Pure attachment/metadata orphan chains
 * (e.g. deferred_tools_delta whose parent was pruned by compaction) are excluded
 * so they don't inflate the root count and cause "viewing a previous branch".
 */
export function isConversationRoot(node: RawTreeNode): boolean {
  return someInSubtree(node, (n) => CONVERSATION_TYPES.has(n.message.type));
}

/** Whether any node of the subtree, the node itself included, passes `test`. */
function someInSubtree(node: RawTreeNode, test: (n: RawTreeNode) => boolean): boolean {
  const stack = [node];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (test(n)) return true;
    for (const c of n.children) stack.push(c);
  }
  return false;
}

/**
 * Detect task-notification user messages injected by background tasks.
 * These are user-type messages whose content starts with <task-notification> —
 * they should not count as branch-creating user messages since they are
 * system-injected and can arrive concurrently with real user input.
 */
/**
 * The newest compact epoch's root (its compact_boundary) — the epoch a compacted
 * conversation continues in. Null when there is no compact or it is the only
 * conversation root (nothing before it to tell apart).
 */
function findNewestCompactRoot(roots: RawTreeNode[]): RawTreeNode | null {
  const conversationRoots = roots.filter((r) => isConversationRoot(r));
  if (conversationRoots.length <= 1) return null;
  return conversationRoots
    .filter((r) => r.message.type === 'system' && r.message.subtype === 'compact_boundary')
    .reduce<RawTreeNode | null>((best, r) =>
      !best || (r.message.timestamp || '') > (best.message.timestamp || '') ? r : best, null);
}

function isTaskNotification(node: RawTreeNode): boolean {
  const content = node.message.message?.content;
  if (typeof content === 'string') return content.trimStart().startsWith('<task-notification>');
  if (Array.isArray(content)) {
    const first = content.find((c): c is { type: 'text'; text: string } => c.type === 'text');
    return first?.text?.trimStart().startsWith('<task-notification>') ?? false;
  }
  return false;
}

/**
 * Extract base UUID from a potentially split message UUID.
 * Split IDs follow patterns: {uuid}-text-{n}, {uuid}-tool-{id}, {uuid}-thinking
 */
function getBaseUuid(uuid: string): string {
  const match = uuid.match(
    /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-(text-\d+|tool-.+|thinking))?$/,
  );
  return match ? match[1] : uuid;
}

/**
 * How many records deep a walk below a branch may go through the records the
 * engine writes between an answer and the next prompt (attachments, progress,
 * hook summaries). Shared by branch counting and branch-carrier lookup so the
 * two never disagree about what a branch starts with.
 */
const INTERMEDIARY_WALK_DEPTH = 10;

/**
 * The person's message a branch starts with — the message that carries the
 * branch's pagination (the chat view draws branch controls on user bubbles).
 *
 * Level order from the branch's own nodes down through the records between an
 * answer and the next prompt: the engine can write an attachment (prompt
 * snapshot) and a system Stop-hook summary there, so the original prompt sits
 * two levels below the branch point while an edit (resumed at the assistant)
 * sits right under it. The walk never descends past an assistant or a user
 * message — below them is a later turn, whose prompt must not be picked.
 * Task notifications are skipped, as branch counting skips them.
 */
function findBranchLeadUser(branch: RawTreeNode[]): RawTreeNode | undefined {
  let level = branch;
  for (let depth = 0; depth <= INTERMEDIARY_WALK_DEPTH && level.length > 0; depth++) {
    const lead = level.find((n) => n.message.type === 'user' && !isTaskNotification(n));
    if (lead) return lead;
    level = level
      .filter((n) => n.message.type !== 'user' && n.message.type !== 'assistant')
      .flatMap((n) => n.children);
  }
  return undefined;
}

/**
 * Group children into logical branches by UUID prefix.
 * A true branch exists only when there are multiple user-type groups.
 * Mirrors client-side groupChildrenIntoBranches logic.
 */
export function groupRawChildrenIntoBranches(children: RawTreeNode[]): RawTreeNode[][] {
  // Step 1: group split fragments by base UUID
  const groups: Map<string, RawTreeNode[]> = new Map();
  for (const child of children) {
    const base = getBaseUuid(child.message.uuid);
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base)!.push(child);
  }
  const uuidGroups = Array.from(groups.values());

  if (uuidGroups.length <= 1) return uuidGroups;

  // Step 2: detect true branches — only user-type groups count.
  // A group "leads to a user" if the person's message it starts with is found
  // by the same walk that later tags it (findBranchLeadUser — through
  // attachments, progress and system records such as the Stop-hook summary the
  // original prompt chains onto, while an edit resumed at the assistant sits
  // right under it) OR if it contains a non-conversation intermediary whose
  // subtree contains any conversation node (user → attachment → attachment →
  // assistant, normal flow through attachments).
  function hasConversationDescendant(n: RawTreeNode, depth: number): boolean {
    if (depth > INTERMEDIARY_WALK_DEPTH) return false;
    if (CONVERSATION_TYPES.has(n.message.type)) return true;
    return n.children.some((c) => hasConversationDescendant(c, depth + 1));
  }
  function groupLeadsToUser(g: RawTreeNode[]): boolean {
    return findBranchLeadUser(g) !== undefined ||
      g.some((n) => !CONVERSATION_TYPES.has(n.message.type) && hasConversationDescendant(n, 0));
  }
  const userGroupCount = uuidGroups.filter(groupLeadsToUser).length;

  if (userGroupCount <= 1) {
    // No real branches — all children are sequential flow
    return [children];
  }

  // Multiple user groups = true branch point.
  // Fold non-user groups into the nearest preceding user group; groups ahead of
  // the first user group (a task notification that raced the user's input) fold
  // into the first one — they are not a branch of their own.
  const branches: RawTreeNode[][] = [];
  let leading: RawTreeNode[] = [];
  for (const group of uuidGroups) {
    if (groupLeadsToUser(group)) {
      branches.push([...leading, ...group]);
      leading = [];
    } else if (branches.length > 0) {
      branches[branches.length - 1].push(...group);
    } else {
      leading.push(...group);
    }
  }
  return branches;
}

// --- Core Functions ---

/**
 * Build a raw message tree from JSONL messages using parentUuid links.
 * Handles orphans (missing parent) and circular references defensively.
 */
export function buildRawMessageTree(messages: RawJSONLMessage[]): RawMessageTree {
  const nodeMap = new Map<string, RawTreeNode>();
  const roots: RawTreeNode[] = [];

  // Phase 1: Create all nodes
  for (const msg of messages) {
    nodeMap.set(msg.uuid, { message: msg, children: [] });
  }

  // Phase 2: Link parent→children, detect orphans — once per NODE, not per line:
  // a JSONL line written twice (same uuid) is one node, and linking it per line
  // listed it twice under its parent, replaying everything after it twice.
  for (const node of nodeMap.values()) {
    const msg = node.message;
    if (!msg.parentUuid) {
      roots.push(node);
    } else {
      const parent = nodeMap.get(msg.parentUuid);
      if (!parent) {
        log.warn(`Orphan message "${msg.uuid}" references non-existent parent "${msg.parentUuid}", treating as root`);
        roots.push(node);
      } else {
        parent.children.push(node);
      }
    }
  }

  // Phase 3: Detect circular references
  const visited = new Set<string>();
  const inStack = new Set<string>();

  // Depth-first; a child still on the open path closes a cycle — that link is cut.
  function detectCycle(start: RawTreeNode): void {
    if (visited.has(start.message.uuid)) return;
    visited.add(start.message.uuid);
    inStack.add(start.message.uuid);

    // `children` is the list as it was on entry: a cut replaces node.children,
    // and the walk carries on over the original list.
    const stack = [{ node: start, children: start.children, i: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame.i === frame.children.length) {
        inStack.delete(frame.node.message.uuid);
        stack.pop();
        continue;
      }
      const child = frame.children[frame.i++];
      if (inStack.has(child.message.uuid)) {
        log.warn(`Circular reference detected at "${child.message.uuid}", breaking link and treating as root`);
        frame.node.children = frame.node.children.filter((c) => c !== child);
        roots.push(child);
      } else if (!visited.has(child.message.uuid)) {
        visited.add(child.message.uuid);
        inStack.add(child.message.uuid);
        stack.push({ node: child, children: child.children, i: 0 });
      }
    }
  }

  for (const root of [...roots]) {
    detectCycle(root);
  }

  // Phase 3b: Promote unvisited nodes (rootless cycles)
  for (const node of nodeMap.values()) {
    if (!visited.has(node.message.uuid)) {
      log.warn(`Unreachable node "${node.message.uuid}" promoted to root`);
      roots.push(node);
      detectCycle(node);
    }
  }

  return { roots, nodeMap };
}

/**
 * Find default branch selections by tracing from the newest leaf to root.
 * Returns a Record<string, number> mapping branch point UUIDs to selected indices.
 */
export function getDefaultRawBranchSelections(roots: RawTreeNode[]): Record<string, number> {
  const selections: Record<string, number> = {};
  if (roots.length === 0) return selections;

  // Find newest leaf
  let newestLeaf: RawTreeNode | null = null;
  let newestTime = '';

  function considerLeaf(node: RawTreeNode): void {
    const ts = node.message.timestamp || '';
    if (ts > newestTime || !newestLeaf) {
      newestTime = ts;
      newestLeaf = node;
    }
  }

  // Post-order: a node is judged after its subtree, which reports whether it
  // held a conversation-type leaf.
  function findLeaves(root: RawTreeNode): void {
    const stack: { node: RawTreeNode; children: RawTreeNode[]; i: number; foundConvLeaf: boolean }[] = [];
    // A leaf is judged on arrival and its verdict returned; any other node
    // opens a frame (undefined).
    function enter(node: RawTreeNode): boolean | undefined {
      const branches = groupRawChildrenIntoBranches(node.children);
      if (branches.length === 0) {
        // Only consider conversation-relevant types (user, assistant, system) as
        // leaf candidates. Metadata types (queue-operation, file-history-snapshot,
        // progress, last-prompt) are often isolated roots with no children — if
        // their timestamp is newer than the last conversation message they would
        // be incorrectly selected, causing getActiveRawBranch to pick an empty root.
        if (!CONVERSATION_TYPES.has(node.message.type)) return false;
        considerLeaf(node);
        return true;
      }
      stack.push({ node, children: branches.flat(), i: 0, foundConvLeaf: false });
      return undefined;
    }

    enter(root);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame.i < frame.children.length) {
        if (enter(frame.children[frame.i++])) frame.foundConvLeaf = true;
        continue;
      }
      stack.pop();
      const isConversation = CONVERSATION_TYPES.has(frame.node.message.type);
      // If no conversation-type leaf was found in the subtree but this node
      // itself is a conversation type, treat it as an effective leaf.
      // This handles compact epochs where the deepest conversation node
      // (e.g. user) only has non-conversation children (e.g. attachment).
      if (!frame.foundConvLeaf && isConversation) considerLeaf(frame.node);
      if ((frame.foundConvLeaf || isConversation) && stack.length > 0) {
        stack[stack.length - 1].foundConvLeaf = true;
      }
    }
  }

  for (const root of roots) {
    findLeaves(root);
  }

  // When a compact_boundary exists, check whether post-compact messages in
  // non-compact trees represent real conversation or just compaction artifacts.
  // Compaction artifacts (/compact command echo, stdout) are all user-type
  // messages — they never include an assistant response. Real conversation
  // always produces at least one assistant message. If no post-compact
  // assistant exists outside the compact epoch, redirect to the compact epoch.
  const newestCompactRoot = findNewestCompactRoot(roots);

  if (newestCompactRoot && newestLeaf) {
    const compactTs = newestCompactRoot.message.timestamp || '';
    const hasPostCompactDialogue = roots.some((root) => root !== newestCompactRoot
      && someInSubtree(root, (n) => n.message.type === 'assistant' && (n.message.timestamp || '') > compactTs));

    if (!hasPostCompactDialogue) {
      newestLeaf = null;
      newestTime = '';
      findLeaves(newestCompactRoot);
    }
  }

  if (!newestLeaf) return selections;

  // Build parent map for reverse traversal — each child is recorded on the way
  // down, so a node listed under two parents keeps the one reached last.
  const parentMap = new Map<string, RawTreeNode>();
  for (const root of roots) {
    const stack = [{ node: root, i: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame.i === frame.node.children.length) {
        stack.pop();
        continue;
      }
      const child = frame.node.children[frame.i++];
      parentMap.set(child.message.uuid, frame.node);
      stack.push({ node: child, i: 0 });
    }
  }

  // Walk up from leaf
  let current: RawTreeNode | null = newestLeaf;
  while (current) {
    const parent = parentMap.get(current.message.uuid);
    if (parent) {
      const branches = groupRawChildrenIntoBranches(parent.children);
      if (branches.length > 1) {
        const branchIdx = branches.findIndex((branch) =>
          branch.some((n) => n.message.uuid === current!.message.uuid),
        );
        if (branchIdx >= 0) {
          selections[parent.message.uuid] = branchIdx;
        }
      }
    } else {
      // current is a root — check multi-root selection
      // Use conversation-relevant roots only (matching getActiveRawBranch)
      const convRoots = roots.filter((r) =>
        isConversationRoot(r),
      );
      if (convRoots.length > 1) {
        const rootIdx = convRoots.indexOf(current);
        if (rootIdx >= 0) {
          selections[ROOT_BRANCH_KEY] = rootIdx;
        }
      }
    }
    current = parent || null;
  }

  return selections;
}

/**
 * Extract the active branch as a flat RawJSONLMessage array,
 * following branch selections. Unselected branch points default to last (newest) branch.
 * Also computes branchPoints info for the response.
 */
export function getActiveRawBranch(
  roots: RawTreeNode[],
  branchSelections: Record<string, number>,
): ActiveBranchResult {
  const messages: RawJSONLMessage[] = [];
  const branchPoints: Record<string, BranchPointInfo> = {};

  if (roots.length === 0) return { messages, branchPoints };

  // Handle multi-root
  // Filter to conversation-relevant roots: roots that either have children
  // (part of a conversation chain) or are displayable types (user/assistant/system).
  // Isolated metadata roots (queue-operation, file-history-snapshot, progress
  // without children, last-prompt) are noise and must not participate in
  // branch selection — otherwise they inflate the root count and cause the
  // wrong root to be selected as the active conversation epoch.
  let activeRoots: RawTreeNode[];
  const conversationRoots = roots.filter((r) =>
    isConversationRoot(r),
  );

  if (conversationRoots.length > 1) {
    const userRootCount = conversationRoots.filter((r) => r.message.type === 'user').length;
    const hasCompactBoundary = conversationRoots.some(
      (r) => r.message.type === 'system' && r.message.subtype === 'compact_boundary',
    );

    if (userRootCount > 1 || hasCompactBoundary) {
      const selectedIdx = branchSelections[ROOT_BRANCH_KEY] ?? conversationRoots.length - 1;
      const clampedIdx = Math.max(0, Math.min(selectedIdx, conversationRoots.length - 1));
      const selectedRoot = conversationRoots[clampedIdx];
      const rootKey = selectedRoot.message.type === 'user' ? selectedRoot.message.uuid : ROOT_BRANCH_KEY;
      branchPoints[rootKey] = { total: conversationRoots.length, current: clampedIdx, selectionKey: ROOT_BRANCH_KEY };
      activeRoots = [selectedRoot];
    } else {
      // Sequential orphan roots — display all conversation roots
      activeRoots = conversationRoots;
    }
  } else {
    // 0 or 1 conversation root — traverse all conversation roots (+ metadata
    // roots with children, already included via the filter)
    activeRoots = conversationRoots.length > 0 ? conversationRoots : roots;
  }

  // Pre-order; children are pushed in reverse so they pop in order.
  const stack = activeRoots.slice().reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    messages.push(node.message);

    const branches = groupRawChildrenIntoBranches(node.children);
    if (branches.length === 0) continue;

    let next = branches[0];
    if (branches.length > 1) {
      const selectedIdx = branchSelections[node.message.uuid] ?? branches.length - 1;
      const clampedIdx = Math.max(0, Math.min(selectedIdx, branches.length - 1));

      // Tag the person's message the selected branch starts with — found by the
      // same walk through intermediary records that counted it as a branch.
      const selectedBranch = branches[clampedIdx];
      const firstUserInBranch = findBranchLeadUser(selectedBranch);
      const branchKey = firstUserInBranch ? firstUserInBranch.message.uuid : node.message.uuid;
      branchPoints[branchKey] = { total: branches.length, current: clampedIdx, selectionKey: node.message.uuid };

      next = selectedBranch;
    }
    for (let i = next.length - 1; i >= 0; i--) stack.push(next[i]);
  }

  return { messages, branchPoints };
}

/**
 * Find branch selections that lead to a specific message UUID.
 * Returns a branchSelections record suitable for getActiveRawBranch,
 * or null if the UUID is not found in the tree.
 */
export function findBranchSelectionsForUuid(
  roots: RawTreeNode[],
  targetUuid: string,
): Record<string, number> | null {
  // Depth-first in branch order with the open path on the stack: the first time
  // the target is reached, the path's forks are the selections — the first
  // branch, then the first child, whose subtree holds the target, at every level.
  function selectionsToTarget(root: RawTreeNode): Record<string, number> | null {
    if (root.message.uuid === targetUuid) return {};
    const path = [{ node: root, branches: groupRawChildrenIntoBranches(root.children), b: 0, c: 0 }];
    while (path.length > 0) {
      const step = path[path.length - 1];
      if (step.b === step.branches.length) {
        path.pop();
        continue;
      }
      const branch = step.branches[step.b];
      if (step.c === branch.length) {
        step.b++;
        step.c = 0;
        continue;
      }
      const child = branch[step.c++];
      if (child.message.uuid === targetUuid) {
        const selections: Record<string, number> = {};
        for (const { node, branches, b } of path) {
          if (branches.length > 1) selections[node.message.uuid] = b;
        }
        return selections;
      }
      path.push({ node: child, branches: groupRawChildrenIntoBranches(child.children), b: 0, c: 0 });
    }
    return null;
  }

  // Handle multi-root: check which root tree contains the target
  const conversationRoots = roots.filter((r) =>
    isConversationRoot(r),
  );
  if (conversationRoots.length > 1) {
    for (let i = 0; i < conversationRoots.length; i++) {
      const selections = selectionsToTarget(conversationRoots[i]);
      if (selections) return { [ROOT_BRANCH_KEY]: i, ...selections };
    }
    return null;
  }

  const searchRoots = conversationRoots.length > 0 ? conversationRoots : roots;
  for (const root of searchRoots) {
    const selections = selectionsToTarget(root);
    if (selections) return selections;
  }
  return null;
}

/**
 * Repair post-compact dialogue that the SDK misparented under the pre-compact
 * tree. After /compact, the SDK may resume from the JSONL tail (which is in the
 * pre-compact tree), causing new user→assistant exchanges to land there instead
 * of the compact epoch. This function detects such dialogue and re-parents it
 * under the compact epoch's summary, so the tree structure matches the user's
 * intent: compact summary + new conversation in one epoch.
 *
 * Dialogue heads are identified structurally: a post-compact user message whose
 * children (through non-conversation intermediaries like attachments) include a
 * post-compact assistant response. This distinguishes real dialogue from compact
 * command artifacts (cmd-stdout etc.), which never produce assistant responses
 * through direct paths.
 *
 * Mutates the tree in memory only — the on-disk JSONL is not affected.
 */
export function repairPostCompactParenting(tree: RawMessageTree): void {
  const { roots, nodeMap } = tree;

  const newestCompactRoot = findNewestCompactRoot(roots);
  if (!newestCompactRoot) return;

  const compactTs = newestCompactRoot.message.timestamp || '';

  const summaryNode = newestCompactRoot.children.find(
    (c) => CONVERSATION_TYPES.has(c.message.type),
  );
  if (!summaryNode) return;

  // Looks through non-conversation intermediaries only.
  function hasDirectAssistantChild(node: RawTreeNode): boolean {
    const stack = [node];
    while (stack.length > 0) {
      for (const child of stack.pop()!.children) {
        if (child.message.type === 'assistant' && (child.message.timestamp || '') > compactTs) {
          return true;
        }
        if (!CONVERSATION_TYPES.has(child.message.type)) stack.push(child);
      }
    }
    return false;
  }

  // Pre-order; a head's own subtree is not searched further.
  function collectDialogueHeads(root: RawTreeNode, heads: RawTreeNode[]): void {
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.message.type === 'user'
          && (node.message.timestamp || '') > compactTs
          && hasDirectAssistantChild(node)) {
        heads.push(node);
        continue;
      }
      for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
    }
  }

  // Collect all misparented dialogue heads across non-compact trees.
  const heads: RawTreeNode[] = [];
  for (const root of roots) {
    if (root === newestCompactRoot) continue;
    collectDialogueHeads(root, heads);
  }
  if (heads.length === 0) return;

  // Chronological order so multiple fragments chain in the right sequence.
  heads.sort((a, b) => (a.message.timestamp || '').localeCompare(b.message.timestamp || ''));

  // Find the newest leaf within a subtree — where the next fragment should attach.
  function newestLeaf(node: RawTreeNode): RawTreeNode {
    // Only leaves (childless nodes) are attach candidates. Seeding `best` with
    // the start node and comparing with `>` would return the (non-leaf) start
    // node whenever every leaf shares its timestamp — e.g. a summary whose
    // timestamp equals the compact_boundary — attaching the fragment as a
    // sibling of the summary instead of at the tail.
    let best: RawTreeNode | null = null;
    let bestTs = '';
    // Pre-order, so leaves are met in the same order as a recursive walk.
    const stack = [node];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (n.children.length === 0) {
        const ts = n.message.timestamp || '';
        if (best === null || ts > bestTs) { best = n; bestTs = ts; }
        continue;
      }
      for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
    }
    return best ?? node;
  }

  // The assistant a head's turn resumed from — the nearest assistant ancestor.
  // An edit resumes at the same assistant as the message it replaces, so heads
  // sharing it are alternatives (an edit branch), not consecutive fragments.
  function resumedFrom(head: RawTreeNode): string | null {
    const seen = new Set<string>();
    let uuid = head.message.parentUuid;
    while (uuid && !seen.has(uuid)) {
      seen.add(uuid);
      const node = nodeMap.get(uuid);
      if (!node) return null;
      if (node.message.type === 'assistant') return uuid;
      uuid = node.message.parentUuid;
    }
    return null;
  }

  // Attach each fragment to the TAIL of the compact epoch, chaining linearly.
  // Appending directly to the summary's children would make a fragment a sibling
  // of any dialogue already continued inside the epoch, which the branch grouper
  // would misread as an edit branch (creating a phantom branch point). Heads that
  // resumed from the same assistant attach side by side at one point instead, so
  // an edit made after the compact stays a branch rather than reading as a
  // continuation of the message it replaced.
  const attachPointByResume = new Map<string, RawTreeNode>();
  let tail = newestCompactRoot;
  for (const head of heads) {
    const resume = resumedFrom(head);
    const attachPoint = (resume && attachPointByResume.get(resume)) || newestLeaf(tail);
    // Never attach a head inside its own subtree: it would become its own
    // descendant — a cycle no walk in this file ever leaves.
    if (someInSubtree(head, (n) => n === attachPoint)) {
      log.warn(`Dialogue head "${head.message.uuid}" already leads to the attach point, leaving it in place`);
      continue;
    }
    const parent = head.message.parentUuid ? nodeMap.get(head.message.parentUuid) : null;
    if (parent) {
      parent.children = parent.children.filter((c) => c !== head);
    } else {
      // The head was itself a root (parentless, or an orphan promoted at build
      // time — e.g. its parent line was stripped from the JSONL). Detach it from
      // the root list too, or the node stays reachable TWICE — as a root AND
      // under the epoch: the export walks every conversation root (duplicated
      // content), and the extra root re-inflates the root count into the phantom
      // "previous branch" selector this repair exists to prevent.
      const rootIdx = roots.indexOf(head);
      if (rootIdx !== -1) roots.splice(rootIdx, 1);
    }
    attachPoint.children.push(head);
    if (resume) attachPointByResume.set(resume, attachPoint);
    // The next fragment follows the newest leaf of everything attached here.
    tail = attachPoint;
  }
}

/**
 * SR-D v2 verify5 N-2: the uuids of post-compact records still outside the newest
 * compact epoch after repairPostCompactParenting — the /compact artifacts and an
 * unanswered user message the SDK hung on the pre-compact tail. The conversation was
 * in the compact epoch when they were written, yet the view of it never holds them.
 * A post-compact answer outside the epoch (dialogue the repair could not move) keeps
 * that tree a live conversation — the default view goes there — so nothing is stranded.
 */
export function strandedPostCompactUuids(tree: RawMessageTree): Set<string> {
  const stranded = new Set<string>();
  const newestCompactRoot = findNewestCompactRoot(tree.roots);
  if (!newestCompactRoot) return stranded;
  const compactTs = newestCompactRoot.message.timestamp || '';
  for (const root of tree.roots) {
    if (root === newestCompactRoot) continue;
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if ((node.message.timestamp || '') > compactTs) {
        if (node.message.type === 'assistant') return new Set();
        stranded.add(node.message.uuid);
      }
      for (const child of node.children) stack.push(child);
    }
  }
  return stranded;
}
