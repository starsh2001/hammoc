/**
 * Story 29.1: Client API wrapper for the harness CLAUDE.md endpoints.
 *
 * Three endpoints, all under `/api/harness/claude-md`:
 *   - GET    — read content for a given scope (no file yet → 200 `exists: false`, RU-10.2.2 v2 #32)
 *   - PUT    — write content with optional STALE_WRITE guard
 *   - POST   — create an empty file (409 HARNESS_FILE_EXISTS when present)
 *
 * The read answers `ClaudeMdReadResponse` (present / missing, split on `exists`);
 * writes reuse `HarnessWriteResponse` from the generic harness files.
 */

import type {
  ClaudeMdReadResponse,
  HarnessScope,
  HarnessWriteResponse,
} from '@hammoc/shared';
import { api } from './client';

function qs(params: Record<string, string | undefined>): string {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== '');
  if (entries.length === 0) return '';
  const enc = entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v as string)}`);
  return `?${enc.join('&')}`;
}

export interface ClaudeMdRef {
  scope: HarnessScope;
  projectSlug?: string;
}

export async function readClaudeMd(ref: ClaudeMdRef): Promise<ClaudeMdReadResponse> {
  return api.get<ClaudeMdReadResponse>(
    `/harness/claude-md${qs({ scope: ref.scope, projectSlug: ref.projectSlug })}`,
  );
}

/**
 * The file as last read or written — guards the next write. `version` (RU-15.1 v2 #3) is the
 * content version: it refuses a write that kept the mtime (coarse-mtime volume). Absent only
 * when the server sent none.
 */
export interface ClaudeMdGeneration {
  mtime: string;
  version?: string;
}

/** Omit `expected` to write unguarded (create / force overwrite). */
export async function writeClaudeMd(
  ref: ClaudeMdRef,
  content: string,
  expected?: ClaudeMdGeneration,
): Promise<HarnessWriteResponse> {
  return api.put<HarnessWriteResponse>('/harness/claude-md', {
    scope: ref.scope,
    projectSlug: ref.projectSlug,
    content,
    ...(expected !== undefined ? { expectedMtime: expected.mtime } : {}),
    ...(expected?.version !== undefined ? { expectedVersion: expected.version } : {}),
  });
}

export async function createClaudeMd(ref: ClaudeMdRef): Promise<HarnessWriteResponse> {
  return api.post<HarnessWriteResponse>('/harness/claude-md', {
    scope: ref.scope,
    projectSlug: ref.projectSlug,
  });
}
