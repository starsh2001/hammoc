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

// --- Helpers ---

// Story 57.3: the split-id → base uuid rule and turn grouping moved to the shared
// package — the server aligns its history window to the same turn groups.
export { getBaseUuid, computeTurnGroups } from '@hammoc/shared';
export type { TurnGroup } from '@hammoc/shared';
