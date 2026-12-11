// Story 28.0.5: Harness workbench shared types (Epic 28)
// Single source of truth for harness tree file I/O used by Story 28.1/28.2/28.3/28.4/28.5/28.6.

import type { EngineProvider } from './sdk.js';

export type HarnessScope = 'user' | 'project';

export interface HarnessPathRef {
  scope: HarnessScope;
  /** Required when scope === 'project' */
  projectSlug?: string;
  /** Relative to ~/.claude (user) or <projectRoot>/.claude (project) */
  relativePath: string;
}

export interface HarnessEntry {
  name: string;
  type: 'file' | 'directory';
  size: number;
  /** ISO 8601 — doubles as ETag */
  modifiedAt: string;
}

export interface HarnessListResponse {
  scope: HarnessScope;
  projectSlug?: string;
  /** Absolute path of ~/.claude or <project>/.claude */
  resolvedRoot: string;
  /** Echoed relativePath */
  path: string;
  entries: HarnessEntry[];
}

export interface HarnessReadResponse {
  scope: HarnessScope;
  projectSlug?: string;
  path: string;
  /** null when binary */
  content: string | null;
  isBinary: boolean;
  /** True when file exceeds 1MB and was truncated */
  isTruncated: boolean;
  size: number;
  /** ISO 8601 — ETag for conflict detection */
  mtime: string;
  /**
   * Content version (size + SHA-256 prefix of the text) — the second half of
   * the conflict ETag (RU-15.1 v2 #3): send it back as `expectedVersion` so a
   * write that kept the mtime (coarse-mtime volume) is still caught. Present
   * when `content` is the whole text (absent for binary / truncated reads).
   */
  version?: string;
  mimeType: string;
  /**
   * Optional resolved absolute path of the file on disk. Populated by services
   * (e.g. claudeMdService) that need the UI to display the canonical location
   * in confirmation dialogs. Other harness services may leave this unset.
   */
  absolutePath?: string;
}

/**
 * GET /api/harness/claude-md — a CLAUDE.md that is on disk (RU-10.2.2 v2 #32).
 * Same fields as a harness read, plus `exists: true`.
 */
export interface ClaudeMdPresentReadResponse extends HarnessReadResponse {
  exists: true;
}

/**
 * GET /api/harness/claude-md — no CLAUDE.md yet (RU-10.2.2 v2 #32). Missing is the
 * expected empty state (create CTA), so it is a 200 value, not a 404 error.
 * Carries no `content` / `mtime` / `version`: a client that did not branch on
 * `exists` then has no generation to guard a save with and creates the file
 * from what the user typed, instead of a save refused as stale over and over.
 */
export interface ClaudeMdMissingReadResponse {
  exists: false;
  scope: HarnessScope;
  projectSlug?: string;
  path: string;
  /** Where the file would be created — shown in the create-confirm dialog. */
  absolutePath: string;
}

export type ClaudeMdReadResponse = ClaudeMdPresentReadResponse | ClaudeMdMissingReadResponse;

export interface HarnessWriteRequest {
  content: string;
  /** Omit to force overwrite (new file creation or explicit bypass) */
  expectedMtime?: string;
  /** Content version last read — refuses the write when the content changed, even at the same mtime. */
  expectedVersion?: string;
}

export interface HarnessWriteResponse {
  success: true;
  size: number;
  mtime: string;
  /** Content version of what was written — the next write's `expectedVersion`. */
  version: string;
}

/** One AST-level patch operation for structured files (YAML/JSONC). */
export interface HarnessStructuredPatchOp {
  /** Key path into the parsed AST */
  path: (string | number)[];
  /** undefined = delete */
  value: unknown | undefined;
}

export interface HarnessStructuredPatchRequest {
  format: 'yaml' | 'jsonc';
  ops: HarnessStructuredPatchOp[];
  expectedMtime?: string;
  expectedVersion?: string;
}

export interface HarnessExternalChangeEvent {
  scope: HarnessScope;
  projectSlug?: string;
  /** Relative path inside the resolved root (POSIX separators) */
  path: string;
  type: 'modified' | 'deleted' | 'created';
  /** ISO 8601 when type !== 'deleted' */
  mtime?: string;
}

/**
 * Error code + HTTP status pairs. Modeled on the spirit of FILE_SYSTEM_ERRORS in
 * packages/shared/src/types/fileSystem.ts but intentionally slimmer —
 * FILE_SYSTEM_ERRORS carries `{code, message, httpStatus}` where `message` is a
 * static Korean fallback that controllers never actually use (see
 * fileSystemController.ts:297-328 — all user-facing messages go through
 * `req.t!(...)` for i18n). Harness controllers follow the same pattern, so the
 * static `message` field is dropped here and the envelope message is always
 * produced by `req.t!('harness.error.<key>')`.
 *
 * There is no global Express error middleware in this codebase; this constant
 * IS the single source of truth for (code → HTTP status) mapping.
 */
export const HARNESS_ERRORS = {
  HARNESS_PATH_DENIED:         { code: 'HARNESS_PATH_DENIED',         httpStatus: 403 },
  HARNESS_FORBIDDEN:           { code: 'HARNESS_FORBIDDEN',           httpStatus: 403 },
  HARNESS_PLUGIN_SCOPE_DENIED: { code: 'HARNESS_PLUGIN_SCOPE_DENIED', httpStatus: 403 },
  HARNESS_FILE_NOT_FOUND:      { code: 'HARNESS_FILE_NOT_FOUND',      httpStatus: 404 },
  HARNESS_NOT_A_FILE:          { code: 'HARNESS_NOT_A_FILE',          httpStatus: 404 },
  HARNESS_ROOT_MISSING:        { code: 'HARNESS_ROOT_MISSING',        httpStatus: 404 },
  HARNESS_PARENT_NOT_FOUND:    { code: 'HARNESS_PARENT_NOT_FOUND',    httpStatus: 404 },
  HARNESS_PLUGIN_NOT_FOUND:    { code: 'HARNESS_PLUGIN_NOT_FOUND',    httpStatus: 404 },
  HARNESS_SKILL_NOT_FOUND:     { code: 'HARNESS_SKILL_NOT_FOUND',     httpStatus: 404 },
  HARNESS_MCP_NOT_FOUND:       { code: 'HARNESS_MCP_NOT_FOUND',       httpStatus: 404 },
  HARNESS_HOOK_NOT_FOUND:      { code: 'HARNESS_HOOK_NOT_FOUND',      httpStatus: 404 },
  HARNESS_HOOK_INVALID_EVENT:  { code: 'HARNESS_HOOK_INVALID_EVENT',  httpStatus: 400 },
  HARNESS_COMMAND_NOT_FOUND:   { code: 'HARNESS_COMMAND_NOT_FOUND',   httpStatus: 404 },
  HARNESS_STALE_WRITE:         { code: 'HARNESS_STALE_WRITE',         httpStatus: 409 },
  HARNESS_FILE_EXISTS:         { code: 'HARNESS_FILE_EXISTS',         httpStatus: 409 },
  HARNESS_SKILL_NAME_CONFLICT: { code: 'HARNESS_SKILL_NAME_CONFLICT', httpStatus: 409 },
  HARNESS_MCP_NAME_CONFLICT:   { code: 'HARNESS_MCP_NAME_CONFLICT',   httpStatus: 409 },
  HARNESS_COMMAND_NAME_CONFLICT: { code: 'HARNESS_COMMAND_NAME_CONFLICT', httpStatus: 409 },
  HARNESS_AGENT_NOT_FOUND:      { code: 'HARNESS_AGENT_NOT_FOUND',      httpStatus: 404 },
  HARNESS_AGENT_NAME_CONFLICT:  { code: 'HARNESS_AGENT_NAME_CONFLICT',  httpStatus: 409 },
  HARNESS_PARSE_ERROR:         { code: 'HARNESS_PARSE_ERROR',         httpStatus: 422 },
  // RU-10.2.2 v2 verify22 new-A: a file over a size cap (snippets: 100KB) —
  // nothing was read or written; the error carries `limitBytes`.
  HARNESS_FILE_TOO_LARGE:      { code: 'HARNESS_FILE_TOO_LARGE',      httpStatus: 413 },
  HARNESS_WRITE_ERROR:         { code: 'HARNESS_WRITE_ERROR',         httpStatus: 500 },
  // Story 29.2: bundled snippet scope is read-only — `create`/`update`/`delete`
  // against `bundled` source/target are rejected with this code. `copy` from
  // `bundled` to `project`/`user` remains allowed (one-way clone).
  HARNESS_BUNDLED_READONLY:    { code: 'HARNESS_BUNDLED_READONLY',    httpStatus: 409 },
  // Story 30.1 (AC4.b): secret heuristic detected a plaintext token in a file
  // whose share-scope badge is `shared` (i.e. tracked by git). Both the client
  // dialog and the server-side write guard raise this code so direct API
  // callers also hit the same policy.
  HARNESS_SECRET_ON_SHARED:    { code: 'HARNESS_SECRET_ON_SHARED',    httpStatus: 409 },
  // Story BS-40: the Codex hook (or the trust target) the user confirmed is not
  // what Codex reports now — nothing was written; details carry the fresh state.
  HARNESS_CODEX_HOOK_CHANGED:  { code: 'HARNESS_CODEX_HOOK_CHANGED',  httpStatus: 409 },
  // Story BS-40: Codex cannot be asked (CLI missing · too old · app-server failed).
  HARNESS_CODEX_UNAVAILABLE:   { code: 'HARNESS_CODEX_UNAVAILABLE',   httpStatus: 503 },
  // RU-10.1.2 v2 #18: the file is JSONC (comments / trailing commas) the engine
  // skips whole — Hammoc does not edit it until it is rewritten in the engine's
  // form (`POST /api/harness/engine-json/normalize`).
  HARNESS_ENGINE_UNREADABLE:   { code: 'HARNESS_ENGINE_UNREADABLE',   httpStatus: 409 },
  // RU-09.1.1 v2 verify30: an unfinished project move holds the turned-off local
  // items at this project's slug for the moving project — nothing is written there
  // until the move is undone from the project list.
  HARNESS_RECORD_HELD:         { code: 'HARNESS_RECORD_HELD',         httpStatus: 409 },
} as const;
export type HarnessErrorCode = typeof HARNESS_ERRORS[keyof typeof HARNESS_ERRORS]['code'];

