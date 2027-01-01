// Type declarations for the public API of agent-repo-move.

export declare const VERSION: string;
export declare const PROVIDERS: readonly ProviderName[];

export type ProviderName = 'claude' | 'hammoc' | 'codex' | 'project' | 'git';
export type NoteProvider = ProviderName | 'repo';
export type NoteLevel = 'info' | 'warn' | 'error';

export declare const CODES: Readonly<{
  MISSING_ARGS: 'MISSING_ARGS';
  UNSUPPORTED_PATH: 'UNSUPPORTED_PATH';
  DEST_INVALID_CHARS: 'DEST_INVALID_CHARS';
  SAME_PATH: 'SAME_PATH';
  NESTED_PATH: 'NESTED_PATH';
  SOURCE_NOT_DIR: 'SOURCE_NOT_DIR';
  DEST_EXISTS: 'DEST_EXISTS';
  SOURCE_STILL_EXISTS: 'SOURCE_STILL_EXISTS';
  DEST_NOT_DIR: 'DEST_NOT_DIR';
  UNKNOWN_PROVIDER: 'UNKNOWN_PROVIDER';
  AMBIGUOUS_SPACE_SIBLING: 'AMBIGUOUS_SPACE_SIBLING';
  RECENT_SESSION_WRITE: 'RECENT_SESSION_WRITE';
  PLAN_BLOCKED: 'PLAN_BLOCKED';
  PLAN_READ_FAILED: 'PLAN_READ_FAILED';
  SOURCE_BUSY: 'SOURCE_BUSY';
  FILE_BUSY: 'FILE_BUSY';
  PERMISSION_DENIED: 'PERMISSION_DENIED';
  DISK_FULL: 'DISK_FULL';
  SOURCE_DELETE_FAILED: 'SOURCE_DELETE_FAILED';
  CODEX_DB_LOCKED: 'CODEX_DB_LOCKED';
  CODEX_DB_FAILED: 'CODEX_DB_FAILED';
  FILE_KEPT_CHANGING: 'FILE_KEPT_CHANGING';
  GIT_FAILED: 'GIT_FAILED';
  APPLY_FAILED: 'APPLY_FAILED';
  CLAUDE_SLUG_MERGE: 'CLAUDE_SLUG_MERGE';
  CLAUDE_MERGE_CONFLICT: 'CLAUDE_MERGE_CONFLICT';
  CLAUDE_JSON_MERGED: 'CLAUDE_JSON_MERGED';
  CLAUDE_JSON_UNPARSABLE: 'CLAUDE_JSON_UNPARSABLE';
  SQLITE_UNAVAILABLE: 'SQLITE_UNAVAILABLE';
  ZSTD_UNAVAILABLE: 'ZSTD_UNAVAILABLE';
  CODEX_DB_UNREADABLE: 'CODEX_DB_UNREADABLE';
  CODEX_TRUST_CONFLICT: 'CODEX_TRUST_CONFLICT';
  GIT_UNAVAILABLE: 'GIT_UNAVAILABLE';
  GIT_MAIN_REPO_NOT_FOUND: 'GIT_MAIN_REPO_NOT_FOUND';
  GIT_SUBMODULE: 'GIT_SUBMODULE';
  DOCS_MENTION_OLD_PATH: 'DOCS_MENTION_OLD_PATH';
  HAMMOC_SERVER_RUNNING: 'HAMMOC_SERVER_RUNNING';
  HAMMOC_RESTART_NEEDED: 'HAMMOC_RESTART_NEEDED';
  HAMMOC_RUNNER_DIR_CONFLICT: 'HAMMOC_RUNNER_DIR_CONFLICT';
  HAMMOC_ARCHIVE_DIR_CONFLICT: 'HAMMOC_ARCHIVE_DIR_CONFLICT';
  HAMMOC_OBSERVABILITY_CONFLICT: 'HAMMOC_OBSERVABILITY_CONFLICT';
  HAMMOC_GUARDED_DIR_CONFLICT: 'HAMMOC_GUARDED_DIR_CONFLICT';
  HAMMOC_LOCAL_DISABLED_CONFLICT: 'HAMMOC_LOCAL_DISABLED_CONFLICT';
  JOURNAL_CREATE_FAILED: 'JOURNAL_CREATE_FAILED';
  JOURNAL_NOT_FOUND: 'JOURNAL_NOT_FOUND';
  NO_MOVE_TO_UNDO: 'NO_MOVE_TO_UNDO';
  NOT_UNDOABLE: 'NOT_UNDOABLE';
  MOVE_RUNNING: 'MOVE_RUNNING';
  NOT_FINISHED: 'NOT_FINISHED';
  UNDONE: 'UNDONE';
  KEPT_LATER_CHANGES: 'KEPT_LATER_CHANGES';
  KEPT_RECREATED: 'KEPT_RECREATED';
  BOTH_PATHS_EXIST: 'BOTH_PATHS_EXIST';
  MOVED_FOLDER_MISSING: 'MOVED_FOLDER_MISSING';
  UNDO_STEP_FAILED: 'UNDO_STEP_FAILED';
}>;

