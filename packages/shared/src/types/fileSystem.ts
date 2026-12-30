/**
 * File System Types
 * Types for file system read API (file content reading and directory listing)
 * [Source: Story 11.1 - Task 1]
 */

/**
 * Response for GET /api/projects/:projectSlug/fs/read
 */
export interface FileReadResponse {
  /** File text content (null for binary files and for large files read without `full`) */
  content: string | null;
  /** Whether the file is binary */
  isBinary: boolean;
  /**
   * A text file over the large-file size, read without `full`: `content` is null
   * and the caller decides whether to ask for the whole text (`?full=1`). The text
   * is never cut.
   */
  isLarge: boolean;
  /** File size in bytes */
  size: number;
  /** MIME type */
  mimeType: string;
  /** Last modification time as ISO 8601 — used by client as baseline for stale-write detection */
  mtime: string;
  /**
   * Content version of the text read (`<byte size>:<sha256 prefix>`, RU-15.1 v2 #3) —
   * the second half of the stale-write baseline, sent back as `expectedVersion`.
   * Present only when `content` is the text (absent for binary and large reads)
   * and from servers that know it.
   */
  version?: string;
  /**
   * The file can be read but not saved here: it is outside the project (reads accept any local
   * file, writes only the project's own). The editor opens it read-only instead of letting edits
   * pile up that the save will refuse. Absent = writable (and from servers that predate it).
   */
  readOnly?: boolean;
}

/**
 * Body for PUT /api/projects/:projectSlug/fs/write
 */
export interface FileWriteRequest {
  content: string;
  /** The `mtime` the caller last read — refuses the write if the file changed since */
  expectedMtime?: string;
  /** The `version` the caller last read — refuses the write if the content changed
   * since, even when the mtime did not (coarse-mtime volumes) */
  expectedVersion?: string;
}

/**
 * Single entry in a directory listing
 */
export interface DirectoryEntry {
  /** File/folder name */
  name: string;
  /** Entry type */
  type: 'file' | 'directory';
  /** Size in bytes (0 for directories) */
  size: number;
  /** Last modified date (ISO 8601) */
  modifiedAt: string;
}

/**
 * Response for GET /api/projects/:projectSlug/fs/list
 */
export interface DirectoryListResponse {
  /** Requested path */
  path: string;
  /** Directory entries */
  entries: DirectoryEntry[];
}

/**
 * Response for PUT /api/projects/:projectSlug/fs/write
 */
export interface FileWriteResponse {
  success: boolean;
  /** File size in bytes after write */
  size: number;
  /** New last-modification time (ISO 8601) — client stores this as the next stale-write baseline */
  mtime: string;
  /** Content version of what was written — the next baseline's second half (absent from older servers) */
  version?: string;
}

/**
 * 409 response body when expectedMtime / expectedVersion doesn't match the file on disk.
 * Client shows a conflict banner and offers overwrite or reload.
 */
export interface StaleWriteErrorPayload {
  code: typeof FILE_SYSTEM_ERRORS.STALE_WRITE.code;
  message: string;
  /** Current on-disk mtime (ISO 8601) — client uses this to reload ('' when the file is gone) */
  currentMtime: string;
  /** Current on-disk content version — an "overwrite" sends it back with `currentMtime`
   * (absent when the file is gone and from older servers) */
  currentVersion?: string;
}

/**
 * Response for POST /api/projects/:projectSlug/fs/create
 */
export interface FileCreateResponse {
  success: boolean;
  /** Created entry type */
  type: 'file' | 'directory';
  /** Created entry path (relative) */
  path: string;
}

/**
 * Response for DELETE /api/projects/:projectSlug/fs/delete
 */
export interface FileDeleteResponse {
  success: boolean;
  /** Deleted entry path (relative) */
  path: string;
}

/**
 * Response for PATCH /api/projects/:projectSlug/fs/rename
 */
export interface FileRenameResponse {
  success: boolean;
  /** Original path */
  oldPath: string;
  /** New path */
  newPath: string;
}

/**
 * Response for POST /api/projects/:projectSlug/fs/copy
 */
export interface FileCopyResponse {
  success: true;
  /** Source path */
  sourcePath: string;
  /** Destination path */
  destinationPath: string;
}