// ---------------------------------------------------------------------------
// RU-10.1.2 v2 #18 — engine-read JSON files the engine skips
//
// The engine reads `.mcp.json` and the settings files as strict JSON and skips
// a file with a comment or a trailing comma whole. The panels list such a file
// (its values are not in effect) and offer to rewrite it in the engine's form.
// ---------------------------------------------------------------------------

/** An engine-read file Hammoc can rewrite: the project `.mcp.json` or one settings file. */
export type HarnessEngineJsonTarget = 'project-mcp' | 'user-settings' | 'project-settings' | 'local-settings';

export const HARNESS_ENGINE_JSON_TARGETS: readonly HarnessEngineJsonTarget[] = [
  'project-mcp',
  'user-settings',
  'project-settings',
  'local-settings',
];

/** A file the engine skips whole — valid JSONC (comments / trailing commas) that is not JSON. */
export interface HarnessEngineSkippedFile {
  target: HarnessEngineJsonTarget;
  /** Present for every target but `user-settings`. */
  projectSlug?: string;
  absoluteFile: string;
  mtime: string;
  /** Content version as read — sent back as the normalize request's `expectedVersion`. */
  version: string;
}

/**
 * The project's local-only backup folder (`~/.claude/local-disabled/<slug>/`) when it is not
 * known to be this project's: its turned-off local items are not listed and nothing is written
 * there (RU-10.1.2 v2 verify16 new-A). The hook and MCP panels say so in a notice of its own,
 * not as an invalid config (RU-10.1.2 v2 #29).
 */
export interface HarnessLocalBackupNotOwned {
  /** The owner record — `~/.claude/local-disabled/<slug>/owner.json`. */
  ownerFile: string;
  /** `unknown` — it cannot be read or is broken; `other` — it names another path. */
  holder: 'unknown' | 'other';
}

export interface HarnessEngineJsonNormalizeRequest {
  target: HarnessEngineJsonTarget;
  projectSlug?: string;
  /** Refuses (STALE_WRITE) when the file's content changed since it was listed. */
  expectedVersion?: string;
}

export interface HarnessEngineJsonNormalizeResponse {
  success: true;
  /** false: the file was already JSON (or missing) — nothing was written. */
  changed: boolean;
  mtime: string;
  version: string;
}

// ---------------------------------------------------------------------------
// Story 28.1 — Plugin list / toggle types
// ---------------------------------------------------------------------------

/**
 * The scope of one plugin install in installed_plugins.json — the CLI's
 * `plugin install --scope`. 'project' and 'local' installs belong to one
 * project (`projectPath`); a 'local' install keeps its `enabledPlugins` entry in
 * that project's .claude/settings.local.json (RU-11.1.2 v2 #41).
 */
export type HarnessPluginInstallScope = 'user' | 'project' | 'local';

/** Raw ~/.claude/plugins/installed_plugins.json entry. */
export interface HarnessInstalledPluginEntry {
  scope: HarnessPluginInstallScope;
  installPath: string;
  version: string;
  installedAt: string;
  lastUpdated: string;
  gitCommitSha: string;
  /** Present when scope is 'project' or 'local'. */
  projectPath?: string;
}

/**
 * Minimal shape of <installPath>/.claude-plugin/plugin.json.
 *
 * Story 40.6 measured: the engine's manifest validation silently rejects the
 * whole plugin when plugin.json carries an UNKNOWN field (a `skills` array
 * alone did it). Do not grow this interface with Hammoc-invented fields — the
 * hammoc bundle's manifest must stay at exactly the known-field shape (see
 * hammocMcpService.ensurePluginManifest).
 */
export interface HarnessPluginManifest {
  name: string;
  description?: string;
  author?: { name?: string; email?: string } | string;
  version?: string;
}

/** Marketplace catalog entry (marketplace.json · plugins[]). */
export interface HarnessMarketplacePluginMeta {
  name: string;
  description?: string;
  category?: string;
  strict?: boolean;
  source?: string;
}

export type HarnessPluginType = 'standard' | 'external-mcp';

export interface HarnessPluginComponentCounts {
  skills: number;
  commands: number;
  agents: number;
  hooks: number;
  mcpServers: number;
}

export interface HarnessPluginCard {
  /** "<name>@<marketplace>" — matches enabledPlugins key space. */
  key: string;
  name: string;
  marketplace: string;
  /** Short commit sha (first 7 chars of gitCommitSha). */
  version: string;
  scope: HarnessPluginInstallScope;
  category?: string;
  projectPath?: string;
  enabled: boolean;
  pluginType: HarnessPluginType;
  componentCounts: HarnessPluginComponentCounts;
  manifest?: HarnessPluginManifest;
  /**
   * Which settings file this card's enable/disable toggle writes to:
   *   - 'user'     → ~/.claude/settings.json
   *   - 'project'  → <currentProjectPath>/.claude/settings.json
   *   - 'local'    → <currentProjectPath>/.claude/settings.local.json
   * The engine merges `enabledPlugins` key by key — local over project over
   * user (measured, RU-10.1.2 #13) — so `enabled` is that merged state and the
   * toggle writes the layer whose value decides it. When no layer names the
   * plugin, the toggle writes the card's install layer (the CLI's
   * `/plugin install --scope`): 'project' or 'local' for an install of the
   * current project, 'user' otherwise (an install of another project with no layer
   * naming it is gated by `HARNESS_PLUGIN_SCOPE_DENIED`).
   */
  settingsScope: HarnessPluginSettingsLayer;
  /**
   * ISO mtime of the settings file indicated by `settingsScope`. Used as the
   * `expectedMtime` value the client should send with the next toggle for this
   * card — keeps STALE_WRITE detection accurate when user/project settings.json
   * mtimes diverge.
   */
  settingsMtime: string;
  /**
   * Content version of that settings.json (RU-15.1 v2 #3) — the next toggle's
   * `expectedVersion`, so a write that kept the mtime is still caught. Empty
   * string when the file does not exist.
   */
  settingsVersion?: string;
}

export type HarnessEnabledPluginsFormat = 'array' | 'object';

export interface HarnessPluginListResponse {
  cards: HarnessPluginCard[];
  enabledPluginsFormat: HarnessEnabledPluginsFormat;
  currentProjectPath?: string;
  /**
   * ISO mtime of ~/.claude/settings.json at read time. Empty string when the
   * file did not yet exist. Consumed by the client store so that the next
   * toggle request carries a fresh `expectedMtime` — prevents a STALE_WRITE
   * → reload → STALE_WRITE loop after external edits.
   */
  settingsMtime: string;
  /** Content version of ~/.claude/settings.json at read time (RU-15.1 v2 #3); '' when absent. */
  settingsVersion?: string;
  /** Settings files the engine skips (RU-10.1.2 v2 #18) — their `enabledPlugins` are not in effect. */
  engineSkipped?: HarnessEngineSkippedFile[];
  /**
   * Absolute paths of settings files that are not files — a folder in their place
   * (RU-10.1.2 v2 verify25 #33). The engine passes over them, so they turn no plugin
   * on or off; a toggle that would write one is refused.
   */
  notAFile?: string[];
}

export interface HarnessPluginToggleRequest {
  key: string;
  enabled: boolean;
  expectedMtime?: string;
  /** The card's `settingsVersion` — refuses the toggle when the file's content changed, even at the same mtime. */
  expectedVersion?: string;
  /**
   * The toggled card's `settingsScope` — the settings layer the card's toggle
   * writes. A layer that no longer decides the plugin's state is a STALE_WRITE
   * (the card is out of date). When no layer names the plugin it picks the
   * install the switch belongs to (the same plugin installed for the user and
   * for this project has one card per install). Omitted: the deciding layer,
   * else the project install when one routes there.
   */
  settingsScope?: HarnessPluginSettingsLayer;
}

/** The settings files whose `enabledPlugins` the engine merges (local > project > user). */
export type HarnessPluginSettingsLayer = 'user' | 'project' | 'local';

export interface HarnessPluginToggleResponse {
  success: true;
  mtime: string;
  /** Content version of the settings file written — the next toggle's `expectedVersion`. */
  version?: string;
  /** Informational echo of the format the server actually wrote. */
  appliedFormat: HarnessEnabledPluginsFormat;
}

// ---------------------------------------------------------------------------
// Story 28.2 — Skill section types
// ---------------------------------------------------------------------------

export type HarnessSkillSourceScope = 'project' | 'user' | 'plugin';

/** YAML frontmatter shape inside <skillDir>/SKILL.md. */
export interface HarnessSkillFrontmatter {
  name: string;
  description: string;
  version?: string;
}

/** File counts under each well-known bundle directory of a skill. */
export interface HarnessSkillBundleCounts {
  references: number;
  examples: number;
  scripts: number;
  assets: number;
}

/**
 * Identifies one source location that holds a particular skill name. The same
 * `name` (directory name) may exist in 1–3 places (project, user, plugin) and
 * each gets a separate `HarnessSkillSourceLocation`.
 */
export interface HarnessSkillSourceLocation {
  scope: HarnessSkillSourceScope;
  /**
   * Absolute path of the skill folder root. For project / user this is
   * `<scopeRoot>/.claude/skills/<name>/`; for plugin this is
   * `<installPath>/skills/<name>/`.
   */
  absoluteRoot: string;
  /** scope === 'plugin' → "<pluginName>@<marketplace>". */
  pluginKey?: string;
  /** scope === 'project' → the active project's slug. */
  projectSlug?: string;
}

/**
 * Card-level DTO. Even when the same skill name exists in all three sources,
 * the UI shows a single card with `sources[]` populated; `activeScope`
 * reflects the priority resolution (project > user > plugin).
 */
export interface HarnessSkillCard {
  /** Skill directory name; matches the `name` frontmatter field. */
  name: string;
  /** Active source's frontmatter description (if present). */
  description?: string;
  /** Active source's frontmatter version (if present). */
  version?: string;
  /** 1–3 entries — one per existing scope. Sorted by priority. */
  sources: HarnessSkillSource[];
  /** Resolved priority (project > user > plugin). */
  activeScope: HarnessSkillSourceScope;
}

/** A single source entry attached to a card. */
export interface HarnessSkillSource extends HarnessSkillSourceLocation {
  /** Validated frontmatter — sources whose frontmatter failed parse are excluded. */
  frontmatter: HarnessSkillFrontmatter;
  /** ISO mtime of SKILL.md — used as STALE_WRITE ETag. */
  skillMdMtime: string;
}