export type MoveCode = (typeof CODES)[keyof typeof CODES];

export declare class MoveError extends Error {
  constructor(
    message: string,
    options?: { code?: MoveCode; path?: string; journalId?: string; rollbackIncomplete?: boolean; cause?: unknown },
  );
  readonly name: 'MoveError';
  code: MoveCode;
  path?: string;
  journalId?: string;
  rollbackIncomplete?: boolean;
}

export interface PlanNote {
  code: MoveCode;
  level: NoteLevel;
  provider: NoteProvider;
  message: string;
  path?: string;
  /**
   * The record left under its old name (since 0.5.10), on a Hammoc conflict note
   * (`HAMMOC_*_CONFLICT`): `path` is the destination it could not take — there already, or taken
   * in this move by a record under another name of the same path (the engine's name goes first).
   */
  from?: string;
}

export type OpKind = 'move-dir' | 'rename' | 'rewrite' | 'rewrite-whole' | 'remove' | 'sqlite' | 'exec';
export type OpPhase = 'move' | 'rename' | 'rewrite' | 'remove' | 'cleanup' | 'sqlite' | 'post';

export interface PlanOp {
  phase: OpPhase;
  provider: NoteProvider | string;
  kind: OpKind;
  label: string;
  /** Replacements (rewrite), rows (sqlite). */
  count?: number;
  /** Bytes this step adds to the undo backup. */
  bytes?: number;
  from?: string;
  to?: string;
  file?: string;
  target?: string;
  cmd?: string;
  args?: string[];
  cwd?: string;
  [key: string]: unknown;
}

export interface SlugPair {
  from: string;
  to: string;
}

