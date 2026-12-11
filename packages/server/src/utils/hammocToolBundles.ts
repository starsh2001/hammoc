/**
 * Story 61.2 — which Hammoc tools a project's sessions see (Epic 61 decision 7, hard
 * constraint 11). Pure: the tool → bundle table is the ledger (`TOOL_BUNDLES`), the grade is
 * the roster (`HAMMOC_MCP_TOOL_GRADES`); this module only combines them with a resolved
 * selection. The settings response's catalog and the MCP server's list filter / call refusal
 * all go through here, so the card's counts and the server's boundary cannot drift.
 */

import { HAMMOC_TOOL_BUNDLE_IDS } from '@hammoc/shared';
import type { HammocToolBundleId, HammocToolCatalog, ResolvedHammocTools } from '@hammoc/shared';
import { TOOL_BUNDLES } from './mcpCoverage.js';
import { HAMMOC_MCP_TOOL_GRADES, type McpToolGrade } from './mcpToolPolicy.js';

/** The two tables this module reads — injectable so a test can add a fake tool without touching the real ones. */
export interface HammocToolTables {
  /** Every registered tool → its grade. */
  grades: ReadonlyMap<string, McpToolGrade | 'existing'>;
  /** Every registered tool → its bundle. */
  bundles: Readonly<Record<string, { bundle: HammocToolBundleId }>>;
}

export const DEFAULT_HAMMOC_TOOL_TABLES: HammocToolTables = { grades: HAMMOC_MCP_TOOL_GRADES, bundles: TOOL_BUNDLES };

/** The bundle a tool belongs to, or undefined when the ledger has no row for it. */
export function bundleOfTool(toolName: string, tables: HammocToolTables = DEFAULT_HAMMOC_TOOL_TABLES): HammocToolBundleId | undefined {
  return tables.bundles[toolName]?.bundle;
}

/**
 * Whether a tool is visible (and callable) under a selection: its bundle is on, and it is not
 * an R5 tool unless the "irreversible changes" switch is on. The 36 pre-Epic-61 tools are
 * `existing` — decided by their bundle alone. A tool with no ledger row is hidden (fail-closed).
 */
export function isHammocToolVisible(
  toolName: string,
  selection: Pick<ResolvedHammocTools, 'bundles' | 'allowIrreversible'>,
  tables: HammocToolTables = DEFAULT_HAMMOC_TOOL_TABLES,
): boolean {
  const bundle = bundleOfTool(toolName, tables);
  if (!bundle || !selection.bundles.includes(bundle)) return false;
  return tables.grades.get(toolName) !== 'R5' || selection.allowIrreversible;
}

/** Tool counts per bundle (and how many of them are R5) — the settings card's numbers. */
export function hammocToolCatalog(tables: HammocToolTables = DEFAULT_HAMMOC_TOOL_TABLES): HammocToolCatalog {
  const bundles = Object.fromEntries(
    HAMMOC_TOOL_BUNDLE_IDS.map((id) => [id, { toolCount: 0, irreversibleCount: 0 }]),
  ) as HammocToolCatalog['bundles'];
  let totalTools = 0;
  for (const [tool, { bundle }] of Object.entries(tables.bundles)) {
    const entry = bundles[bundle];
    if (!entry) continue;
    entry.toolCount += 1;
    if (tables.grades.get(tool) === 'R5') entry.irreversibleCount += 1;
    totalTools += 1;
  }
  return { bundles, totalTools };
}