export interface HarnessSkillListResponse {
  cards: HarnessSkillCard[];
  /**
   * SKILL.md files that failed frontmatter validation. Surfaced separately so
   * the UI can render a "shadowed by malformed frontmatter" badge without the
   * card list silently growing.
   */
  malformed: HarnessSkillMalformedEntry[];
  /**
   * Story 40.6 (AC5): bundled skills the user disabled. A disabled bundled
   * skill is EXCLUDED FROM DEPLOYMENT (the plugin bundle mirrors the enabled
   * set), so it has no plugin source and no card — it surfaces here instead,
   * read from the bundled SOURCE directory, so the panel can offer re-enable.
   * Same side-channel pattern as `malformed`.
   */
  bundledDisabled?: HarnessBundledDisabledSkill[];
  /**
   * Story 40.6 (AC5): ISO mtime of ~/.claude/settings.json at read time
   * (empty string when absent). The client sends it back as `expectedMtime`
   * with the next bundled-skill toggle — mirrors HarnessPluginListResponse.
   */
  settingsMtime?: string;
  /**
   * Content version of ~/.claude/settings.json at read time ('' when absent)
   * — sent back as `expectedVersion` with the next toggle (RU-15.1 v2 #3).
   */
  settingsVersion?: string;
}

/** Story 40.6 (AC5): a bundled skill currently turned off (undeployed). */
export interface HarnessBundledDisabledSkill {
  name: string;
  /** Frontmatter description read from the bundled source (if parseable). */
  description?: string;
}

/** Story 40.6 (AC5): POST /api/harness/skills/bundled-toggle request. */
export interface HarnessBundledSkillToggleRequest {
  /** Bundled skill directory name (must exist in the bundled source). */
  name: string;
  /** true → write skillOverrides["hammoc:<name>"]="off"; false → remove the key. */
  disabled: boolean;
  /** STALE_WRITE guard on ~/.claude/settings.json. */
  expectedMtime?: string;
  /** Content version guard on ~/.claude/settings.json (RU-15.1 v2 #3). */
  expectedVersion?: string;
}

export interface HarnessBundledSkillToggleResponse {
  success: true;
  /** New settings.json mtime — the next toggle's expectedMtime. */
  mtime: string;
  /** New settings.json content version — the next toggle's expectedVersion. */
  version?: string;
}

export interface HarnessSkillMalformedEntry {
  scope: HarnessSkillSourceScope;
  absoluteRoot: string;
  pluginKey?: string;
  projectSlug?: string;
  /** Raw failure reason — UI maps to an i18n key. */
  reason: string;
}

export interface HarnessSkillReadResponse {
  source: HarnessSkillSourceLocation;
  frontmatter: HarnessSkillFrontmatter;
  /** SKILL.md body — content after the closing `---` of the frontmatter block. */
  body: string;
  /** Full SKILL.md text (frontmatter + body) — used by the Raw editor toggle. */
  raw: string;
  bundleCounts: HarnessSkillBundleCounts;
  skillMdMtime: string;
  /** Content version of `raw` — sent back as `expectedVersion` (RU-15.1 v2 #3). */
  skillMdVersion?: string;
  bundleEntries: HarnessSkillBundleEntry[];
  /** True when the bundle tree was clipped at the configured depth limit. */
  truncatedAtDepth: boolean;
}

export interface HarnessSkillBundleEntry {
  /** Path relative to the skill root, e.g. "references/foo.md". */
  relativePath: string;
  isBinary: boolean;
  isTruncated: boolean;
  size: number;
  mtime: string;
}

export interface HarnessSkillUpdateRequest {
  /** Frontmatter form save — translated into a YAML round-trip on disk. */
  frontmatter?: Partial<HarnessSkillFrontmatter>;
  /** Body-only replace — keeps the existing frontmatter block intact. */
  body?: string;
  /** Raw replace — overwrites the entire SKILL.md with the supplied text. */
  raw?: string;
  /** STALE_WRITE guard — most recent skillMdMtime the client saw. */
  expectedMtime?: string;
  /** Content version guard — most recent skillMdVersion the client saw (RU-15.1 v2 #3). */
  expectedVersion?: string;
}

export interface HarnessSkillUpdateResponse {
  success: true;
  mtime: string;
  /** Content version of the written SKILL.md — the next save's expectedVersion. */
  version?: string;
}

export interface HarnessSkillCopyRequest {
  sourceScope: HarnessSkillSourceScope;
  /** Required when sourceScope === 'project'. */
  sourceProjectSlug?: string;
  /** Required when sourceScope === 'plugin'. */
  sourcePluginKey?: string;
  /** Skill directory name on the source side. */
  sourceName: string;
  /** Plugin destinations are forbidden — only project/user are allowed. */
  targetScope: 'project' | 'user';
  /** Required when targetScope === 'project'. */
  targetProjectSlug?: string;
  /** Final directory name on the target side; equal to `sourceName` for non-rename copies. */
  targetName: string;
  onConflict: 'overwrite' | 'skip' | 'rename';
}

export interface HarnessSkillCopyResponse {
  success: true;
  /** Number of files written under the new tree. */
  copied: number;
  /** True when onConflict === 'skip' and a conflict was actually hit. */
  skipped: boolean;
  /** Final directory name actually created (may differ from the request when renaming). */
  finalName: string;
}

// ---------------------------------------------------------------------------
// Story 28.3 — MCP section types
// ---------------------------------------------------------------------------

/**
 * Where an MCP server entry lives — the scopes the engine reads (RU-10.1.2 #3·#7, measured):
 *   - 'project' → `<projectRoot>/.mcp.json`
 *   - 'user'    → `mcpServers` of the engine's `~/.claude.json`
 *   - 'local'   → `projects[<projectRoot>].mcpServers` of `~/.claude.json` (this project, this PC)
 *   - 'plugin'  → an installed plugin's bundle (read-only)
 */
export type HarnessMcpSourceScope = 'project' | 'user' | 'local' | 'plugin';
/** Stdio default per official MCP schema; explicit when set. */
export type HarnessMcpServerType = 'stdio' | 'sse' | 'http' | 'ws';

/** Common shape — all four type variants. type=stdio when omitted on disk. */
export interface HarnessMcpServerConfig {
  type?: HarnessMcpServerType;
  // stdio
  command?: string;
  args?: string[];
  // sse / http / ws
  url?: string;
  // http / sse
  headers?: Record<string, string>;
  // common
  env?: Record<string, string>;
  /**
   * Disk-level enabled flag. Spike A 경로 1 (flag honored) 채택 시에만 디스크에
   * 등장 — 명시 false 가 비활성, 키 부재(또는 true) 가 활성. 경로 2 (backup
   * file) 채택 시 디스크에는 절대 나타나지 않으며 비활성은 entry 를
   * mcp.disabled.json 백업 파일로 이동시켜 표현한다. 응답 측
   * HarnessMcpCard.enabled 가 두 경로의 의미 차이를 흡수해 UI 토글에 단일
   * boolean 으로 노출한다.
   */
  enabled?: boolean;
}

/** File kind hosting the server entry — informs server-side path/parsing. */
export type HarnessMcpSourceFileKind = 'mcp.json' | 'settings.json' | 'plugin.json' | 'claude.json';

export interface HarnessMcpSourceLocation {
  scope: HarnessMcpSourceScope;
  /** Absolute path of the file holding this server's entry. */
  absoluteFile: string;
  /** scope === 'plugin' → "<pluginName>@<marketplace>". */
  pluginKey?: string;
  /** scope === 'project' | 'local' → the active project's slug. */
  projectSlug?: string;
  /**
   * 'claude.json' = the engine's `~/.claude.json` (user and local scopes), 'mcp.json' = a
   * `.mcp.json` / `mcp.disabled.json` file, plugin 은 'mcp.json' 또는 'plugin.json'.
   */
  sourceFileKind: HarnessMcpSourceFileKind;
}

export interface HarnessMcpSource extends HarnessMcpSourceLocation {
  config: HarnessMcpServerConfig;
  /** ISO mtime of `absoluteFile` — STALE_WRITE ETag. */
  mtime: string;
  /** Content version of `absoluteFile` (RU-15.1 v2 #3) — sent back as `expectedVersion`. */
  version?: string;
  /** True when this entry currently lives in the disabled-backup file (Spike A 경로 2). */
  disabledByBackup: boolean;
  /**
   * Story 30.1 AC4.e: the entry holds what the shared secret heuristic reads as a
   * secret (set only then, project / local files). A local or ignored file may keep
   * it — the card shows a lock instead of blocking the save (RU-11.3 v2 #21).
   */
  hasSecret?: boolean;
}

export interface HarnessMcpCard {
  /** Server name = `mcpServers.<name>` key. */
  name: string;
  /** Active source's `type` field after default-stdio resolution. */
  activeType: HarnessMcpServerType;
  /**
   * Resolved active state — UI uses this directly for the toggle.
   * 경로 1 (Spike A flag 지원): true ⇔ active source 의 HarnessMcpServerConfig.enabled !== false.
   * 경로 2 (Spike A backup 우회): true ⇔ active source 가 main 파일에 살아 있음
   *                                (= !sources[activeIndex].disabledByBackup).
   */
  enabled: boolean;
  /** 1–N entries — one per existing scope×file. Sorted by priority (local > project > user > plugin). */
  sources: HarnessMcpSource[];
  activeScope: HarnessMcpSourceScope;
}

export interface HarnessMcpMalformedEntry {
  scope: HarnessMcpSourceScope;
  absoluteFile: string;
  serverName: string;
  pluginKey?: string;
  projectSlug?: string;
  reason: string;
}

export interface HarnessMcpListResponse {
  cards: HarnessMcpCard[];
  /**
   * Servers whose JSON object failed schema validation. Surfaced separately so
   * the UI shows a "shadowed by malformed config" badge without the card list
   * silently growing.
   */
  malformed: HarnessMcpMalformedEntry[];
  /**
   * Spike B outcome cached so the client UI can render the right empty-state.
   * `null` means Claude Code does not recognise a global MCP file at all.
   */
  userFileKind: 'mcp.json' | 'settings.json' | 'claude.json' | null;
  /**
   * Spike A outcome cached. 'flag' = enabled flag honored (경로 1).
   * 'backup' = disabled-backup file (경로 2).
   */
  disableStrategy: 'flag' | 'backup';
  /** The project `.mcp.json` when the engine skips it (RU-10.1.2 v2 #18) — none of its servers run. */
  engineSkipped?: HarnessEngineSkippedFile[];
  /** This project's local-only backup folder when it is not known to be its own (#29) — its turned-off servers are not listed. */
  localBackupNotOwned?: HarnessLocalBackupNotOwned;
}

