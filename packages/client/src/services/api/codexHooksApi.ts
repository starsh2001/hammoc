/**
 * Story BS-40: client API wrapper for `/api/harness/codex-hooks` — Codex's
 * verdict on the project's hooks, and the three one-item writes.
 */

import type { CodexHookState } from '@hammoc/shared';
import { api } from './client';

/** `summary` = the overview notice's light read (no cards, may be 30 s old). */
export async function fetchCodexHookState(projectSlug: string, summary = false): Promise<CodexHookState> {
  return api.get<CodexHookState>(
    `/harness/codex-hooks?projectSlug=${encodeURIComponent(projectSlug)}${summary ? '&summary=1' : ''}`,
  );
}

/** Record ONE hook's approval — the hash the user reviewed; the server re-reads before writing. */
export async function approveCodexHook(projectSlug: string, key: string, expectedHash: string): Promise<CodexHookState> {
  return api.post<CodexHookState>('/harness/codex-hooks/approve', { projectSlug, key, expectedHash, acknowledged: true });
}

export async function revokeCodexHook(projectSlug: string, key: string): Promise<CodexHookState> {
  return api.post<CodexHookState>('/harness/codex-hooks/revoke', { projectSlug, key });
}

/** Trust the project for Codex — `trustTarget` is the path the user saw. */
export async function trustCodexProject(projectSlug: string, trustTarget: string): Promise<CodexHookState> {
  return api.post<CodexHookState>('/harness/codex-hooks/trust-project', { projectSlug, trustTarget });
}
