import type { HistoryMessage } from '@hammoc/shared';
import { ROOT_BRANCH_KEY } from '@hammoc/shared';

// Re-export for existing consumers
export { ROOT_BRANCH_KEY };

// --- Types ---

export interface BranchPoint {
  total: number;
  current: number;
  /** The key to use in branchSelections (server-provided for server-detected branches) */
  selectionKey?: string;
}

export interface TurnGroup {
  groupId: string;
  messages: HistoryMessage[];
}

// --- Helpers ---

/**
 * Extract base UUID from a split message ID.
 * Split IDs follow patterns: {uuid}-text-{n}, {uuid}-tool-{id}, {uuid}-thinking
 * The first fragment of a split keeps the original {uuid} with no suffix.
 */
export function getBaseUuid(id: string): string {
  const match = id.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-(text-\d+|tool-.+|thinking))?$/);
  return match ? match[1] : id;
}

/**
 * Group consecutive messages that share the same base UUID into turn groups.
 * Messages from a single assistant turn (e.g. text → tool_use → text) are split
 * by the history parser into separate HistoryMessages with IDs like
 * {uuid}, {uuid}-text-1, {uuid}-tool-xxx. This function groups them back so
 * the renderer can wrap them in a single visual container.
 */
export function computeTurnGroups(messages: HistoryMessage[]): TurnGroup[] {
  const groups: TurnGroup[] = [];
  let current: TurnGroup | null = null;

  for (const msg of messages) {
    const baseId = getBaseUuid(msg.id);
    if (current && current.groupId === baseId) {
      current.messages.push(msg);
    } else {
      current = { groupId: baseId, messages: [msg] };
      groups.push(current);
    }
  }

  return groups;
}