export interface HarnessMcpReadResponse {
  source: HarnessMcpSourceLocation;
  config: HarnessMcpServerConfig;
  /** Raw JSON/JSONC text of the entire `mcpServers.<name>` object — used by the Raw editor toggle. */
  raw: string;
  mtime: string;
  /** Content version of the file (RU-15.1 v2 #3) — sent back as `expectedVersion`. */
  version?: string;
  disabledByBackup: boolean;
}

/**
 * Update request — exactly one of `config`, `raw`, or `enabled` is required.
 * `enabled` is a no-arg toggle that routes through `disableStrategy` (see Spike A):
 *   - 'flag'  → patches `mcpServers.<name>.enabled` true/false
 *   - 'backup' → moves the entry between main file and `mcp.disabled.json`
 */
export interface HarnessMcpUpdateRequest {
  config?: HarnessMcpServerConfig;
  raw?: string;
  enabled?: boolean;
  expectedMtime?: string;
  /** Content version last read — refuses the write when the content changed, even at the same mtime. */
  expectedVersion?: string;
}

export interface HarnessMcpUpdateResponse {
  success: true;
  mtime: string;
  /** Content version of the file written — the next write's `expectedVersion`. */
  version?: string;
}

export interface HarnessMcpCopyRequest {
  sourceScope: HarnessMcpSourceScope;
  sourceProjectSlug?: string;
  sourcePluginKey?: string;
  /** plugin sources may live in either .mcp.json or plugin.json — must be echoed. */
  sourceFileKind?: HarnessMcpSourceFileKind;
  sourceName: string;
  /** plugin destinations forbidden — only project/user are allowed. */
  targetScope: 'project' | 'user';
  targetProjectSlug?: string;
  targetName: string;
  onConflict: 'overwrite' | 'skip' | 'rename';
  /** Client must echo `true` after showing the secret-confirmation modal when heuristics matched. */
  acknowledgedSecret?: boolean;
}

export interface HarnessMcpCopyResponse {
  success: true;
  finalName: string;
  skipped: boolean;
  /**
   * Optional warnings the client surfaces as toasts. Currently only
   * `'plugin-root-reference'` (the source contained `${CLAUDE_PLUGIN_ROOT}`).
   */
  warnings?: string[];
}

export interface HarnessMcpDeleteRequest {
  scope: 'project' | 'user' | 'local';
  projectSlug?: string;
  expectedMtime?: string;
  expectedVersion?: string;
}

// ---------------------------------------------------------------------------
// Story 28.4 — Hook section types
// ---------------------------------------------------------------------------

/**
 * Where a hook lives: 'project' = `.claude/settings.json`, 'user' = `~/.claude/settings.json`,
 * 'local' = the project's `.claude/settings.local.json` (this PC only — the engine runs it too,
 * RU-10.1.2 #9), 'plugin' = an installed plugin's `hooks/hooks.json` (read-only).
 */
export type HarnessHookSourceScope = 'project' | 'user' | 'local' | 'plugin';
export type HarnessHookType = 'command' | 'prompt';

export const HARNESS_HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'SubagentStop',
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreCompact',
  'Notification',
] as const;
export type HarnessHookEvent = (typeof HARNESS_HOOK_EVENTS)[number];

/** Single hook entry — what one card represents. */
export interface HarnessHookConfig {
  type: HarnessHookType;
  /** Required when type === 'command'. */
  command?: string;
  /** Required when type === 'prompt'. */
  prompt?: string;
  /** Seconds (official spec); omit = Claude Code default. */
  timeout?: number;
}

export interface HarnessHookSourceLocation {
  scope: HarnessHookSourceScope;
  /** Absolute path of the file holding this hook. */
  absoluteFile: string;
  /** scope === 'plugin' → "<pluginName>@<marketplace>". */
  pluginKey?: string;
  /** scope === 'project' → the active project's slug. */
  projectSlug?: string;
  /** Hook event name. */
  event: HarnessHookEvent;
  /** Index within `hooks.<event>` array (the matcher group index). */
  groupIndex: number;
  /** Index within `hooks.<event>[groupIndex].hooks` array. */
  hookIndex: number;
  /** True when this entry currently lives in the disabled-backup file (AC5). */
  disabledByBackup: boolean;
}

export interface HarnessHookCard extends HarnessHookSourceLocation {
  /** Group-level matcher (may be undefined or empty string). */
  matcher?: string;
  /**
   * Entries the matcher group holds, this one included — every kind, so also the ones
   * the panel lists no card for (`http`, `agent`). A matcher save reaches them all
   * (RU-11.1.2 #37). Absent from an older server.
   */
  groupHookCount?: number;
  config: HarnessHookConfig;
  /** ISO mtime of `absoluteFile` — STALE_WRITE ETag. */
  mtime: string;
  /** Content version of `absoluteFile` (RU-15.1 v2 #3) — sent back as `expectedVersion`. */
  version?: string;
  /**
   * Resolved active state — UI uses this directly for the toggle.
   * true ⇔ this entry currently lives in the main settings/hooks file.
   * false ⇔ disabledByBackup === true.
   */
  enabled: boolean;
  /**
   * Story 30.1 AC4.e: the entry holds what the shared secret heuristic reads as a
   * secret (set only then, project / local files). A local or ignored file may keep
   * it — the card shows a lock instead of blocking the save (RU-11.3 v2 #21).
   */
  hasSecret?: boolean;
}

export interface HarnessHookMalformedEntry {
  scope: HarnessHookSourceScope;
  absoluteFile: string;
  event?: HarnessHookEvent;
  pluginKey?: string;
  projectSlug?: string;
  reason: string;
  /**
   * A folder sits where the settings file goes — there is no file to open and no
   * parse error to fix, only a path to name (RU-11.3 v2 verify21 신규-A).
   */
  notAFile?: boolean;
}

export interface HarnessHookListResponse {
  /** Cards keyed by event for fast UI grouping; each list sorted by (scope, groupIndex, hookIndex). */
  cardsByEvent: Record<HarnessHookEvent, HarnessHookCard[]>;
  malformed: HarnessHookMalformedEntry[];
  /**
   * Spike outcome cached. 'supported' = `prompt` type works ⇒ UI radio enabled.
   * 'unsupported' = `prompt` rejected ⇒ UI radio disabled (existing prompt cards still listed read-only).
   * 'unknown' = pre-impl path, dev agent has not yet run the spike.
   */
  promptTypeSupport: 'supported' | 'unsupported' | 'unknown';
  /**
   * AC5 two-file STALE_WRITE guard support — current mtime of `hooks.disabled.json`
   * for each writable scope. Absent key ⇔ backup file does not exist yet (server will
   * create it on first disable). Clients must echo this back as
   * `HarnessHookUpdateRequest.expectedBackupMtime` whenever toggling `enabled`.
   */
  backupMtimeByScope: { project?: string; user?: string; local?: string };
  /**
   * Content version of `hooks.disabled.json` per writable scope (RU-15.1 v2 #3) — echoed
   * back as `HarnessHookUpdateRequest.expectedBackupVersion` beside `expectedBackupMtime`.
   */
  backupVersionByScope?: { project?: string; user?: string; local?: string };
  /** Settings files the engine skips (RU-10.1.2 v2 #18) — none of their hooks run. */
  engineSkipped?: HarnessEngineSkippedFile[];
  /** This project's local-only backup folder when it is not known to be its own (#29) — its turned-off hooks are not listed. */
  localBackupNotOwned?: HarnessLocalBackupNotOwned;
}

export interface HarnessHookReadResponse {
  source: HarnessHookSourceLocation;
  matcher?: string;
  config: HarnessHookConfig;
  /** Raw JSONC text of `{ matcher?, hooks: [<this>] }` — used by the Raw editor toggle. */
  raw: string;
  mtime: string;
  /** Content version of the hook's file (RU-15.1 v2 #3) — sent back as `expectedVersion`. */
  version?: string;
  disabledByBackup: boolean;
}

/**
 * Update request — exactly one of `config`/`matcher`/`raw`/`enabled` is required.
 * `enabled` toggles backup-file movement (AC5 path).
 * `matcher` updates the parent matcher group's matcher field; if `splitFromGroup` is true
 *   the hook is first extracted into a new single-hook group and the matcher applies to
 *   only that new group (sibling hooks keep the original matcher untouched).
 */
export interface HarnessHookUpdateRequest {
  config?: HarnessHookConfig;
  /** null = unset (omit the field on disk). */
  matcher?: string | null;
  raw?: string;
  enabled?: boolean;
  /**
   * STALE_WRITE guard for the file the hook lives in — the card's own `mtime`:
   * `settings.json`, or `hooks.disabled.json` for a turned-off hook
   * (`disabledByBackup`), turning it back on included.
   */
  expectedMtime?: string;
  /**
   * AC5 two-file guard — STALE_WRITE guard for `hooks.disabled.json`. Required when
   * `enabled` is being toggled AND the backup file already exists (per
   * HarnessHookListResponse.backupMtimeByScope). Server returns 409 with
   * `details.staleFile: 'main' | 'backup'` to disambiguate which file conflicted.
   */
  expectedBackupMtime?: string;
  /**
   * Content versions last read (RU-15.1 v2 #3) — the card's `version` and the scope's
   * `backupVersionByScope` value. Each refuses the write when that file's content
   * changed, even at the same mtime.
   */
  expectedVersion?: string;
  expectedBackupVersion?: string;
  /**
   * AC3 sibling protection — only meaningful when `matcher` is also set. When true and
   * the parent group contains 2+ hooks, server first extracts this hook into a new
   * single-hook group (preserving the original group for siblings) and then applies the
   * new matcher to the extracted group only. False (default) keeps the existing behavior
   * — matcher updates the parent group and affects all sibling hooks.
   */
  splitFromGroup?: boolean;
}

export interface HarnessHookUpdateResponse {
  success: true;
  mtime: string;
  /**
   * Present only when AC5 enabled-toggle path was taken — the backup file's new mtime
   * after the two-file transaction. Clients persist this back into
   * `HarnessHookListResponse.backupMtimeByScope` so the next toggle has the freshest guard.
   */
  backupMtime?: string;
  /** Content version of the hook's file after the write — the next write's `expectedVersion`. */
  version?: string;
  /** With `backupMtime`: the backup file's content version after the toggle. */
  backupVersion?: string;
  /**
   * Present only when `matcher` was updated AND server affected sibling hooks
   * (group had 2+ hooks AND splitFromGroup was false/omitted). Tells the client how
   * many other hooks now share the new matcher so it can show the post-save banner.
   */
  affectedSiblings?: number;
  /**
   * Present only when `matcher + splitFromGroup:true` extracted this hook to a new
   * group; the new (groupIndex, hookIndex) replaces the request coordinates.
   */
  newGroupIndex?: number;
  newHookIndex?: number;
}

