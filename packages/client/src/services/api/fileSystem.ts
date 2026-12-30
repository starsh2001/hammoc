/**
 * File System API Service
 * Client-side API service for file read/write operations
 * [Source: Story 11.3 - Task 1]
 */

import { api } from './client.js';
import { socketIdHeader } from './socketHeader.js';
import type {
  FileReadResponse,
  FileWriteResponse,
  DirectoryListResponse,
  FileCreateResponse,
  FileDeleteResponse,
  FileRenameResponse,
  FileSearchResponse,
  FileCopyResponse,
  FileUploadResponse,
  FileWriteRequest,
} from '@hammoc/shared';

/** A file generation as last read or written — either half may be unknown. */
export interface FileGeneration {
  mtime?: string | null;
  version?: string | null;
}

export const fileSystemApi = {
  // `full` returns a large text file's whole text; without it a large file answers
  // with metadata only (isLarge) so the caller can ask the user first.
  readFile: (projectSlug: string, path: string, options: { full?: boolean } = {}) =>
    api.get<FileReadResponse>(
      `/projects/${projectSlug}/fs/read?path=${encodeURIComponent(path)}${options.full ? '&full=1' : ''}`,
    ),

  // The socket id lets the server tell every other browser with this file open
  // about the save, while sparing this one its own echo.
  // `expected` is the file generation last read: STALE_WRITE (409) carries
  // details.currentMtime and details.currentVersion. The version (RU-15.1 v2 #3)
  // also refuses a write that kept the mtime. Neither half → unguarded write.
  writeFile: (projectSlug: string, path: string, content: string, expected?: FileGeneration) =>
    api.put<FileWriteResponse>(
      `/projects/${projectSlug}/fs/write?path=${encodeURIComponent(path)}`,
      {
        content,
        ...(expected?.mtime ? { expectedMtime: expected.mtime } : {}),
        ...(expected?.version ? { expectedVersion: expected.version } : {}),
      } satisfies FileWriteRequest,
      { headers: socketIdHeader() },
    ),

  listDirectory: (projectSlug: string, path: string = '.') =>
    api.get<DirectoryListResponse>(`/projects/${projectSlug}/fs/list?path=${encodeURIComponent(path)}`),

  // Story BS-49: open one network share path for a while, after the person's warning dialog
  // (refused by the server while the security-override switch is off).
  grantNetworkPath: (projectSlug: string, path: string) =>
    api.post<{ granted: boolean }>(`/projects/${projectSlug}/fs/network-grant`, { path }),

  // Story BS-49: take back the asset grant of an HTML preview the editor closed or re-rendered.
  // keepalive: a tab closed or reloaded still delivers it (QA REL-002).
  revokeHtmlPreview: (projectSlug: string, previewId: string) =>
    api.post<{ revoked: boolean }>(`/projects/${projectSlug}/fs/html-preview/revoke`, { previewId }, { keepalive: true }),

  // Story BS-48: where a link's path (project-relative, absolute or `~`) points and
  // what is there. `path` comes back absolute, in the server's own separators.
  locate: (projectSlug: string, path: string) =>
    api.get<{ kind: 'file' | 'directory' | 'missing'; path: string }>(
      `/projects/${projectSlug}/fs/locate?path=${encodeURIComponent(path)}`,
    ),

  createEntry: (projectSlug: string, path: string, type: 'file' | 'directory' = 'file') =>
    api.post<FileCreateResponse>(
      `/projects/${projectSlug}/fs/create?path=${encodeURIComponent(path)}`,
      { type },
    ),

  deleteEntry: (projectSlug: string, path: string, force: boolean = false) =>
    api.delete<FileDeleteResponse>(
      `/projects/${projectSlug}/fs/delete?path=${encodeURIComponent(path)}${force ? '&force=true' : ''}`,
    ),

  renameEntry: (projectSlug: string, path: string, newPath: string) =>
    api.patch<FileRenameResponse>(
      `/projects/${projectSlug}/fs/rename?path=${encodeURIComponent(path)}&newPath=${encodeURIComponent(newPath)}`,
    ),

  searchFiles: (projectSlug: string, query: string, includeHidden: boolean = false, signal?: AbortSignal) =>
    api.get<FileSearchResponse>(
      `/projects/${projectSlug}/fs/search?query=${encodeURIComponent(query)}${includeHidden ? '&includeHidden=true' : ''}`,
      { signal },
    ),

  copyEntry: (projectSlug: string, sourcePath: string, destinationPath: string) =>
    api.post<FileCopyResponse>(
      `/projects/${projectSlug}/fs/copy?sourcePath=${encodeURIComponent(sourcePath)}&destinationPath=${encodeURIComponent(destinationPath)}`,
    ),

  uploadFiles: (projectSlug: string, targetDir: string, files: File[]) => {
    const formData = new FormData();
    for (const file of files) {
      formData.append('files', file);
    }
    return api.upload<FileUploadResponse>(
      `/projects/${projectSlug}/fs/upload?path=${encodeURIComponent(targetDir)}`,
      formData,
    );
  },

  getDownloadUrl: (projectSlug: string, path: string) =>
    `/api/projects/${projectSlug}/fs/raw?path=${encodeURIComponent(path)}&download=true`,
};
