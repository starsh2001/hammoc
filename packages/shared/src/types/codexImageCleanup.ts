/**
 * ISSUE-196: Codex image cleanup — cut the pictures Codex keeps inline in finished
 * conversation records (tool-output pictures before the last compaction, and the base64
 * copy of every generated picture whose PNG is still on disk) to free disk space. The
 * engine's own history index is rebuilt for every record that changes.
 */

/** Why a conversation record is left alone. */
export type CodexImageCleanupSkipReason =
  /** Written to within the idle window — it may still be in use. */
  | 'recent'
  /** A Hammoc conversation is answering in it right now. */
  | 'running'
  /** Another conversation's history points into this file by byte position. */
  | 'fork-source'
  /** A compressed record, and this Node.js has no zstd support. */
  | 'zstd-unsupported';

/** What a cleanup would look at — read only, nothing changes. */
export interface CodexImageCleanupPreview {
  /** Days a record must have gone unwritten before it is cleaned. */
  idleDays: number;
  /** Records the cleanup would read. */
  candidates: number;
  /** Their current size on disk. */
  candidateBytes: number;
  /** All records in the engine's store. */
  totalRecords: number;
  totalBytes: number;
  skipped: Partial<Record<CodexImageCleanupSkipReason, number>>;
  /** Size of the engine's history index file (rebuilt for changed records, then shrunk). */
  historyIndexBytes?: number;
  /** Last backup round that produced a snapshot; absent when there has never been one. */
  lastBackupAt?: number;
  backupRunning: boolean;
  /** Why the cleanup cannot start now; absent when it can. */
  blocked?: CodexImageCleanupBlock;
}

export type CodexImageCleanupBlockCode =
  /** A backup or restore round is running — it reads the same files. */
  | 'backup-running'
  /** A cleanup is already running. */
  | 'already-running'
  /** This Node.js cannot open the engine's history index (node:sqlite missing). */
  | 'sqlite-unsupported';

export interface CodexImageCleanupBlock {
  code: CodexImageCleanupBlockCode;
}

export type CodexImageCleanupStatus = 'idle' | 'running' | 'completed' | 'cancelled' | 'failed';

/** A record the cleanup could not finish; it was left as it was. */
export interface CodexImageCleanupError {
  threadId: string;
  message: string;
}

/** Live and final state of a cleanup round. */
export interface CodexImageCleanupState {
  status: CodexImageCleanupStatus;
  idleDays?: number;
  startedAt?: number;
  finishedAt?: number;
  /** Records to read this round. */
  total: number;
  /** Records read so far (changed or not). */
  done: number;
  /** Records that changed. */
  changed: number;
  /** Bytes of the changed records before and after. */
  bytesBefore: number;
  bytesAfter: number;
  /** Tool-output pictures removed. */
  imagesRemoved: number;
  /** Generated pictures whose inline copy was removed (the PNG stays). */
  generatedStripped: number;
  /** Bytes freed from Hammoc's own copies of removed pictures. */
  imageCopyBytesFreed: number;
  /** Bytes the engine's history index gave back to the disk. */
  historyIndexBytesFreed: number;
  /** The index was left as it was because a Codex conversation was answering — a later
   *  round gives its free space back. */
  historyIndexDeferred?: boolean;
  /** Records skipped because they changed while being read. */
  skippedChanged: number;
  errors: CodexImageCleanupError[];
  /** Set when the round itself failed. */
  failure?: string;
  /** Thread being read now. */
  current?: string;
  /** While running: reading the records, or rewriting the engine's history index. */
  phase?: CodexImageCleanupPhase;
}

export type CodexImageCleanupPhase = 'records' | 'index';

/** Body of `POST /api/codex/image-cleanup`. */
export interface CodexImageCleanupStartRequest {
  idleDays?: number;
}