export interface HarnessHookCopyRequest {
  sourceScope: HarnessHookSourceScope;
  sourceProjectSlug?: string;
  sourcePluginKey?: string;
  sourceEvent: HarnessHookEvent;
  sourceGroupIndex: number;
  sourceHookIndex: number;
  /**
   * The source is a hook turned off into the backup file (`hooks.disabled.json`) — the card's
   * `disabledByBackup`. Its coordinates index that file, not settings.json, so without it a copy
   * of an off card would copy whatever main hook sits at the same position (RU-05.4 #7).
   * project / user sources only.
   */
  sourceDisabledByBackup?: boolean;
  /** plugin destinations forbidden — only project/user are allowed. */
  targetScope: 'project' | 'user';
  targetProjectSlug?: string;
  onConflict: 'overwrite' | 'skip' | 'duplicate';
  /** Client must echo `true` after showing the type-warning modal. */
  acknowledgedWarning: boolean;
}

export interface HarnessHookCopyResponse {
  success: true;
  newGroupIndex: number;
  newHookIndex: number;
  skipped: boolean;
  /** Returned when ${CLAUDE_PLUGIN_ROOT} appeared in source body. */
  warnings?: Array<'plugin-root-reference'>;
}

export interface HarnessHookDeleteRequest {
  scope: 'project' | 'user' | 'local';
  projectSlug?: string;
  event: HarnessHookEvent;
  groupIndex: number;
  hookIndex: number;
  expectedMtime?: string;
  expectedVersion?: string;
  /** The hook is turned off — delete it from the scope's backup file (RU-11.1.2 #25). */
  disabledByBackup?: boolean;
}

/**
 * Appends a new single-hook group — exactly one of `config` (with `matcher`) or `raw`.
 * `raw` is a `{ matcher?, hooks: [<hook>] }` text written as typed, every field kept;
 * `disabledByBackup` appends to the scope's backup file so the hook stays off (the hook
 * editor's "Add as a new hook" when its hook is gone from disk — RU-11.1.2 #11).
 */
export interface HarnessHookCreateRequest {
  scope: 'project' | 'user' | 'local';
  projectSlug?: string;
  event: HarnessHookEvent;
  matcher?: string;
  config?: HarnessHookConfig;
  raw?: string;
  disabledByBackup?: boolean;
  expectedMtime?: string;
  expectedVersion?: string;
}

export interface HarnessHookCreateResponse {
  success: true;
  newGroupIndex: number;
  newHookIndex: number;
  mtime: string;
  /** Content version of settings.json after the write. */
  version?: string;
}

// ---------------------------------------------------------------------------
// Story 28.5 — Slash command section types
// ---------------------------------------------------------------------------

export type HarnessCommandSourceScope = 'project' | 'user' | 'plugin';
/** The model aliases the editor offers; a file may name any other model the engine takes. */
export type HarnessCommandModel = 'inherit' | 'sonnet' | 'opus' | 'haiku';

/** Frontmatter — all four fields optional per official spec. */
export interface HarnessCommandFrontmatter {
  description?: string;
  'argument-hint'?: string;
  /** A YAML list on disk reads as its entries joined with `, `. */
  'allowed-tools'?: string;
  /** An alias (`HarnessCommandModel`, `fable`, …) or a full model ID, as written. */
  model?: string;
}

export interface HarnessCommandSourceLocation {
  scope: HarnessCommandSourceScope;
  /** Absolute path of the .md file. */
  absoluteFile: string;
  /** scope === 'plugin' → "<pluginName>@<marketplace>". */
  pluginKey?: string;
  /** scope === 'project' → the active project's slug. */
  projectSlug?: string;
  /** Path under the commands root, with `/` separator. e.g. "BMad/agents/sm.md". */
  relativePath: string;
  /** Slash-name derived from relativePath. e.g. "/BMad:agents:sm". */
  slashName: string;
}

export interface HarnessCommandTokens {
  usesPositionalArgs: boolean; // $1 / $2 / $N
  usesArgumentsAll: boolean; // $ARGUMENTS
  usesFileRefs: boolean; // @path
  usesBashExec: boolean; // !`cmd`
  usesPluginRoot: boolean; // ${CLAUDE_PLUGIN_ROOT}
}

export interface HarnessCommandCard extends HarnessCommandSourceLocation {
  frontmatter: HarnessCommandFrontmatter;
  /** Token usage flags — driven by simple regex over body, used by AC1(c) badges. */
  tokens: HarnessCommandTokens;
  /** ISO mtime of `absoluteFile` — STALE_WRITE ETag. */
  mtime: string;
  /** Content version (size + SHA-256 prefix) — the second half of the STALE_WRITE ETag (RU-15.1 v2 #3). */
  version?: string;
  /**
   * True when the file body's first 10 lines contain `<!-- Powered by BMAD™ Core -->`
   * (AC5.b). Real BMad mirrors place the marker at line 5, not line 1, so a
   * leading-window substring match — not a "starts with" check — is required.
   */
  isBmadMirror: boolean;
  /**
   * Story 30.1 AC4.e: the entry holds what the shared secret heuristic reads as a
   * secret (set only then, project / local files). A local or ignored file may keep
   * it — the card shows a lock instead of blocking the save (RU-11.3 v2 #21).
   */
  hasSecret?: boolean;
}

export interface HarnessCommandMalformedEntry {
  scope: HarnessCommandSourceScope;
  absoluteFile: string;
  pluginKey?: string;
  projectSlug?: string;
  reason: string;
}

export interface HarnessCommandListResponse {
  cards: HarnessCommandCard[];
  malformed: HarnessCommandMalformedEntry[];
  /**
   * Total count after de-dup with scanAgents/scanTasks (the chat slash palette merge layer).
   * Used by the workbench panel header badge ("N개 커맨드가 채팅의 / 팔레트에 노출됩니다").
   */
  paletteVisibleCount: number;
}

export interface HarnessCommandReadResponse {
  source: HarnessCommandSourceLocation;
  frontmatter: HarnessCommandFrontmatter;
  /** Body markdown after the closing `---` (frontmatter stripped). */
  body: string;
  /** Raw text of the entire file (frontmatter + body) — used by Raw editor toggle. */
  raw: string;
  mtime: string;
  /** Content version (size + SHA-256 prefix) — the second half of the STALE_WRITE ETag (RU-15.1 v2 #3). */
  version?: string;
  isBmadMirror: boolean;
}

/**
 * Update request — `raw` alone, or `frontmatter` and/or `body`. `frontmatter`
 * patches the YAML (yaml round-trip) and `body` replaces the markdown, both in
 * one write when sent together (RU-11.1.1 v2 verify6 new-E). `raw` replaces
 * the whole file.
 */
export interface HarnessCommandUpdateRequest {
  frontmatter?: HarnessCommandFrontmatter;
  body?: string;
  raw?: string;
  /** STALE_WRITE guard. */
  expectedMtime?: string;
  /** Content version last read — refuses the write when the content changed, even at the same mtime (RU-15.1 v2 #3). */
  expectedVersion?: string;
}

export interface HarnessCommandUpdateResponse {
  success: true;
  mtime: string;
  /** Content version (size + SHA-256 prefix) — the second half of the STALE_WRITE ETag (RU-15.1 v2 #3). */
  version?: string;
  slashName: string;
  tokens: HarnessCommandTokens;
}

export interface HarnessCommandCreateRequest {
  scope: 'project' | 'user';
  projectSlug?: string;
  /** Relative path under commands root. Must end in `.md`. */
  relativePath: string;
  frontmatter?: HarnessCommandFrontmatter;
  body?: string;
}

export interface HarnessCommandCreateResponse {
  success: true;
  source: HarnessCommandSourceLocation;
  mtime: string;
  /** Content version (size + SHA-256 prefix) — the second half of the STALE_WRITE ETag (RU-15.1 v2 #3). */
  version?: string;
}

export interface HarnessCommandCopyRequest {
  sourceScope: HarnessCommandSourceScope;
  sourceProjectSlug?: string;
  sourcePluginKey?: string;
  sourceRelativePath: string;
  /** plugin destinations forbidden — only project/user allowed. */
  targetScope: 'project' | 'user';
  targetProjectSlug?: string;
  /** When undefined, server uses sourceRelativePath. */
  targetRelativePath?: string;
  onConflict: 'overwrite' | 'skip' | 'rename';
  /** Required when sensitive content is detected by the secret heuristic. */
  acknowledgedSecret?: boolean;
}

export interface HarnessCommandCopyResponse {
  success: true;
  target: HarnessCommandSourceLocation;
  skipped: boolean;
  /** Returned when ${CLAUDE_PLUGIN_ROOT} appeared in source. */
  warnings?: Array<'plugin-root-reference'>;
}

export interface HarnessCommandDirectoryCopyRequest {
  sourceScope: HarnessCommandSourceScope;
  sourceProjectSlug?: string;
  sourcePluginKey?: string;
  /** Directory path under commands root. e.g. "BMad/agents". */
  sourceDirectoryPath: string;
  targetScope: 'project' | 'user';
  targetProjectSlug?: string;
  targetDirectoryPath?: string;
  onConflict: 'overwrite-all' | 'skip-all' | 'per-file';
  /**
   * When onConflict === 'per-file', the server returns 409 with a `details.conflicts`
   * payload listing the relative paths. The client populates this map and re-issues.
   */
  perFileChoices?: Record<string, 'overwrite' | 'skip' | 'rename'>;
  /** Renamed targets when 'rename' is chosen for any file. */
  perFileRenames?: Record<string, string>;
  acknowledgedSecret?: boolean;
}

export interface HarnessCommandDirectoryCopyResponse {
  success: true;
  copied: HarnessCommandSourceLocation[];
  skipped: string[];
  warnings?: Array<'plugin-root-reference'>;
}

export interface HarnessCommandDeleteRequest {
  scope: 'project' | 'user';
  projectSlug?: string;
  relativePath: string;
  expectedMtime?: string;
  /** Content version last read — refuses the write when the content changed, even at the same mtime (RU-15.1 v2 #3). */
  expectedVersion?: string;
}

// ---------------------------------------------------------------------------
// Story 28.6 — Sub-agent section types
// ---------------------------------------------------------------------------

