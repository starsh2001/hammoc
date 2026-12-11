// Epic 21: Project Board types (Story 21.1)

export type BoardItemType = 'issue' | 'story' | 'epic';

// Column definition for dynamic board configuration
export interface BoardColumnConfig {
  id: string;
  label: string;
  colorClass: string;
}

// Full board configuration (columns + badge-to-column mapping)
// badgeToColumn maps resolved badge IDs to column IDs (N:1)
export interface BoardConfig {
  columns: BoardColumnConfig[];
  badgeToColumn: Record<string, string>;
}

// Available colors for column customization
export const COLUMN_COLOR_PALETTE = [
  'border-t-gray-400',
  'border-t-indigo-400',
  'border-t-blue-400',
  'border-t-yellow-400',
  'border-t-emerald-500',
  'border-t-red-400',
  'border-t-purple-400',
  'border-t-pink-400',
  'border-t-orange-400',
  'border-t-teal-400',
] as const;

// Default 5-column board configuration
const DEFAULT_BOARD_COLUMNS: BoardColumnConfig[] = [
  { id: 'Open', label: 'Open', colorClass: 'border-t-gray-400' },
  { id: 'ToDo', label: 'To Do', colorClass: 'border-t-indigo-400' },
  { id: 'Doing', label: 'Doing', colorClass: 'border-t-blue-400' },
  { id: 'Review', label: 'Review', colorClass: 'border-t-yellow-400' },
  { id: 'Close', label: 'Close', colorClass: 'border-t-emerald-500' },
];

// Maps badge IDs to column IDs
const DEFAULT_BADGE_TO_COLUMN: Record<string, string> = {
  'open': 'Open',
  'draft': 'ToDo',
  'approved': 'ToDo',
  'in-progress': 'Doing',
  'blocked': 'ToDo',
  'ready-for-review': 'Review',
  'qa-failed': 'Doing',
  'qa-concerns': 'Doing',
  'qa-passed': 'Review',
  'qa-waived': 'Review',
  'qa-fixed': 'Review',
  'ready-for-done': 'Review',
  'done': 'Close',
  'closed': 'Close',
  'promoted': 'Close',
};

export const DEFAULT_BOARD_CONFIG: BoardConfig = {
  columns: DEFAULT_BOARD_COLUMNS,
  badgeToColumn: DEFAULT_BADGE_TO_COLUMN,
};

// Required column IDs that cannot be removed
export const REQUIRED_COLUMN_IDS = ['Open', 'Close'] as const;

export function validateBoardConfig(config: unknown): string[] {
  const errors: string[] = [];

  // Shape guard: ensure config is a well-formed object
  if (typeof config !== 'object' || config === null) {
    return ['Board config must be an object'];
  }
  const cfg = config as Record<string, unknown>;

  if (!Array.isArray(cfg.columns)) {
    return ['Board config must have a columns array'];
  }
  if (typeof cfg.badgeToColumn !== 'object' || cfg.badgeToColumn === null || Array.isArray(cfg.badgeToColumn)) {
    return ['Board config must have a badgeToColumn object'];
  }

  // Shape guard for the elements too — the checks below read `c.id` (RU-09.1.2 v2 #23).
  if ((cfg.columns as unknown[]).some((c) => typeof c !== 'object' || c === null)) {
    return ['Each board column must be an object'];
  }
  const columns = cfg.columns as BoardColumnConfig[];
  const badgeToColumn = cfg.badgeToColumn as Record<string, string>;

  if (columns.length === 0) {
    errors.push('At least one column is required');
  }
  if (columns.length > 10) {
    errors.push('Maximum 10 columns allowed');
  }
  const columnIds = new Set(columns.map((c) => c.id));
  if (columnIds.size !== columns.length) {
    errors.push('Column IDs must be unique');
  }
  for (const requiredId of REQUIRED_COLUMN_IDS) {
    if (!columnIds.has(requiredId)) {
      errors.push(`Required column "${requiredId}" is missing`);
    }
  }
  for (const col of columns) {
    if (!col.id || typeof col.id !== 'string' || !col.id.trim()) {
      errors.push('Column ID cannot be empty');
    }
    if (!col.label || typeof col.label !== 'string' || !col.label.trim()) {
      errors.push('Column label cannot be empty');
    }
  }
  // Validate that all badgeToColumn targets point to existing columns
  for (const [badge, target] of Object.entries(badgeToColumn)) {
    if (!target || !columnIds.has(target)) {
      errors.push(`Badge "${badge}" maps to non-existent column "${target}"`);
    }
  }

  return errors;
}

