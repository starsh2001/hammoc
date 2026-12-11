/**
 * Story 61.2 (Epic 61 decision 7): the Hammoc built-in tool bundles a project turns on or off.
 *
 * The bundle list (id · group · tags) lives here so the screen and the server read the same
 * list. WHICH tool belongs to which bundle is decided in ONE place only — the server ledger
 * (`server/src/utils/mcpCoverage.ts` `TOOL_BUNDLES`, hard constraint 11).
 *
 * A selection is stored as a preset name or a custom list (SM decision 2): a preset is
 * expanded at read time, so a project on `all` (Hami) also gets a bundle added by a later
 * story; a custom list keeps a later bundle off until a person turns it on.
 */

export const HAMMOC_TOOL_BUNDLE_GROUPS = ['daily', 'admin'] as const;
export type HammocToolBundleGroup = (typeof HAMMOC_TOOL_BUNDLE_GROUPS)[number];

/** Character tags shown on the card (display only — they decide nothing). */
export const HAMMOC_TOOL_BUNDLE_TAGS = ['read', 'change', 'cross-project', 'permission', 'code-exec', 'global'] as const;
export type HammocToolBundleTag = (typeof HAMMOC_TOOL_BUNDLE_TAGS)[number];

export interface HammocToolBundleDef {
  id: string;
  group: HammocToolBundleGroup;
  tags: readonly HammocToolBundleTag[];
}

/** The 15 bundles in card order (Story 61.2 SM decision 1). Ids are fixed — never rename one. */
export const HAMMOC_TOOL_BUNDLES = [
  { id: 'status-read', group: 'daily', tags: ['read'] },
  { id: 'delegate', group: 'daily', tags: ['change', 'cross-project'] },
  { id: 'runner', group: 'daily', tags: ['change'] },
  { id: 'schedule', group: 'daily', tags: ['change'] },
  { id: 'snippet', group: 'daily', tags: ['change'] },
  { id: 'backup', group: 'daily', tags: ['change'] },
  { id: 'project-create-move', group: 'daily', tags: ['change'] },
  { id: 'board', group: 'daily', tags: ['change', 'cross-project'] },
  { id: 'session-tidy', group: 'daily', tags: ['change'] },
  // Story 61.13: the dashboard's next-step run sits here too, so the card also tags it a change.
  { id: 'methodology-read', group: 'daily', tags: ['read', 'change'] },
  { id: 'conversation-flow', group: 'admin', tags: ['change', 'cross-project', 'permission'] },
  { id: 'project-admin', group: 'admin', tags: ['change', 'permission'] },
  { id: 'git-read', group: 'admin', tags: ['read', 'cross-project'] },
  { id: 'settings', group: 'admin', tags: ['change', 'permission', 'global'] },
  { id: 'harness', group: 'admin', tags: ['change', 'code-exec', 'global'] },
] as const satisfies readonly HammocToolBundleDef[];

export type HammocToolBundleId = (typeof HAMMOC_TOOL_BUNDLES)[number]['id'];

export const HAMMOC_TOOL_BUNDLE_IDS: readonly HammocToolBundleId[] = HAMMOC_TOOL_BUNDLES.map((b) => b.id);

export function isHammocToolBundleId(value: unknown): value is HammocToolBundleId {
  return typeof value === 'string' && (HAMMOC_TOOL_BUNDLE_IDS as readonly string[]).includes(value);
}

export const HAMMOC_TOOL_PRESETS = ['all', 'standard', 'off'] as const;
export type HammocToolPreset = (typeof HAMMOC_TOOL_PRESETS)[number];

/**
 * The stored value — project `hammocToolsOverride` / global `hammocToolsDefault`. A custom
 * list may name an id that is not defined (any more); it is ignored when resolved.
 */
export type HammocToolSelection =
  | { preset: HammocToolPreset }
  | { preset: 'custom'; bundles: string[]; allowIrreversible: boolean };

