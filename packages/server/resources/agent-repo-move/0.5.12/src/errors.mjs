// Machine-readable codes for notes, warnings, undo progress and errors, so
// integrations never have to parse the English messages. The list is
// documented in README.md ("Codes").

export const CODES = Object.freeze({
  // paths
  MISSING_ARGS: 'MISSING_ARGS',
  UNSUPPORTED_PATH: 'UNSUPPORTED_PATH',
  DEST_INVALID_CHARS: 'DEST_INVALID_CHARS',
  SAME_PATH: 'SAME_PATH',
  NESTED_PATH: 'NESTED_PATH',
  SOURCE_NOT_DIR: 'SOURCE_NOT_DIR',
  DEST_EXISTS: 'DEST_EXISTS',
  SOURCE_STILL_EXISTS: 'SOURCE_STILL_EXISTS',
  DEST_NOT_DIR: 'DEST_NOT_DIR',
  UNKNOWN_PROVIDER: 'UNKNOWN_PROVIDER',
  AMBIGUOUS_SPACE_SIBLING: 'AMBIGUOUS_SPACE_SIBLING',
  // activity
  RECENT_SESSION_WRITE: 'RECENT_SESSION_WRITE',
  // execution
  PLAN_BLOCKED: 'PLAN_BLOCKED',
  PLAN_READ_FAILED: 'PLAN_READ_FAILED',
  SOURCE_BUSY: 'SOURCE_BUSY',
  FILE_BUSY: 'FILE_BUSY',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  DISK_FULL: 'DISK_FULL',
  SOURCE_DELETE_FAILED: 'SOURCE_DELETE_FAILED',
  CODEX_DB_LOCKED: 'CODEX_DB_LOCKED',
  CODEX_DB_FAILED: 'CODEX_DB_FAILED',
  FILE_KEPT_CHANGING: 'FILE_KEPT_CHANGING',
  GIT_FAILED: 'GIT_FAILED',
  APPLY_FAILED: 'APPLY_FAILED',
  // merge / environment
  CLAUDE_SLUG_MERGE: 'CLAUDE_SLUG_MERGE',
  CLAUDE_MERGE_CONFLICT: 'CLAUDE_MERGE_CONFLICT',
  CLAUDE_JSON_MERGED: 'CLAUDE_JSON_MERGED',
  CLAUDE_JSON_UNPARSABLE: 'CLAUDE_JSON_UNPARSABLE',
  SQLITE_UNAVAILABLE: 'SQLITE_UNAVAILABLE',
  ZSTD_UNAVAILABLE: 'ZSTD_UNAVAILABLE',
  CODEX_DB_UNREADABLE: 'CODEX_DB_UNREADABLE',
  CODEX_TRUST_CONFLICT: 'CODEX_TRUST_CONFLICT',
  GIT_UNAVAILABLE: 'GIT_UNAVAILABLE',
  GIT_MAIN_REPO_NOT_FOUND: 'GIT_MAIN_REPO_NOT_FOUND',
  GIT_SUBMODULE: 'GIT_SUBMODULE',
  // guidance
  DOCS_MENTION_OLD_PATH: 'DOCS_MENTION_OLD_PATH',
  // Hammoc
  HAMMOC_SERVER_RUNNING: 'HAMMOC_SERVER_RUNNING',
  HAMMOC_RESTART_NEEDED: 'HAMMOC_RESTART_NEEDED',
  HAMMOC_RUNNER_DIR_CONFLICT: 'HAMMOC_RUNNER_DIR_CONFLICT',
  HAMMOC_ARCHIVE_DIR_CONFLICT: 'HAMMOC_ARCHIVE_DIR_CONFLICT',
  HAMMOC_OBSERVABILITY_CONFLICT: 'HAMMOC_OBSERVABILITY_CONFLICT',
  HAMMOC_GUARDED_DIR_CONFLICT: 'HAMMOC_GUARDED_DIR_CONFLICT',
  HAMMOC_LOCAL_DISABLED_CONFLICT: 'HAMMOC_LOCAL_DISABLED_CONFLICT',
  // journal / undo
  JOURNAL_CREATE_FAILED: 'JOURNAL_CREATE_FAILED',
  JOURNAL_NOT_FOUND: 'JOURNAL_NOT_FOUND',
  NO_MOVE_TO_UNDO: 'NO_MOVE_TO_UNDO',
  NOT_UNDOABLE: 'NOT_UNDOABLE',
  MOVE_RUNNING: 'MOVE_RUNNING',
  NOT_FINISHED: 'NOT_FINISHED',
  UNDONE: 'UNDONE',
  KEPT_LATER_CHANGES: 'KEPT_LATER_CHANGES',
  KEPT_RECREATED: 'KEPT_RECREATED',
  BOTH_PATHS_EXIST: 'BOTH_PATHS_EXIST',
  MOVED_FOLDER_MISSING: 'MOVED_FOLDER_MISSING',
  UNDO_STEP_FAILED: 'UNDO_STEP_FAILED',
});

export class MoveError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, path?: string, journalId?: string, rollbackIncomplete?: boolean, cause?: unknown }} [o]
   */
  constructor(message, { code = CODES.APPLY_FAILED, path, journalId, rollbackIncomplete, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'MoveError';
    this.code = code;
    if (path !== undefined) this.path = path;
    if (journalId !== undefined) this.journalId = journalId;
    if (rollbackIncomplete !== undefined) this.rollbackIncomplete = rollbackIncomplete;
  }
}

/** Code for a failed file-system call; `busy` is used when the path is locked by another program. */
export function codeForError(e, { busy = CODES.FILE_BUSY, fallback = CODES.APPLY_FAILED } = {}) {
  if (e instanceof MoveError) return e.code;
  switch (e?.code) {
    case 'EBUSY':
      return busy;
    case 'EPERM':
    case 'EACCES':
      // Windows reports a folder held open by another program as EPERM / EACCES on rename.
      return process.platform === 'win32' && busy === CODES.SOURCE_BUSY ? busy : CODES.PERMISSION_DENIED;
    case 'ENOSPC':
    case 'EDQUOT':
      return CODES.DISK_FULL;
    default:
      return fallback;
  }
}

/** A plan note: `{ code, level, provider, message, path? }`. */
export function note(code, level, provider, message, extra = {}) {
  return { code, level, provider, message, ...extra };
}
