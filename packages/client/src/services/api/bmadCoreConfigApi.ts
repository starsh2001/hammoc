/**
 * Story 31.1: Client API wrapper for the BMad core-config editor endpoints.
 *
 * Thin pass-through over the shared `api` fetch client (Story 28.4
 * harnessHooksApi pattern). Errors propagate as `ApiError` so the store can
 * branch on `err.code` (HARNESS_STALE_WRITE → reload/overwrite modal,
 * HARNESS_PARSE_ERROR → raw fallback, etc.).
 */

import type {
  BmadCoreConfigReadResponse,
  BmadCoreConfigWriteResponse,
  HarnessStructuredPatchOp,
} from '@hammoc/shared';
import { api } from './client';

export async function readBmadConfig(projectSlug: string): Promise<BmadCoreConfigReadResponse> {
  return api.get<BmadCoreConfigReadResponse>(
    `/harness/bmad-config/${encodeURIComponent(projectSlug)}`,
  );
}

/**
 * The file as last read or written — guards the next write. `version` (RU-15.1 v2 #3) is the
 * content version: it refuses a write that kept the mtime (coarse-mtime volume). Absent only
 * when the server sent none.
 */
export interface BmadConfigGeneration {
  mtime: string;
  version?: string;
}

function guardOf(expected: BmadConfigGeneration | undefined): { expectedMtime?: string; expectedVersion?: string } {
  return {
    ...(expected !== undefined ? { expectedMtime: expected.mtime } : {}),
    ...(expected?.version !== undefined ? { expectedVersion: expected.version } : {}),
  };
}

export async function patchBmadConfig(
  projectSlug: string,
  ops: HarnessStructuredPatchOp[],
  expected?: BmadConfigGeneration,
): Promise<BmadCoreConfigWriteResponse> {
  return api.patch<BmadCoreConfigWriteResponse>(
    `/harness/bmad-config/${encodeURIComponent(projectSlug)}`,
    { ops, ...guardOf(expected) },
  );
}

export async function writeRawBmadConfig(
  projectSlug: string,
  content: string,
  expected?: BmadConfigGeneration,
): Promise<BmadCoreConfigWriteResponse> {
  return api.put<BmadCoreConfigWriteResponse>(
    `/harness/bmad-config/${encodeURIComponent(projectSlug)}/raw`,
    { content, ...guardOf(expected) },
  );
}
