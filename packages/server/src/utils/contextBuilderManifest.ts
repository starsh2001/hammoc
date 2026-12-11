/**
 * Story 31.2 / 62.2: normalize a parsed context-builder manifest into a fully-populated,
 * well-typed shape — all variable keys present, arrays defaulted, version pinned. Guards
 * against partial on-disk manifests and hand-edits.
 *
 * Pure, and shared by the context-builder service (reads and writes the manifest) and the
 * guarded baseline (adopts the on-disk manifest as the accepted one) — moved out of the
 * service so the baseline can normalize without importing it (Story 62.2).
 */

import {
  CONTEXT_BUILDER_VARIABLE_IDS,
  createDefaultContextBuilderManifest,
  type ContextBuilderManifest,
  type ContextBuilderVariableId,
} from '@hammoc/shared';

export function normalizeContextBuilderManifest(input: unknown): ContextBuilderManifest {
  const base = createDefaultContextBuilderManifest();
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return base;
  }
  const raw = input as Record<string, unknown>;

  const files = Array.isArray(raw.files)
    ? raw.files.filter((f): f is string => typeof f === 'string')
    : base.files;

  const variables = { ...base.variables };
  if (raw.variables && typeof raw.variables === 'object' && !Array.isArray(raw.variables)) {
    const rv = raw.variables as Record<string, unknown>;
    for (const id of CONTEXT_BUILDER_VARIABLE_IDS) {
      if (typeof rv[id] === 'boolean') variables[id as ContextBuilderVariableId] = rv[id] as boolean;
    }
  }

  const customCommands = Array.isArray(raw.customCommands)
    ? raw.customCommands
        .filter((c): c is Record<string, unknown> => !!c && typeof c === 'object')
        .map((c) => ({
          command: typeof c.command === 'string' ? c.command : '',
          acknowledged: c.acknowledged === true,
        }))
        .filter((c) => c.command.length > 0)
    : base.customCommands;

  const recentCommitsCount =
    typeof raw.recentCommitsCount === 'number' && raw.recentCommitsCount > 0
      ? Math.floor(raw.recentCommitsCount)
      : base.recentCommitsCount;

  return {
    version: 1,
    enabled: raw.enabled === true,
    files,
    variables,
    recentCommitsCount,
    customCommands,
  };
}