export type HarnessAgentSourceScope = 'project' | 'user' | 'plugin';
/** The model aliases the editor offers (new agents start at `inherit`). */
export type HarnessAgentModel = 'inherit' | 'sonnet' | 'opus' | 'haiku';
/** The colors the editor offers (new agents start at `blue`). */
export type HarnessAgentColor = 'blue' | 'cyan' | 'green' | 'yellow' | 'magenta' | 'red';

/**
 * Frontmatter — name/description are required. `model` and `color` are what
 * the engine takes (RU-10.1.1 verify6 #19): `model` absent = the engine's
 * default sub-agent model, else an alias or a full model ID; `color` is a
 * screen color the engine does not read, absent or any name as written.
 * `tools` is optional and uses a 3-state model:
 *   - key absent      → all tools allowed (omit on disk)
 *   - empty array     → no tools allowed (preserved as `tools: []`)
 *   - populated array → explicit allowlist
 * The discriminated `toolsState` field on the read response surfaces the
 * three states explicitly so the form can render the right radio option
 * without ambiguity.
 */
export interface HarnessAgentFrontmatter {
  name: string;
  description: string;
  model?: string;
  color?: string;
  /** undefined = key absent (state A), [] = state B, ['Read', ...] = state C. */
  tools?: string[];
}

export type HarnessAgentToolsState = 'omitted' | 'empty' | 'populated';

export interface HarnessAgentSourceLocation {
  scope: HarnessAgentSourceScope;
  /** Absolute path of the .md file. */
  absoluteFile: string;
  /** scope === 'plugin' → "<pluginName>@<marketplace>". */
  pluginKey?: string;
  /** scope === 'project' → the active project's slug. */
  projectSlug?: string;
  /** Agent name = file stem (with .md stripped) — must equal frontmatter.name. */
  name: string;
}

export interface HarnessAgentCard extends HarnessAgentSourceLocation {
  /** Frontmatter fields (`model`/`color` absent when the file has none). */
  description: string;
  model?: string;
  color?: string;
  /** Resolved 3-state tools indicator — drives the AC1.c list badge. */
  toolsState: HarnessAgentToolsState;
  /** Tool names when toolsState === 'populated'; empty otherwise. */
  tools: string[];
  /** True when the body contains at least one `<example>` block — drives AC4.c warning badge. */
  hasExampleBlock: boolean;
  /** ISO mtime of `absoluteFile` — STALE_WRITE ETag. */
  mtime: string;
  /** Content version (size + SHA-256 prefix) — the second half of the STALE_WRITE ETag (RU-15.1 v2 #3). */
  version?: string;
  /**
   * Story 30.1 AC4.e: the entry holds what the shared secret heuristic reads as a
   * secret (set only then, project / local files). A local or ignored file may keep
   * it — the card shows a lock instead of blocking the save (RU-11.3 v2 #21).
   */
  hasSecret?: boolean;
}

export interface HarnessAgentMalformedEntry {
  scope: HarnessAgentSourceScope;
  absoluteFile: string;
  pluginKey?: string;
  projectSlug?: string;
  /**
   * Reason category — UI maps to an i18n key:
   *   'invalid-frontmatter'   — YAML parse failure or missing required field
   *   'name-mismatch'         — frontmatter.name !== file stem
   *   'invalid-name-pattern'  — frontmatter.name is one the engine refuses (leading '-', ':', over 256 chars)
   *   'invalid-model'         — model not in enum
   *   'invalid-color'         — color not in enum
   *   'nested-directory'      — file located under a subdirectory (flat-only policy, AC1.a)
   */
  reason:
    | 'invalid-frontmatter'
    | 'name-mismatch'
    | 'invalid-name-pattern'
    | 'invalid-model'
    | 'invalid-color'
    | 'nested-directory';
  /** Free-form detail (e.g. the offending value) — appended to the i18n message in tooltips. */
  detail?: string;
}

export interface HarnessAgentListResponse {
  cards: HarnessAgentCard[];
  malformed: HarnessAgentMalformedEntry[];
}

export interface HarnessAgentReadResponse {
  source: HarnessAgentSourceLocation;
  frontmatter: HarnessAgentFrontmatter;
  /** Body markdown after the closing `---` (frontmatter stripped) — the system prompt. */
  body: string;
  /** Raw text of the entire file (frontmatter + body) — used by Raw editor toggle. */
  raw: string;
  mtime: string;
  /** Content version (size + SHA-256 prefix) — the second half of the STALE_WRITE ETag (RU-15.1 v2 #3). */
  version?: string;
  /** Discriminated tools state for the form radio. */
  toolsState: HarnessAgentToolsState;
  /** True when body contains at least one <example>...</example> block. */
  hasExampleBlock: boolean;
}

/**
 * Update request — `raw` alone, or `frontmatter` and/or `body`. `frontmatter`
 * patches the YAML (yaml round-trip with explicit tools-state preservation) and
 * `body` replaces the markdown, both in one write when sent together
 * (RU-11.1.1 v2 verify6 new-E). `raw` replaces the whole file.
 */
export interface HarnessAgentUpdateRequest {
  frontmatter?: HarnessAgentFrontmatter;
  /**
   * When `frontmatter` is present and `tools` is undefined in the object,
   * the server uses this discriminator to decide between state A (omit on disk)
   * and state B (write `tools: []`). When `tools` is a non-empty array this
   * field is ignored and state C is implied.
   */
  toolsState?: HarnessAgentToolsState;
  body?: string;
  raw?: string;
  /** STALE_WRITE guard. */
  expectedMtime?: string;
  /** Content version last read — refuses the write when the content changed, even at the same mtime (RU-15.1 v2 #3). */
  expectedVersion?: string;
}

export interface HarnessAgentUpdateResponse {
  success: true;
  mtime: string;
  /** Content version (size + SHA-256 prefix) — the second half of the STALE_WRITE ETag (RU-15.1 v2 #3). */
  version?: string;
  toolsState: HarnessAgentToolsState;
  hasExampleBlock: boolean;
}

export interface HarnessAgentCreateRequest {
  scope: 'project' | 'user';
  projectSlug?: string;
  /** File stem — must match frontmatter.name and pass the agent name regex. */
  name: string;
  frontmatter: HarnessAgentFrontmatter;
  body?: string;
  /** State A vs B discriminator — same semantics as update. */
  toolsState?: HarnessAgentToolsState;
}

export interface HarnessAgentCreateResponse {
  success: true;
  source: HarnessAgentSourceLocation;
  mtime: string;
  /** Content version (size + SHA-256 prefix) — the second half of the STALE_WRITE ETag (RU-15.1 v2 #3). */
  version?: string;
}

export interface HarnessAgentCopyRequest {
  sourceScope: HarnessAgentSourceScope;
  sourceProjectSlug?: string;
  sourcePluginKey?: string;
  /** Source agent name = file stem. */
  sourceName: string;
  /** plugin destinations forbidden — only project/user allowed. */
  targetScope: 'project' | 'user';
  targetProjectSlug?: string;
  /** When undefined, server uses sourceName. Must pass agent name regex. */
  targetName?: string;
  onConflict: 'overwrite' | 'skip' | 'rename';
  /** Required when sensitive content is detected by the secret heuristic. */
  acknowledgedSecret?: boolean;
}

export interface HarnessAgentCopyResponse {
  success: true;
  target: HarnessAgentSourceLocation;
  skipped: boolean;
  /** Returned when ${CLAUDE_PLUGIN_ROOT} appeared in source. */
  warnings?: Array<'plugin-root-reference'>;
}

export interface HarnessAgentDeleteRequest {
  scope: 'project' | 'user';
  projectSlug?: string;
  name: string;
  expectedMtime?: string;
  /** Content version last read — refuses the write when the content changed, even at the same mtime (RU-15.1 v2 #3). */
  expectedVersion?: string;
}

export interface HarnessAgentDeleteResponse {
  success: true;
}

// ---------------------------------------------------------------------------
// Story BS-27 — Output style panel
//
// Style names and the configured value come from the engine's initialize
// response (`available_output_styles` / `output_style`); the file scan fills
// what the engine does not report (description, source, keep-coding-
// instructions, force-for-plugin, styles of disabled plugins). Measured on
// SDK 0.3.286: plugin styles are namespaced `<plugin>:<name>`, a project file
// shadows a user file of the same name, and `output_style` echoes the
// settings value as-is — it does NOT reflect force-for-plugin or an unknown
// (case-mismatched) value, so those are derived from the file scan.
// ---------------------------------------------------------------------------

/**
 * The engine's name for "no custom style". Kept as the one constant because
 * the panel still needs a card when the engine lookup fails; every other
 * built-in name comes from `available_output_styles`.
 */
export const HARNESS_OUTPUT_STYLE_DEFAULT = 'default';

/** `builtin` = engine-reported names that no scanned file accounts for. */
export type HarnessOutputStyleSource = 'builtin' | 'user' | 'project' | 'plugin';

/**
 * Settings file that carries `outputStyle`, highest priority first:
 *   local   → <project>/.claude/settings.local.json
 *   project → <project>/.claude/settings.json
 *   user    → ~/.claude/settings.json
 */
export type HarnessOutputStyleTarget = 'local' | 'project' | 'user';

export const HARNESS_OUTPUT_STYLE_TARGETS: readonly HarnessOutputStyleTarget[] = ['local', 'project', 'user'];

export interface HarnessOutputStyleCard {
  /** Exact value to write into `outputStyle` (plugin styles carry the `<plugin>:` prefix). */
  name: string;
  source: HarnessOutputStyleSource;
  description?: string;
  /** frontmatter `keep-coding-instructions`; undefined for builtin cards. */
  keepCodingInstructions?: boolean;
  forceForPlugin: boolean;
  /** `<name>@<marketplace>` key of the providing plugin. */
  pluginKey?: string;
  pluginName?: string;
  /** Whether the providing plugin is enabled (plugin cards only). */
  pluginEnabled?: boolean;
  absoluteFile?: string;
  /** Frontmatter could not be parsed — card falls back to the file name with no fields. */
  parseFailed: boolean;
  /** Another source with the same name wins in the engine (project over user). */
  shadowed: boolean;
}

export interface HarnessOutputStyleSettingsEntry {
  target: HarnessOutputStyleTarget;
  /** `outputStyle` value in this file; undefined when the key (or file) is absent, or the engine skips the file. */
  value?: string;
  /** The engine skips this file — comments / trailing commas (RU-10.1.2 v2 #18). */
  engineSkipped?: boolean;
  /** ISO mtime; empty string when the file does not exist. */
  mtime: string;
  /** Content version; empty string when the file does not exist (RU-15.1 v2 #3). */
  version?: string;
}