/** What a selection means: the bundles that are on + the "irreversible changes" switch. */
export interface ResolvedHammocTools {
  /** The preset the bundles + switch match, or 'custom' when they match none. */
  preset: HammocToolPreset | 'custom';
  /** Bundles that are on, in definition order. */
  bundles: HammocToolBundleId[];
  /** On → R5 (delete / undo) tools in an enabled bundle are visible too. */
  allowIrreversible: boolean;
  /** Which level of the project → global → default chain the value came from. */
  source: 'project' | 'global' | 'default';
}

/** Upper bound on a custom list — far above the defined count, only a guard against a junk payload. */
const MAX_CUSTOM_BUNDLES = 64;
const MAX_BUNDLE_ID_LENGTH = 64;

/**
 * A clean copy of a well-shaped selection (extra keys dropped), or undefined when the value is
 * not one of the four shapes. Used by both PATCH validators and the resolver.
 */
export function normalizeHammocToolSelection(value: unknown): HammocToolSelection | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if ((HAMMOC_TOOL_PRESETS as readonly unknown[]).includes(v.preset)) {
    return { preset: v.preset as HammocToolPreset };
  }
  if (v.preset !== 'custom') return undefined;
  if (typeof v.allowIrreversible !== 'boolean') return undefined;
  if (!Array.isArray(v.bundles) || v.bundles.length > MAX_CUSTOM_BUNDLES) return undefined;
  if (!v.bundles.every((id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_BUNDLE_ID_LENGTH)) {
    return undefined;
  }
  return { preset: 'custom', bundles: [...new Set(v.bundles as string[])], allowIrreversible: v.allowIrreversible };
}

export function isHammocToolSelection(value: unknown): value is HammocToolSelection {
  return normalizeHammocToolSelection(value) !== undefined;
}

const DAILY_BUNDLE_IDS: readonly HammocToolBundleId[] = HAMMOC_TOOL_BUNDLES.filter((b) => b.group === 'daily').map((b) => b.id);

/** Expand a well-shaped selection to its bundles (definition order) and switch. */
function expand(selection: HammocToolSelection): { bundles: HammocToolBundleId[]; allowIrreversible: boolean } {
  switch (selection.preset) {
    case 'all':
      return { bundles: [...HAMMOC_TOOL_BUNDLE_IDS], allowIrreversible: true };
    case 'standard':
      return { bundles: [...DAILY_BUNDLE_IDS], allowIrreversible: false };
    case 'off':
      return { bundles: [], allowIrreversible: false };
    case 'custom': {
      const picked = new Set(selection.bundles);
      return { bundles: HAMMOC_TOOL_BUNDLE_IDS.filter((id) => picked.has(id)), allowIrreversible: selection.allowIrreversible };
    }
  }
}

/**
 * Which preset a bundle set + switch matches, else 'custom' — the screen shows this instead of
 * computing its own. No bundles is `off` whatever the switch says (the visible tools are the same).
 */
export function matchHammocToolPreset(bundles: Iterable<string>, allowIrreversible: boolean): HammocToolPreset | 'custom' {
  const on = new Set<string>([...bundles].filter(isHammocToolBundleId));
  const same = (ids: readonly string[]) => on.size === ids.length && ids.every((id) => on.has(id));
  if (on.size === 0) return 'off';
  if (allowIrreversible && same(HAMMOC_TOOL_BUNDLE_IDS)) return 'all';
  if (!allowIrreversible && same(DAILY_BUNDLE_IDS)) return 'standard';
  return 'custom';
}

/**
 * The effective selection: project value → global default → `standard`. A value that is not
 * one of the four shapes falls through to the next level (the `firstValidMember` convention).
 */
export function resolveHammocToolSelection(projectValue: unknown, globalValue: unknown): ResolvedHammocTools {
  const project = normalizeHammocToolSelection(projectValue);
  const global = project ? undefined : normalizeHammocToolSelection(globalValue);
  const source: ResolvedHammocTools['source'] = project ? 'project' : global ? 'global' : 'default';
  const { bundles, allowIrreversible } = expand(project ?? global ?? { preset: 'standard' });
  return { preset: matchHammocToolPreset(bundles, allowIrreversible), bundles, allowIrreversible, source };
}
