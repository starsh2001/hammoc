/**
 * ISSUE-195: project archive — a project packed into one compressed file under Hammoc's data
 * folder (its folder, its Claude and Codex conversation records, its script-runner records),
 * after which the originals are removed to free their space. A restore puts every file back
 * where it was.
 */

/** A folder left out of the archive because it is rebuilt from the project's own files. */
export interface ProjectArchiveExcludedDir {
  /** Project-relative path, `/`-separated. */
  path: string;
  bytes: number;
}

/** What archiving a project would take and leave — read only, nothing changes. */
export interface ProjectArchivePreview {
  projectSlug: string;
  projectPath: string;
  /** Folder name, for display. */
  name: string;
  /** Bytes of the project folder that go into the archive. */
  projectBytes: number;
  projectFiles: number;
  /** Rebuildable folders left out (dependency installs, build output, caches). */
  excluded: ProjectArchiveExcludedDir[];
  excludedBytes: number;
  claudeSessions: number;
  codexSessions: number;
  /** Bytes of the conversation records (Claude record folder, Claude engine folders, Codex rollouts). */
  recordBytes: number;
  runnerRecordBytes: number;
  /** Reservations of the project that end with it (cancelled, not archived). */
  activeSchedules: number;
  /** Conversations still answering there — stopped first. */
  answeringConversations: number;
  /** Why the project cannot be archived now; absent when it can. */
  blocked?: ProjectArchiveBlock;
}

export type ProjectArchiveBlockCode =
  /** A script run is live there. */
  | 'runner-active'
  /** The folder holds Hammoc itself or its data. */
  | 'self-protected'
  /** Another registered project lives inside the folder. */
  | 'nested-project'
  /** A relocation is running or unfinished for it. */
  | 'relocation'
  /** An archive or restore of it is already running. */
  | 'busy';

export interface ProjectArchiveBlock {
  code: ProjectArchiveBlockCode;
  /** `self-protected`: the protected folder; `nested-project`: the project inside. */
  path?: string;
}

/** One archive in the archive list. */
export interface ProjectArchiveSummary {
  archiveId: string;
  name: string;
  projectSlug: string;
  projectPath: string;
  /** ISO 8601. */
  archivedAt: string;
  /** Size of the compressed file. */
  archiveBytes: number;
  /** Size of everything it holds, uncompressed. */
  originalBytes: number;
  claudeSessions: number;
  codexSessions: number;
  /**
   * The project folder could not be removed after the archive was made (a file held open):
   * it is still on disk — the person removes it, or the restore refuses until it is gone.
   */
  projectFolderLeft?: boolean;
}

export interface ProjectArchiveListResponse {
  archives: ProjectArchiveSummary[];
  /** Where the archives are kept. */
  archiveDir: string;
}

export interface ProjectArchiveResponse {
  archive: ProjectArchiveSummary;
  stoppedTurns: number;
  closedTerminals: number;
  cancelledSchedules: number;
  /** Left on disk although it is in the archive (removal failed); absent when everything went. */
  left?: string[];
}

export interface ProjectArchiveRestoreResponse {
  projectSlug: string;
  projectPath: string;
  restoredFiles: number;
}

/** REST / tool error codes of the archive routes. */
export type ProjectArchiveErrorCode =
  | ProjectArchiveBlockCode
  | 'not-found'
  /** A file changed while the archive was being made — nothing was removed. */
  | 'changed'
  /** The archive read back did not match what was written — nothing was removed. */
  | 'verify-failed'
  /** Restore: something is already where a file goes back. */
  | 'target-exists'
  /** Restore: the archive is unreadable or does not match its manifest. */
  | 'corrupt';