export interface HarnessOutputStyleListResponse {
  cards: HarnessOutputStyleCard[];
  /** Always the three targets, ordered local → project → user (priority order). */
  settings: HarnessOutputStyleSettingsEntry[];
  /** Engine initialize response; `ok: false` when the lookup failed or timed out. */
  engine:
    | { ok: true; outputStyle: string; availableOutputStyles: string[] }
    | { ok: false };
  /** Configured value (engine-reported, or the settings-file fallback) and the file that set it. */
  configured: { value: string; target: HarnessOutputStyleTarget | null };
  /** Style that actually runs: a forced plugin style, else the configured value, else default when unknown. */
  effective: string;
  /** First enabled plugin style with `force-for-plugin: true`. */
  forced?: { name: string; pluginName: string; pluginKey: string };
  /** The configured value matches no known style name (case-sensitive) → engine runs default. */
  unknownConfigured: boolean;
  /** Settings files the engine skips (RU-10.1.2 v2 #18) — their `outputStyle` is not in effect. */
  engineSkipped?: HarnessEngineSkippedFile[];
}

export interface HarnessOutputStyleApplyRequest {
  target: HarnessOutputStyleTarget;
  /** null (or the default name) removes the `outputStyle` key. */
  style: string | null;
  expectedMtime?: string;
  /** Content version last read — refuses the write when the content changed, even at the same mtime (RU-15.1 v2 #3). */
  expectedVersion?: string;
}

export interface HarnessOutputStyleApplyResponse {
  success: true;
  target: HarnessOutputStyleTarget;
  mtime: string;
  /** Content version (size + SHA-256 prefix) — the second half of the STALE_WRITE ETag (RU-15.1 v2 #3). */
  version?: string;
}

// ---------------------------------------------------------------------------
// Transcript retention — Claude Code's own `cleanupPeriodDays` setting.
//
// When an engine starts, Claude Code deletes chat transcripts
// (`~/.claude/projects/**/*.jsonl`) whose last activity is older than this many
// days (default 30). Hammoc's session list reads those transcripts, so this is
// how long session history lives. The panel edits the user-scope value; a
// project or local settings file that sets its own value wins for engines
// started in that project. Codex keeps its sessions until they are deleted
// another way — there is no counterpart setting to edit.
// ---------------------------------------------------------------------------

/** Claude Code's retention when `cleanupPeriodDays` is unset. */
export const CLAUDE_TRANSCRIPT_RETENTION_DEFAULT_DAYS = 30;

/** The engine requires an integer of at least 1; the upper bound only rejects typos. */
export const CLAUDE_TRANSCRIPT_RETENTION_RANGE = { min: 1, max: 36500 } as const;

export interface HarnessTranscriptRetentionResponse {
  /** `cleanupPeriodDays` in ~/.claude/settings.json; undefined when unset (engine default). */
  userDays?: number;
  /** ISO mtime of ~/.claude/settings.json; empty string when the file does not exist. */
  mtime: string;
  /** Content version of ~/.claude/settings.json; empty string when the file does not exist (RU-15.1 v2 #3). */
  version?: string;
  /** ~/.claude/settings.json cannot be parsed: the engine skips cleanup and Hammoc refuses to write it. */
  userFileInvalid: boolean;
  /** This project's settings files that set their own value (they win for engines started here). */
  overrides: Array<{ target: 'local' | 'project'; days: number }>;
  /**
   * Settings files the engine skips (RU-10.1.2 v2 #18) — their value is not in effect;
   * a skipped ~/.claude/settings.json also reads as `userFileInvalid` (the engine cannot parse it).
   */
  engineSkipped?: HarnessEngineSkippedFile[];
}

export interface HarnessTranscriptRetentionUpdateRequest {
  /** Days to keep; null removes the key (engine default). */
  days: number | null;
  expectedMtime?: string;
  /** Content version last read — refuses the write when the content changed, even at the same mtime (RU-15.1 v2 #3). */
  expectedVersion?: string;
}

export interface HarnessTranscriptRetentionUpdateResponse {
  success: true;
  mtime: string;
  /** Content version (size + SHA-256 prefix) — the second half of the STALE_WRITE ETag (RU-15.1 v2 #3). */
  version?: string;
}

// ---------------------------------------------------------------------------
// Story 29.2 — Snippet management (`%name%` reusable prompts)
//
// The snippet system is Hammoc-native (NOT a Claude Code harness primitive)
// but reuses the same I/O patterns (mtime/STALE_WRITE/HARNESS_FILE_EXISTS),
// so its DTOs sit alongside the harness DTOs for type-system locality.
// ---------------------------------------------------------------------------

/**
 * Snippet scope:
 *   - project   → `<projectRoot>/.hammoc/snippets/<name>.md`
 *   - user      → `~/.hammoc/snippets/<name>.md`
 *   - bundled   → server-bundled snippet directory (read-only)
 */
export type SnippetScope = 'project' | 'user' | 'bundled';

export interface SnippetCard {
  scope: SnippetScope;
  name: string;
  /** First non-empty line of the body, capped to 80 chars. */
  preview?: string;
  /** ISO 8601 mtime — empty string for bundled snippets that lack a stat (rare). */
  mtime: string;
  /** Content version of the body (RU-15.1 v2 #3) — absent when unreadable or from older servers. */
  version?: string;
  /** Bytes on disk. */
  size: number;
}

export interface SnippetListResponse {
  snippets: SnippetCard[];
}

export interface SnippetReadResponse {
  scope: SnippetScope;
  name: string;
  content: string;
  mtime: string;
  /**
   * Content version of `content` (`<byte size>:<sha256 prefix>`, RU-15.1 v2 #3) —
   * sent back as `expectedVersion` (absent from older servers).
   */
  version?: string;
  size: number;
  /** Resolved absolute path on disk. */
  absolutePath: string;
}

export interface SnippetWriteRequest {
  content: string;
  /** Omit to force overwrite (new file creation or explicit bypass). */
  expectedMtime?: string;
  /** The `version` last read — refuses the write if the content changed since,
   * even when the mtime did not (coarse-mtime volumes). Omit with `expectedMtime` to force. */
  expectedVersion?: string;
}

export interface SnippetWriteResponse {
  success: true;
  size: number;
  mtime: string;
  /** Content version of what was written (absent from older servers). */
  version?: string;
}

export interface SnippetDeleteRequest {
  expectedMtime?: string;
  /** The `version` last read — refuses the delete if the content changed since. */
  expectedVersion?: string;
}

export interface SnippetDeleteResponse {
  success: true;
}

/**
 * 4-direction copy matrix:
 *   project ↔ user      → bi-directional
 *   bundled → project   → one-way clone (bundled is read-only)
 *   bundled → user      → one-way clone
 *
 * `targetName` defaults to `sourceName`. When the target file already exists
 * the request fails with HARNESS_FILE_EXISTS unless `onConflict` is set:
 *   - 'abort'      → 409 (default — client renders SnippetCopyConflictDialog)
 *   - 'overwrite'  → replace target body
 *   - 'rename'     → caller MUST supply a fresh `targetName` distinct from any existing target file
 */
export interface SnippetCopyRequest {
  sourceScope: SnippetScope;
  sourceName: string;
  /** Required when sourceScope === 'project'. */
  sourceProjectSlug?: string;
  targetScope: 'project' | 'user';
  targetName?: string;
  /** Required when targetScope === 'project'. */
  targetProjectSlug?: string;
  onConflict?: 'abort' | 'overwrite' | 'rename';
}

export interface SnippetCopyResponse {
  success: true;
  target: {
    scope: 'project' | 'user';
    name: string;
    absolutePath: string;
  };
}

// ---------------------------------------------------------------------------
// Story 30.1 — Harness share-scope (shared / local / fully-ignored) types
// ---------------------------------------------------------------------------

/**
 * Share-scope of a single harness file as inferred from `.gitignore`.
 *
 * - `shared`        — file is tracked by git (committed to the team repo)
 * - `local`         — file path is matched by `.gitignore` (personal-only)
 * - `fullyIgnored`  — the project's `.claude/` directory itself is ignored
 *                     (Mode B project — nothing in `.claude/` reaches git)
 */
export type ShareScope = 'shared' | 'local' | 'fullyIgnored';

/**
 * Project-mode classification derived from running `.gitignore` against the
 * virtual `.claude/settings.json` path. Mode A = team-shared harness; Mode B =
 * private (the entire `.claude/` is ignored).
 */
export type ShareMode = 'A' | 'B' | 'unknown';

export interface HarnessShareScopeRequest {
  /** Currently always `'project'` — `.gitignore` does not apply to user scope. */
  scope: 'project';
  projectSlug: string;
  /** Project-relative POSIX paths inside `.claude/` (or sibling files like `.mcp.json`). */
  paths: string[];
}

/**
 * Why a `shared` path stays shared no matter what `.gitignore` pattern is
 * added to the project — so a "move to local" flow does not offer a pattern
 * that cannot help (RU-10.2.1 신규-A).
 *
 * - `tracked` — git already tracks the file; ignore rules never apply to it
 * - `negated` — a work-tree `.gitignore` rule (`source` line `line`, `pattern`
 *               starting with `!`) re-includes it; a rule in a nested
 *               `.gitignore` beats anything the project's root one adds, so
 *               the fix is to remove or narrow that rule
 */
export type ShareScopeSharedReason =
  | { kind: 'tracked' }
  | { kind: 'negated'; source: string; line: number; pattern: string };

export interface HarnessShareScopeResponse {
  /** Mode classification (derived from `.claude/settings.json` virtual path). */
  mode: ShareMode;
  /** Per-path verdict — keys mirror the `paths` request, values are `ShareScope`. */
  cards: Record<string, ShareScope>;
  /**
   * For `shared` paths only, when git explains why the path is shared beyond
   * "no rule ignores it" (keys mirror `paths`). Absent outside a git work tree.
   */
  sharedReasons?: Record<string, ShareScopeSharedReason>;
}

// ---------------------------------------------------------------------------
// Story 30.2 — Static harness lint (7 rules across 5 domains)
// ---------------------------------------------------------------------------

/**
 * Discriminated rule identifiers — 7 rules total. Each is also the i18n key
 * fragment under `harness.tools.lint.rule.<id>.{title,description,message}`
 * and the preferences toggle under `harness.tools.lint.preferences.ruleLabel.<id>`.
 */