export interface MovePlan {
  version: string;
  from: string;
  to: string;
  /**
   * Where the folder that moves really is: `from` with the links on the way followed (a link whose
   * target is gone, to the target it stores), as the engine names paths — what a recorded path is
   * checked against to tell whether it is in the moving folder. When `from` is itself a link the
   * move renames, that link is what moves: its own entry, not where it leads. Kept in the journal.
   */
  fromEngine: string;
  /**
   * Where it really is after the move, the same way. A path in the records reached only by
   * `fromEngine` (`from` given through a link) is written under this one, not under `to` as given
   * (since 0.5.6), and undo takes it back to `fromEngine`. Kept in the journal.
   */
  toEngine: string;
  home: string;
  codexHome: string;
  hammocHome: string;
  /** Claude Code's config folder this plan used (since 0.5.11). */
  claudeHome: string;
  platform: NodeJS.Platform;
  ci: boolean;
  lenient: boolean;
  caseOnly: boolean;
  alreadyMoved: boolean;
  /**
   * `from` and `to` are the same path (planned with `alreadyMoved`): nothing moves; the
   * records the path keeps under another folder name (its old full-length name; for a path
   * reached through a link, the name of that spelling) take the engine's name, which comes
   * from the real path. Only the claude and hammoc providers run. `ops` is empty when there
   * is nothing to rename.
   */
  recordsOnly: boolean;
  minimal: boolean;
  ops: PlanOp[];
  notes: PlanNote[];
  summaries: Partial<Record<ProviderName, string>>;
  /**
   * `slugPairs`: old -> new project folder name of every project whose records move — the one
   * moved and each project inside it, whatever spelling its records give it (a link on the way,
   * a link to a folder inside; since 0.5.5), plus the old names of the project itself. A project
   * inside whose records stay where they are (a link inside leading out) has no pair.
   *
   * `pathPairs` (since 0.5.7): only for a move that takes the two spellings of the folder to one
   * destination — `from` given through a link and `fromEngine`, with no link on the way to `to`
   * (`to` is `toEngine`) — where the move writes both the same: old -> new of every project path
   * the records give in the folder (each Claude project folder's index or cwd, the keys of
   * ~/.claude.json's per-project settings, Codex's thread index and config.toml keys), the old one
   * as it was spelled. The deepest `to` comes first, and of one `to`, the spelling the move takes
   * first (`from` as given, then the real path). Undo takes a path at the destination, in a file
   * changed after the move, back by the first pair whose `to` is that path or holds it, and a path
   * no pair holds to `fromEngine` (an engine working there after the move records the real path);
   * a caller working out where undo puts a path follows the same rule. Absent for any other move.
   *
   * `slugFields` (since 0.5.9): the JSON fields whose whole value is a project folder name. In
   * Hammoc's runner records and schedule a move changes the name only in these and in a path to the
   * Claude project folder (`.claude/projects/<name>`), and undo takes back the same places. Absent
   * from the journal of an older move, which changed the name as a word anywhere in those records;
   * its undo takes that back.
   */
  mapping: { ci: boolean; lenient: boolean; dirPairs: SlugPair[]; slugPairs: SlugPair[]; slugFields?: string[]; pathPairs?: SlugPair[] };
  /**
   * The project folder name of the repository itself (Claude Code / Hammoc slug), before and
   * after: the engine's name, made from the path it really works in (links followed).
   */
  slug: SlugPair;
  /** Expected size of the undo backup. */
  backupBytes: number;
  blocked: boolean;
}

export interface PlanMoveOptions {
  from: string;
  to: string;
  home?: string;
  codexHome?: string;
  /** Claude Code config folder (defaults to CLAUDE_CONFIG_DIR, then <home>/.claude); a named folder holds .claude.json. Since 0.5.11. */
  claudeHome?: string;
  hammocHome?: string;
  /**
   * The folder was moved by hand; only fix the records. With `to` equal to `from` it renames
   * the records of a path that did not move (see `MovePlan.recordsOnly`) instead of being
   * refused with SAME_PATH. For a path reached through a link, pass that spelling: the real
   * path alone does not tell which link the records were named after.
   */
  alreadyMoved?: boolean;
  minimal?: boolean;
  deep?: boolean;
  /**
   * Plan even if a session looks active: a transcript written in the last two minutes in a
   * folder the plan takes records from or merges them into, which blocks the plan otherwise
   * (RECENT_SESSION_WRITE, one note per Claude folder; then `warn` instead of `error`).
   */
  force?: boolean;
  only?: ProviderName[];
  platform?: NodeJS.Platform;
  /** Replaces the `node:sqlite` loader (tests); resolve to null to simulate a runtime without it. */
  loadSqlite?: () => Promise<typeof import('node:sqlite') | null>;
}

export interface MoveWarning {
  code: MoveCode;
  path?: string;
  message: string;
}

export interface ApplyResult {
  journalId: string;
  journalDir: string;
  steps: number;
  warnings: MoveWarning[];
  slug: SlugPair;
  backupBytes: number;
}

export interface ApplyOptions {
  log?: (op: PlanOp, progress: { index: number; total: number }) => void;
}

export interface UndoProgress {
  code: 'UNDONE';
  type: string;
  path: string;
  message: string;
  /** 1-based position among the steps this undo had to revert. */
  index: number;
  total: number;
}

export interface UndoIssue {
  code: MoveCode;
  type?: string;
  path?: string;
  message: string;
}

export type JournalStatus = 'in-progress' | 'done' | 'rolled-back' | 'rollback-incomplete' | 'undo-incomplete';

export interface UndoResult {
  journalId: string;
  /** Where the repository was (the move's destination). */
  from: string;
  /** Where it is again (the move's origin). */
  to: string;
  status: JournalStatus;
  slug: SlugPair | null;
  failures: UndoIssue[];
  /**
   * `KEPT_LATER_CHANGES` / `KEPT_RECREATED`: `path` is where the file is once the undo is over —
   * through the folder moves this undo made (since 0.5.10; before, where it was when its step was
   * undone, inside a folder taken back after it).
   */
  notes: UndoIssue[];
}

