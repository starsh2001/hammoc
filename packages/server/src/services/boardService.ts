/**
 * Story 61.3: a project's board layout — the saved column config (validated, legacy
 * `statusToColumn` migrated) and the saved manual card order. Read by the board REST
 * controller and by the Hammoc board tools, so both place cards in the same columns.
 */

import {
  DEFAULT_BOARD_CONFIG,
  validateBoardCardOrder,
  validateBoardConfig,
  type BoardColumnConfig,
  type BoardConfig,
} from '@hammoc/shared';
import { projectService } from './projectService.js';

// Map legacy status strings to badge IDs for migration
const STATUS_TO_BADGE_ID: Record<string, string> = {
  'Open': 'open',
  'Draft': 'draft',
  'Approved': 'approved',
  'In Progress': 'in-progress',
  'InProgress': 'in-progress',
  'Blocked': 'blocked',
  'Review': 'ready-for-review', // legacy alias
  'Ready for Review': 'ready-for-review',
  'Ready for Done': 'ready-for-done',
  'Done': 'done',
  'Closed': 'closed',
  'Promoted': 'promoted',
};

/**
 * Migrate legacy statusToColumn config to badge-based config.
 * Preserves user's custom columns where valid; maps known statuses to badge IDs.
 */
function migrateStatusToColumn(raw: Record<string, unknown>): BoardConfig {
  const defaultCfg = DEFAULT_BOARD_CONFIG;

  // Try to preserve user's custom columns
  let columns: BoardColumnConfig[] = defaultCfg.columns;
  if (Array.isArray(raw.columns) && raw.columns.length > 0) {
    const validCols = (raw.columns as BoardColumnConfig[]).filter(
      (c) => c && typeof c.id === 'string' && c.id.trim() && typeof c.label === 'string' && c.label.trim(),
    );
    if (validCols.length > 0) {
      columns = validCols;
    }
  }

  const columnIds = new Set(columns.map((c) => c.id));

  // Build badgeToColumn from legacy statusToColumn
  const badgeToColumn: Record<string, string> = { ...defaultCfg.badgeToColumn };
  const statusToColumn = raw.statusToColumn as Record<string, string> | undefined;
  if (statusToColumn && typeof statusToColumn === 'object') {
    for (const [status, colId] of Object.entries(statusToColumn)) {
      const badgeId = STATUS_TO_BADGE_ID[status];
      if (badgeId && columnIds.has(colId)) {
        badgeToColumn[badgeId] = colId;
      }
    }
  }

  // Ensure all badge targets point to valid columns, fall back to first column
  const firstColId = columns[0]?.id ?? 'Open';
  for (const [badge, target] of Object.entries(badgeToColumn)) {
    if (!columnIds.has(target)) {
      badgeToColumn[badge] = firstColId;
    }
  }

  return { columns, badgeToColumn };
}

/**
 * A saved config maps the badges there were when it was saved. Every badge added since — Story
 * BS-55's `todo` · `fixing`, and an older one such as `qa-fixed` for a board saved before it —
 * takes its default column when the saved columns still have it; otherwise it stays unmapped
 * and its cards land in the first column, as before.
 */
function withNewBadges(config: BoardConfig): BoardConfig {
  const columnIds = new Set(config.columns.map((c) => c.id));
  const added = Object.entries(DEFAULT_BOARD_CONFIG.badgeToColumn).filter(
    ([badge, column]) => !Object.prototype.hasOwnProperty.call(config.badgeToColumn, badge) && columnIds.has(column),
  );
  return added.length === 0 ? config : { ...config, badgeToColumn: { ...config.badgeToColumn, ...Object.fromEntries(added) } };
}

export interface BoardLayout {
  config: BoardConfig;
  /** Saved manual arrangement (columnId → ordered item ids). Absent when never arranged or malformed. */
  cardOrder?: Record<string, string[]>;
}

export const boardService = {
  /** The project's board config and card order, as the board screen shows them. */
  async readBoardLayout(projectRoot: string): Promise<BoardLayout> {
    const settings = await projectService.readProjectSettings(projectRoot);
    // Validate persisted config; fall back to default if malformed
    let config = DEFAULT_BOARD_CONFIG;
    if (settings.boardConfig) {
      // Migrate legacy statusToColumn → badgeToColumn
      const raw = settings.boardConfig as unknown as Record<string, unknown>;
      if (raw.statusToColumn && !raw.badgeToColumn) {
        config = migrateStatusToColumn(raw);
      } else {
        const configErrors = validateBoardConfig(settings.boardConfig);
        config = configErrors.length === 0 ? withNewBadges(settings.boardConfig) : DEFAULT_BOARD_CONFIG;
      }
    }
    // Saved manual arrangement (custom sort mode). Malformed persisted data is
    // dropped rather than breaking the whole board payload.
    const cardOrder =
      settings.boardCardOrder && validateBoardCardOrder(settings.boardCardOrder).length === 0
        ? settings.boardCardOrder
        : undefined;
    return { config, ...(cardOrder && { cardOrder }) };
  },
};