export type LintRuleId =
  | 'naming/duplicate-across-sources'
  | 'hook/matcher-regex-invalid'
  | 'parse/yaml-json-error'
  | 'mcp/command-not-on-path'
  | 'mcp/url-invalid'
  | 'agent/tools-non-standard'
  | 'hook/env-var-undefined';

export const LINT_RULE_IDS: readonly LintRuleId[] = [
  'naming/duplicate-across-sources',
  'hook/matcher-regex-invalid',
  'parse/yaml-json-error',
  'mcp/command-not-on-path',
  'mcp/url-invalid',
  'agent/tools-non-standard',
  'hook/env-var-undefined',
] as const;

/**
 * JSON-safe rule id used in i18n keys. The canonical `LintRuleId` contains
 * `/` which collides with i18next's default `.` key separator, so we map to
 * camelCase segments for the locale files. The mapping is one-to-one and
 * the inverse is rarely needed (the rule id always travels with the issue
 * payload).
 */
export const LINT_RULE_I18N_KEY: Readonly<Record<LintRuleId, string>> = {
  'naming/duplicate-across-sources': 'namingDuplicate',
  'hook/matcher-regex-invalid': 'hookMatcherRegexInvalid',
  'parse/yaml-json-error': 'parseYamlJsonError',
  'mcp/command-not-on-path': 'mcpCommandNotOnPath',
  'mcp/url-invalid': 'mcpUrlInvalid',
  'agent/tools-non-standard': 'agentToolsNonStandard',
  'hook/env-var-undefined': 'hookEnvVarUndefined',
} as const;

export type LintSeverity = 'warn' | 'error';

/**
 * Default ON/OFF state per rule. `mcp/command-not-on-path` is opt-in (default
 * OFF) per Story 30.2 AC4.b — the spike #2 (2026-05-11) measured ~67% server-
 * vs-CLI PATH match rate, below the 80% threshold for ON-by-default. The
 * other six rules default to ON.
 */
export const LINT_RULE_DEFAULTS: Readonly<Record<LintRuleId, boolean>> = {
  'naming/duplicate-across-sources': true,
  'hook/matcher-regex-invalid': true,
  'parse/yaml-json-error': true,
  'mcp/command-not-on-path': false,
  'mcp/url-invalid': true,
  'agent/tools-non-standard': true,
  'hook/env-var-undefined': true,
} as const;

/** The 5 lint domains — matches the 5 sub-section nav slots that surface a count badge. */
export type LintCardDomain = 'skill' | 'mcp' | 'hook' | 'command' | 'agent';

export const LINT_CARD_DOMAINS: readonly LintCardDomain[] = [
  'skill',
  'mcp',
  'hook',
  'command',
  'agent',
] as const;

/**
 * Issue location — discriminated by source kind. `'line'` is used by parser
 * errors that already have a file/line position from the parser wrapper;
 * `'path'` is a dot/bracket path the panel resolves to a DOM ref via
 * `useCardFieldFocus()` (e.g. `['mcpServers', 'context7', 'command']`,
 * `['tools', '2']`, `['matcher']`).
 */
export type LintIssueLocation =
  | { kind: 'line'; line: number }
  | { kind: 'path'; path: string[] };

/**
 * One lint finding. Severity collapses into the `(error, warn)` count badge
 * for the section nav and the inline marker on the card header. The
 * `messageI18nKey` is fully resolved (already includes the `harness.tools.lint`
 * prefix) so the client just calls `t(key, vars)`.
 */
export interface LintIssue {
  ruleId: LintRuleId;
  severity: LintSeverity;
  /** 'local' = an MCP server or hook of this project's local (this PC only) scope. */
  cardScope: 'project' | 'user' | 'local' | 'plugin';
  /** Card name — `HarnessSkillCard.name`, `HarnessMcpCard.name`, etc. May be empty for parser errors that never produced a card. */
  cardName: string;
  cardDomain: LintCardDomain;
  /**
   * Plugin-scope issues only: the `<plugin>@<marketplace>` key of the plugin
   * the item belongs to. Several plugins can each ship an item of the same
   * name, so `cardScope: 'plugin'` + `cardName` alone does not say whose card
   * the issue is (RU-10.2.1 v2 #20).
   */
  pluginKey?: string;
  /**
   * For hook issues only — the event group the matcher/config lives under.
   * Lets the marker uniquely identify a card when the same hook command appears
   * across multiple events.
   */
  hookEvent?: HarnessHookEvent;
  /**
   * For hook parse errors only — the settings file the unreadable record is about.
   * Several hook files can fail at once; this, not the name, says which one the
   * issue opens (RU-11.3 v2 verify21 신규-A).
   */
  file?: string;
  /** The path is a folder, not a file — nothing to open or fix there (RU-11.3 v2 verify21 신규-A). */
  notAFile?: boolean;
  location: LintIssueLocation;
  messageI18nKey: string;
  messageI18nVars?: Record<string, string | number>;
}

export interface HarnessLintResponse {
  issues: LintIssue[];
  /** Rule preferences after server-side defaults are applied to the user's stored toggles. */
  rulePreferences: Record<LintRuleId, boolean>;
  /** ISO timestamp the evaluation completed — clients can show staleness if needed. */
  evaluatedAt: string;
}

// ---------------------------------------------------------------------------
// Story BS-29: harness onboarding status — GET /api/harness/onboarding-status
// ---------------------------------------------------------------------------

/**
 * One onboarding axis. `'unknown'` = the check itself threw; it is NOT counted
 * as missing, so a failing probe never raises the banner on a false positive.
 * `'unapproved'` (Story BS-40) = Codex project hooks exist but Codex will not
 * run them yet (project untrusted or hooks awaiting approval) — not missing
 * either; the overview's Codex hook approval notice carries it.
 */
export type HarnessOnboardingAxisState = 'ok' | 'missing' | 'unknown' | 'unapproved';

export interface HarnessOnboardingStatus {
  /**
   * Engine the rules-file and project-hooks axes were judged for — the
   * requested one, or the project's effective default engine when omitted.
   */
  engine: EngineProvider;
  /** The project path sits inside a git repository (parent repositories count). */
  gitRepo: HarnessOnboardingAxisState;
  /** `<projectRoot>/.gitignore` exists. */
  gitignore: HarnessOnboardingAxisState;
  /** The engine's root rules file exists — `CLAUDE.md` (claude) / `AGENTS.md` (codex). */
  rulesFile: HarnessOnboardingAxisState;
  /**
   * At least one hook is defined in the project's engine config — claude: the
   * project's `.claude/` (disabled ones included); codex: `.codex/hooks.json`
   * or a `hooks` table in `.codex/config.toml`. For codex the axis is `'ok'`
   * only when those hooks are also trusted and approved (Story BS-40) — hooks
   * awaiting approval read `'unapproved'`, which only the codex judgement
   * yields and which is not missing. When the approval state cannot be read
   * (CLI missing · too old · probe failed) presence alone decides, as before.
   */
  projectHooks: HarnessOnboardingAxisState;
  /** True when any axis is `'missing'`. */
  anyMissing: boolean;
}

// ---------------------------------------------------------------------------
// Story BS-40: Codex project hook approval — /api/harness/codex-hooks
// ---------------------------------------------------------------------------

/**
 * Whether Codex could be asked about its hooks. Anything but `'ok'` means no
 * approval state was read: `'cli-missing'` (no binary — nothing spawned),
 * `'unsupported'` (the installed Codex has no `hooks/list`), `'probe-failed'`
 * (app-server failed to start or answer).
 */
export type CodexHookAvailability = 'ok' | 'cli-missing' | 'unsupported' | 'probe-failed';

/** Codex's own trust verdict for one hook (`hooks/list` `trustStatus`). */
export type CodexHookTrustStatus = 'managed' | 'untrusted' | 'trusted' | 'modified';

export type CodexHookHandlerType = 'command' | 'mcpTool' | 'prompt' | 'agent';

/** One hook as Codex reports it for the project (`hooks/list`, verbatim where it matters). */
export interface CodexHookCard {
  /** `hooks/list` `key`, verbatim — the approval record's key in Codex's user config. */
  key: string;
  /** Codex's hash of the hook. Hammoc never computes one; an approval records exactly this value. */
  currentHash: string;
  trustStatus: CodexHookTrustStatus;
  /** project | user | plugin | system | mdm | … (Codex's vocabulary, passed through). */
  source: string;
  sourcePath: string;
  /** camelCase as Codex reports it (`postToolUse`); the UI shows the hooks.json PascalCase form. */
  eventName: string;
  matcher: string | null;
  handlerType: CodexHookHandlerType;
  /** Full command text for `command` handlers — never truncated. */
  command?: string;
  mcpServer?: string;
  mcpTool?: string;
  timeoutSec: number;
  statusMessage?: string | null;
  enabled: boolean;
  isManaged: boolean;
  /** Only project hooks Codex does not manage can be approved/revoked from Hammoc. */
  actionable: boolean;
}

export type CodexProjectTrust = 'trusted' | 'untrusted' | 'not-applicable';

/** GET /api/harness/codex-hooks — always 200 once the project resolves. */
export interface CodexHookState {
  availability: CodexHookAvailability;
  /** probe-failed only. */
  errorMessage?: string;
  /** Same presence rule as the onboarding Codex hooks axis. */
  hasProjectHookFiles: boolean;
  /** Absolute paths of the project's `.codex/` hook files that exist. */
  hookFiles: string[];
  projectTrust: CodexProjectTrust;
  /** Untrusted only — the path Codex asks to trust (its own spelling: the git root, lowercased on Windows). */
  trustTarget?: string;
  /** [] while untrusted (Codex omits project hooks then) and for summary reads. */
  hooks: CodexHookCard[];
  warnings: string[];
  errors: Array<{ path: string; message: string }>;
  /** Enabled actionable hooks awaiting approval (untrusted · modified); null while the project is untrusted. */
  pendingCount: number | null;
  /** Codex answered + hook files present + (project untrusted or pendingCount > 0). */
  needsAttention: boolean;
  /** Fingerprint of the pending set — same set, same value. Only when needsAttention. */
  signature: string | null;
}

/** POST /api/harness/codex-hooks/approve — one hook, the hash the user saw, the confirmation flag. */
export interface CodexHookApproveRequest {
  projectSlug: string;
  key: string;
  expectedHash: string;
  acknowledged: true;
}

/** POST /api/harness/codex-hooks/revoke */
export interface CodexHookRevokeRequest {
  projectSlug: string;
  key: string;
}

/** POST /api/harness/codex-hooks/trust-project — the trustTarget the user saw. */
export interface CodexProjectTrustRequest {
  projectSlug: string;
  trustTarget: string;
}