/**
 * Response for POST /api/projects/:projectSlug/fs/upload
 */
export interface FileUploadResponse {
  success: true;
  /** Uploaded files info */
  files: Array<{
    path: string;
    size: number;
  }>;
}

/**
 * File System error codes and messages
 * Pattern: PROJECT_ERRORS (packages/shared/src/types/project.ts)
 */
export const FILE_SYSTEM_ERRORS = {
  PATH_TRAVERSAL: {
    code: 'PATH_TRAVERSAL',
    message: '프로젝트 루트 외부 경로에 접근할 수 없습니다.',
    httpStatus: 403,
  },
  FILE_NOT_FOUND: {
    code: 'FILE_NOT_FOUND',
    message: '파일을 찾을 수 없습니다.',
    httpStatus: 404,
  },
  DIRECTORY_NOT_FOUND: {
    code: 'DIRECTORY_NOT_FOUND',
    message: '디렉토리를 찾을 수 없습니다.',
    httpStatus: 404,
  },
  NOT_A_DIRECTORY: {
    code: 'NOT_A_DIRECTORY',
    message: '지정한 경로가 디렉토리가 아닙니다.',
    httpStatus: 400,
  },
  FS_READ_ERROR: {
    code: 'FS_READ_ERROR',
    message: '파일 시스템 읽기 중 오류가 발생했습니다.',
    httpStatus: 500,
  },
  FS_WRITE_ERROR: {
    code: 'FS_WRITE_ERROR',
    message: '파일 시스템 쓰기 중 오류가 발생했습니다.',
    httpStatus: 500,
  },
  FILE_ALREADY_EXISTS: {
    code: 'FILE_ALREADY_EXISTS',
    message: '파일 또는 디렉토리가 이미 존재합니다.',
    httpStatus: 409,
  },
  PROTECTED_PATH: {
    code: 'PROTECTED_PATH',
    message: '보호된 경로는 force 플래그 없이 삭제할 수 없습니다.',
    httpStatus: 403,
  },
  RENAME_TARGET_EXISTS: {
    code: 'RENAME_TARGET_EXISTS',
    message: '이름 변경 대상 경로에 파일이 이미 존재합니다.',
    httpStatus: 409,
  },
  PARENT_NOT_FOUND: {
    code: 'PARENT_NOT_FOUND',
    message: '상위 디렉토리가 존재하지 않습니다.',
    httpStatus: 404,
  },
  COPY_TARGET_EXISTS: {
    code: 'COPY_TARGET_EXISTS',
    message: '복사 대상 경로에 파일이 이미 존재합니다.',
    httpStatus: 409,
  },
  UPLOAD_ERROR: {
    code: 'UPLOAD_ERROR',
    message: '파일 업로드 중 오류가 발생했습니다.',
    httpStatus: 500,
  },
  COPY_TOO_LARGE: {
    code: 'COPY_TOO_LARGE',
    message: '복사할 디렉토리가 너무 큽니다.',
    httpStatus: 413,
  },
  STALE_WRITE: {
    code: 'STALE_WRITE',
    message: '파일이 외부에서 변경되어 저장할 수 없습니다.',
    httpStatus: 409,
  },
} as const;

/**
 * Single search result entry
 */
export interface FileSearchResult {
  /** Relative path from project root */
  path: string;
  /** File/folder name */
  name: string;
  /** Entry type */
  type: 'file' | 'directory';
}

/**
 * Response for GET /api/projects/:projectSlug/fs/search
 */
export interface FileSearchResponse {
  /** Search query */
  query: string;
  /** Matching entries */
  results: FileSearchResult[];
}

/**
 * Recursive directory tree entry (for full-tree API)
 */
export interface DirectoryTreeEntry {
  /** File/folder name */
  name: string;
  /** Entry type */
  type: 'file' | 'directory';
  /** Children entries (directory only) */
  children?: DirectoryTreeEntry[];
}

/**
 * Response for GET /api/projects/:projectSlug/fs/tree
 */
export interface DirectoryTreeResponse {
  /** Requested base path */
  path: string;
  /** Recursive tree of entries */
  tree: DirectoryTreeEntry[];
}
