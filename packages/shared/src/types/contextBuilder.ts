// Story 31.2: SessionStart context-builder shared types (Epic 31)
//
// Single source of truth for the declarative "context builder" manifest that
// drives the generated `.hammoc/hooks/context-builder.mjs` SessionStart hook
// script and the `.claude/settings.json` `hooks.SessionStart` entry.
//
// The manifest at `<projectRoot>/.hammoc/context-builder.json` is the SSoT;
// the script + settings entry are GENERATED artifacts derived from it. Server
// (`contextBuilderService`) and client (`contextBuilderStore`) both import
// these types, so they live in `packages/shared` (one-way dependency
// `shared → server/client`).

import type { HarnessEngineSkippedFile } from './harness.js';

/**
 * The 5 built-in dynamic variable identifiers, mirroring Epic 31 § Story 31.2
 * Scope examples (*"현재 브랜치 / 활성 BMad 스토리 / 최근 커밋 N개 / 오늘 날짜 /
 * 미커밋 파일 개수"*). Each is recomputed at script runtime on every session
 * start (AC2.b) — never snapshotted at generation time.
 */
export type ContextBuilderVariableId =
  | 'gitBranch'
  | 'activeBmadStory'
  | 'recentCommits'
  | 'today'
  | 'uncommittedCount';

/**
 * Ordered list of the built-in variable IDs — single source of truth shared by
 * the server (zod validation + script generation) and the client
 * (`CONTEXT_BUILDER_VARIABLES` widget definitions). Order is the canonical
 * display order in the toggle list.
 */
export const CONTEXT_BUILDER_VARIABLE_IDS: readonly ContextBuilderVariableId[] = [
  'gitBranch',
  'activeBmadStory',
  'recentCommits',
  'today',
  'uncommittedCount',
] as const;

/** One user-defined shell command block (AC5). */
export interface ContextBuilderCustomCommand {
  /** The shell command whose stdout is appended as a context block. */
  command: string;
  /**
   * AC5.b — only `acknowledged: true` commands are written into the generated
   * script. The acknowledgement is the explicit "I understand this runs every
   * session" confirmation captured by the security checkbox.
   */
  acknowledged: boolean;
}

/**
 * The declarative manifest — single source of truth for one project's context
 * builder. Persisted at `<projectRoot>/.hammoc/context-builder.json`.
 */
export interface ContextBuilderManifest {
  /** Schema version — bump only on a breaking shape change. */
  version: 1;
  /**
   * AC1.f — when false the generated script + settings entry are removed and
   * NOT regenerated (the declaration is retained so re-enabling restores it).
   */
  enabled: boolean;
  /** Reference files, as project-root-relative POSIX paths (e.g. `docs/architecture.md`). */
  files: string[];
  /** Built-in dynamic variables, on/off. A full record of all 5 IDs. */
  variables: Record<ContextBuilderVariableId, boolean>;
  /** N for the `recentCommits` variable (default 5). Ignored when that variable is off. */
  recentCommitsCount?: number;
  /** User-defined shell command blocks (AC5). */
  customCommands: ContextBuilderCustomCommand[];
}

/**
 * GET /api/harness/context-builder/:projectSlug response.
 *
 * When the manifest file does not yet exist the server returns a default
 * (disabled, empty) manifest with `mtime: ''` so the panel opens in an
 * empty-state instead of erroring (API table — *"매니페스트 없음 → 빈 기본
 * 매니페스트 반환도 허용"*).
 */
export interface ContextBuilderReadResponse {
  manifest: ContextBuilderManifest;
  /** ISO 8601 mtime of the manifest — STALE_WRITE ETag. Empty string when the file is absent. */
  mtime: string;
  /**
   * Content version of the manifest file (RU-15.1 v2 #3) — sent back as `expectedVersion`
   * beside `expectedMtime`, so a write that kept the mtime is still caught. Absent when the
   * file is absent.
   */
  version?: string;
  /**
   * True when the shared runner the SessionStart entry starts is in place
   * (`~/.hammoc/bin/context-builder-runner.mjs` — Story 62.2; before it, the
   * project's own generated `.hammoc/hooks/context-builder.mjs`).
   */
  scriptExists: boolean;
  /**
   * True when a Hammoc-managed `hooks.SessionStart` entry is registered in a
   * `.claude/settings.json` the engine reads — false while the engine skips that file
   * (RU-10.1.2 v2 #18: comments / trailing commas), so the entry runs in no Claude session.
   */
  entryRegistered: boolean;
  /** RU-10.1.2 v2 #18: `.claude/settings.json` as the engine skips it — the panel offers the rewrite. */
  engineSkipped?: HarnessEngineSkippedFile[];
  /**
   * Story 62.2: the manifest file was changed outside Hammoc and the change waits for a
   * person. `manifest` above is the last accepted one — the one that runs. `null` here =
   * the file was deleted. Absent = nothing waiting.
   */
  externalChange?: ContextBuilderExternalChange;
  /**
   * RU-09.1.1 v2 #7: the record of the accepted manifest cannot be read or is broken — no
   * manifest runs until it is restored, and nothing is listed as waiting.
   */
  guardedRecordUnreadable?: true;
  /**
   * RU-09.1.1 v2 #71: with the flag above — the record is not used because an unfinished move
   * of the project holds it (undone or settled from the project list, not restored from a backup).
   */
  guardedRecordHeldByMove?: true;
}