export interface MoveSummary {
  id: string;
  from: string;
  to: string;
  /**
   * The journal's `meta.fromEngine` / `meta.toEngine` ({@link MovePlan.fromEngine}): where the
   * moving folder really was and is, so a path recorded as the real one can be followed through
   * the move after a link on the way is gone — under `toEngine` when the move did not reach it by
   * `from` as given (since 0.5.6). Null for a move journaled before 0.5.5.
   */
  fromEngine: string | null;
  toEngine: string | null;
  /**
   * The journal's `mapping.pathPairs` ({@link MovePlan.mapping}): for a move that took the two
   * spellings of the folder to one destination, the spelling each project path the records gave
   * had — how undo takes a path at the destination back. Null for any other move, and for a move
   * journaled before 0.5.7 (its undo takes such paths back as `from` was given).
   */
  pathPairs: SlugPair[] | null;
  status: JournalStatus;
  startedAt: string | null;
  finishedAt: string | null;
  undoneAt: string | null;
  slug: SlugPair | null;
  backupBytes: number;
  backupForgotten: boolean;
  undoable: boolean;
  /** The applying process died before the move finished or rolled back. */
  interrupted: boolean;
}

/**
 * The step of a journaled move that moved the folder, as undo would take it (since 0.5.7): the
 * answer {@link undoMove} acts on, read only.
 */
export interface UndoFolderStep {
  /**
   * Where the folder is now: the move's `to` as given, or — a link on the way to it gone — where
   * the move really put it (`toEngine`). Null when it is at neither; with no `problem`, it is back
   * at its origin already (or never moved), and undo has no folder to move.
   */
  from: string | null;
  /**
   * Where undo takes it: the move's `from` as given while it still leads where the folder was
   * (the links on the way followed), otherwise the real path it had (`fromEngine`) — not a new
   * folder in place of a link that is gone.
   */
  to: string;
  /**
   * What the step would stop at, null when it goes through. MOVED_FOLDER_MISSING: the folder is at
   * neither end of its destination, nor back — undo refuses before it changes anything. BOTH_PATHS_EXIST:
   * something is at `to` already — this step stops after the others are taken back (and can be retried).
   */
  problem: { code: 'MOVED_FOLDER_MISSING' | 'BOTH_PATHS_EXIST'; type: 'move'; path: string; message: string } | null;
}

export declare function resolveHomes(o?: { home?: string; codexHome?: string; claudeHome?: string; hammocHome?: string }): {
  home: string;
  codexHome: string;
  hammocHome: string;
  claudeHome: string;
  /** `.claude.json`: inside claudeHome when one is named, else in the home. */
  claudeJson: string;
};
export declare function planMove(o: PlanMoveOptions): Promise<MovePlan>;
export declare function applyMove(plan: MovePlan, options?: ApplyOptions): Promise<ApplyResult>;
/**
 * Reverts a move (the latest undoable one when no id is given). Refused with MOVED_FOLDER_MISSING,
 * before anything is taken back, when the folder the move moved is at neither end of its destination
 * nor back at its origin ({@link undoFolderStep}).
 */
export declare function undoMove(o?: { home?: string; id?: string; log?: (p: UndoProgress) => void }): Promise<UndoResult>;
/**
 * Where undoing a move (the latest undoable one when no id is given, as {@link undoMove} picks it)
 * would find the folder it moved and take it, read only; null when the move moved no folder (records
 * only) or that step is undone already.
 */
export declare function undoFolderStep(o?: { home?: string; id?: string }): Promise<UndoFolderStep | null>;
export declare function listMoves(o?: { home?: string }): Promise<MoveSummary[]>;
export declare function forgetMove(o?: { home?: string; id?: string }): Promise<{ journalId: string; freedBytes: number }>;
export declare function formatPlan(plan: MovePlan): string;
export declare function formatBytes(n: number): string;
export declare function planToJson(plan: MovePlan): Omit<MovePlan, 'ops'> & { ops: Omit<PlanOp, 'transform' | 'rewriteWhole'>[] };
export declare function slugPairsFor(ctx: unknown): SlugPair[];