export interface IssueAttachment {
  filename: string;
  originalName: string;
  mimeType: string;
  size: number;
}

export interface UploadAttachmentResponse {
  attachment: IssueAttachment;
}

export interface BoardItem {
  id: string;
  type: BoardItemType;
  title: string;
  /** Raw status string from the source file (e.g. 'Ready for Review', 'Draft', etc.) */
  status: string;
  description?: string;
  severity?: 'low' | 'medium' | 'high' | 'critical';
  issueType?: 'bug' | 'improvement';
  epicNumber?: number | string;
  storyProgress?: {
    total: number;
    done: number;
  };
  linkedStory?: string;
  linkedEpic?: string;
  /**
   * GroveSpec node ids from the issue file's `## Linked GroveSpec Nodes`
   * section, in file order (Story BS-42). Written by the agent, never through
   * the board API — hence absent from UpdateIssueRequest.
   */
  linkedGrovespecNodes?: string[];
  externalRef?: string;
  /** Latest QA gate decision: 'PASS' | 'CONCERNS' | 'FAIL' | 'WAIVED' */
  gateResult?: string;
  /**
   * qa-fix marker state vs the CURRENT gate: 'applied' (Dev addressed this gate
   * → re-review), 'needed' (QA flagged it, not yet addressed → apply fixes), or
   * undefined (no matching marker → show both actions). Marker-based, not mtime.
   */
  gateFixState?: 'needed' | 'applied';
  /** Project-relative path to the source file (story/epic markdown) */
  filePath?: string;
  attachments?: IssueAttachment[];
  /** File modification time (epoch ms) — used for sorting recently updated items */
  updatedAt?: number;
}

export interface BoardResponse {
  items: BoardItem[];
  config: BoardConfig;
  /** Saved manual card arrangement (columnId → ordered item ids). Absent when never arranged. */
  cardOrder?: Record<string, string[]>;
  /**
   * Set when the BMad story scan failed for a reason other than "not a BMad project"
   * (unreadable `.bmad-core`, `core-config.yaml` parse error). The issues are still
   * returned; the epics/stories are missing. `code` is the scan error's code.
   */
  storyScanError?: { code: string };
}

// Column sort modes. 'custom' renders the saved manual arrangement (boardCardOrder);
// the rest are computed orderings. 'updated-desc' is the historical default.
export const BOARD_SORT_MODES = ['custom', 'severity', 'updated-desc', 'updated-asc'] as const;
export type BoardSortMode = (typeof BOARD_SORT_MODES)[number];

/**
 * Validate a boardCardOrder payload shape: Record<string, string[]>.
 * Returns error strings (empty = valid). Unknown column/item ids are allowed —
 * they are ignored at render time, so stale entries are harmless.
 */
export function validateBoardCardOrder(value: unknown): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return ['boardCardOrder must be an object mapping column ids to arrays of item ids'];
  }
  const errors: string[] = [];
  for (const [columnId, ids] of Object.entries(value)) {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
      errors.push(`Column "${columnId}" must map to an array of item id strings`);
    }
  }
  return errors;
}

export interface CreateIssueRequest {
  title: string;
  description?: string;
  severity?: 'low' | 'medium' | 'high' | 'critical';
  issueType?: 'bug' | 'improvement';
}

// Story 61.3: the board's input vocabularies — the REST controller's validation and the
// Hammoc board tools' input schemas read the same lists.
export const BOARD_ISSUE_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export const BOARD_ISSUE_TYPES = ['bug', 'improvement'] as const;
/** Statuses an issue update or a story status change may set. */
export const BOARD_SETTABLE_STATUSES = [
  'Open',
  'In Progress',
  'InProgress',
  'Ready for Review',
  'Ready for Done',
  'Done',
  'Closed',
  'Promoted',
] as const;

export interface UpdateIssueRequest {
  title?: string;
  description?: string;
  status?: string;
  /** '' clears the field; omitted keeps the stored value. */
  severity?: '' | 'low' | 'medium' | 'high' | 'critical';
  /** '' clears the field; omitted keeps the stored value. */
  issueType?: '' | 'bug' | 'improvement';
  linkedStory?: string;
  linkedEpic?: string;
}