/** Story 62.2: a hand edit of the manifest waiting for a person. */
export interface ContextBuilderExternalChange {
  /** The manifest found in the file; `null` = the file was deleted. */
  manifest: ContextBuilderManifest | null;
  /** ISO 8601 — when Hammoc first saw it. */
  detectedAt: string;
}

/** POST /api/harness/context-builder/:projectSlug/external-change body (Story 62.2). */
export interface ContextBuilderExternalChangeRequest {
  action: 'accept' | 'discard';
  /** The waiting manifest the panel showed (`null` = shown as deleted); a different one is refused (409). */
  expected: ContextBuilderManifest | null;
}

/**
 * PUT /api/harness/context-builder/:projectSlug response (save + generate).
 * Extends the write ETag with the generated artifact locations.
 */
export interface ContextBuilderGenerateResponse {
  /** ISO 8601 mtime of the manifest after the write — next STALE_WRITE ETag. */
  mtime: string;
  /** Content version of the manifest written — the next write's `expectedVersion`. */
  version?: string;
  /** Absolute path of the generated script (empty string when manifest.enabled === false). */
  scriptPath: string;
  /** ISO 8601 mtime of `.claude/settings.json` after the entry registration. */
  settingsMtime: string;
  /**
   * AC5.c — indices (into `manifest.customCommands`) whose command string the
   * secret heuristic flagged. NON-BLOCKING: the save still succeeds; the client
   * surfaces these as a notice ("고지"), never a hard block. Empty/omitted when
   * nothing matched.
   */
  secretWarningCommandIndices?: number[];
}

/** POST /api/harness/context-builder/:projectSlug/disable response. */
export interface ContextBuilderDisableResponse {
  success: true;
  /** mtime of the manifest the turn-off wrote — the next write's `expectedMtime`. */
  mtime: string;
  /** Content version of that manifest — the next write's `expectedVersion`. */
  version?: string;
}

/**
 * Canonical command-path marker of the LEGACY Hammoc-managed SessionStart entry
 * (`node "<abs>/.hammoc/hooks/context-builder.mjs"` — a script generated into each
 * project). AC1.e / AC3.a identify ownership purely by the command string — no extra
 * metadata key is written into settings.json (the path IS the ownership identifier).
 * Story 62.2 replaced that script with one shared runner; an entry carrying this marker
 * is still Hammoc's and is rewritten to the runner form before Claude starts there.
 */
export const CONTEXT_BUILDER_SCRIPT_MARKER = '.hammoc/hooks/context-builder.';

/**
 * Story 62.2: marker of the current Hammoc-managed SessionStart entry —
 * `node "<~/.hammoc>/bin/context-builder-runner.mjs" "<projectRoot>"`. The runner reads
 * only the manifest a person accepted (kept outside the project), so a hand edit inside
 * the project never runs.
 */
export const CONTEXT_BUILDER_RUNNER_MARKER = '.hammoc/bin/context-builder-runner.mjs';

/** Is this SessionStart command Hammoc's context-builder entry (either form)? */
export function isContextBuilderManagedCommand(command: string): boolean {
  const normalized = command.replace(/\\/g, '/');
  return normalized.includes(CONTEXT_BUILDER_RUNNER_MARKER) || normalized.includes(CONTEXT_BUILDER_SCRIPT_MARKER);
}

/**
 * Build the default empty manifest (disabled, no files, all variables off, no
 * custom commands). Shared by the server empty-state GET and the client store's
 * initial state so the two never drift.
 */
export function createDefaultContextBuilderManifest(): ContextBuilderManifest {
  return {
    version: 1,
    enabled: false,
    files: [],
    variables: {
      gitBranch: false,
      activeBmadStory: false,
      recentCommits: false,
      today: false,
      uncommittedCount: false,
    },
    recentCommitsCount: 5,
    customCommands: [],
  };
}
