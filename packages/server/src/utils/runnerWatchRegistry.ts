/**
 * Story 55.1: global runner-instance watch registry — the bookkeeping half of
 * `hammoc_runner_wait` (the instance-targeted heir of the retired
 * `hammoc_session_wait`, whose ledger — sessionWatchRegistry.ts — retired with
 * it in 55.5; same shape here, targets are runner INSTANCES instead of
 * sessions).
 *
 * MCP-DECOUPLED like its precedent: registration is deliberately NOT tied to
 * an MCP session context — callers pass every fact an entry needs, including
 * `workingDirectory` (the firing path feeds it to the chain push, and by
 * firing time the registrant may be idle so it cannot be re-derived).
 *
 * MEMORY-ONLY by design (the session-watch rationale holds unchanged): if the
 * server dies, its in-process runner watches die with it. Instances themselves
 * DO survive a restart (checkpoint restore), so the tool's description tells
 * agents to re-list and re-register after one.
 */

import type { PermissionMode } from '@hammoc/shared';
import type { CodexPolicyCap } from './mcpToolPolicy.js';
import path from 'node:path';
import { projectSlugKey, whereInFolder } from './claudeProjectSlug.js';

export interface RunnerWatchEntry {
  id: string;
  registrantSessionId: string;
  /** The project of the watched instances — the firing evaluation matches
   * its state changes on this (Story 60.2: may differ from the registrant's). */
  projectSlug: string;
  /** The REGISTRANT's project path — the report turn runs in its chain. */
  workingDirectory: string;
  /** Watched runner instance ids (all of `projectSlug`). */
  targets: string[];
  ttlMs: number;
  registeredAt: number;
  /** Registrant's live permission mode at registration (SR-B #1): the report
   * turn runs under this envelope instead of the project default the drain
   * falls back to when no resident engine remains. Absent = pre-fix entries
   * and unresolvable modes — the old fallback behavior. */
  permissionMode?: PermissionMode;
  /** Registrant's Codex policy ceiling at registration (RU-05.2 v2 #1): a
   * report drained into a Codex conversation runs no wider than the
   * registrant's approval x sandbox — not the project default the chat send
   * fills an empty policy with. */
  codexPolicyCap?: CodexPolicyCap;
  /** Registered by a PERSON's turn in a conversation a run holds (2026-10-09):
   * the report continues that person's request, so it queues as their item
   * — taking turns with the run — instead of a machine item that parks until
   * the run releases the conversation. */
  personOrigin?: true;
  /** The targets are another project's than the registrant's (Story 60.2):
   * the report marks their states and values as reference material. */
  crossProject?: true;
}

/**
 * Memory-hygiene bound — NOT a behavioral policy cap (the 46.2 session-watch
 * MAX_WATCH_ENTRIES rationale verbatim): overflow REJECTS instead of evicting,
 * because a watch is a live supervision contract and a silent eviction would
 * be a silent drop.
 */
export const MAX_RUNNER_WATCH_ENTRIES = 500;

let watchCounter = 0;
// Keyed by watch id. All mutations in this module are synchronous and confined
// to this Map — claimRunnerWatch's remove-then-return is the atomic primitive
// the firing path builds its double-report defense on.
const watches = new Map<string, RunnerWatchEntry>();

export type RegisterRunnerWatchResult =
  | { ok: true; entry: RunnerWatchEntry }
  | { ok: false; reason: 'registry-full' };

/** Register a new instance watch. Targets are deduped before storage. */
export function registerRunnerWatch(input: {
  registrantSessionId: string;
  projectSlug: string;
  workingDirectory: string;
  targets: string[];
  ttlMs: number;
  permissionMode?: PermissionMode;
  codexPolicyCap?: CodexPolicyCap;
  personOrigin?: true;
  crossProject?: true;
}): RegisterRunnerWatchResult {
  if (watches.size >= MAX_RUNNER_WATCH_ENTRIES) {
    return { ok: false, reason: 'registry-full' };
  }
  const entry: RunnerWatchEntry = {
    id: `runner-watch-${Date.now()}-${++watchCounter}`,
    registrantSessionId: input.registrantSessionId,
    projectSlug: input.projectSlug,
    workingDirectory: input.workingDirectory,
    targets: [...new Set(input.targets)],
    ttlMs: input.ttlMs,
    registeredAt: Date.now(),
    ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
    ...(input.codexPolicyCap !== undefined ? { codexPolicyCap: input.codexPolicyCap } : {}),
    ...(input.personOrigin ? { personOrigin: true as const } : {}),
    ...(input.crossProject ? { crossProject: true as const } : {}),
  };
  watches.set(entry.id, entry);
  return { ok: true, entry };
}

/**
 * Synchronous remove-then-return — at most one completion report per watch:
 * whichever evaluation claims first owns the push, the other sees undefined
 * (the 46.2 session-watch claim discipline, inherited even though the
 * instance evaluation path is currently fully synchronous).
 */
export function claimRunnerWatch(id: string): RunnerWatchEntry | undefined {
  const entry = watches.get(id);
  if (entry) watches.delete(id);
  return entry;
}

/**
 * Put a claimed entry back (push failed — the TTL sweep remains its delivery
 * window, so a failed push is never a silent drop). CAP-EXEMPT on purpose:
 * a restore undoes a claim (net size unchanged, not growth).
 */
export function restoreRunnerWatch(entry: RunnerWatchEntry): void {
  watches.set(entry.id, entry);
}

/** All live watches registered for a project (the chokepoint evaluation
 * scope). Key-folded comparison (RU-05 #10): the registrant's binding slug is
 * encoded from the client-sent working directory, whose Windows drive-letter
 * casing can differ from the slug the state-persistence notification carries
 * — an exact match silently never fired those watches. */
export function runnerWatchesForProject(projectSlug: string): RunnerWatchEntry[] {
  const key = projectSlugKey(projectSlug);
  const result: RunnerWatchEntry[] = [];
  for (const entry of watches.values()) {
    if (projectSlugKey(entry.projectSlug) === key) result.push(entry);
  }
  return result;
}

/**
 * Remove-then-return every expired watch (boundary inclusive). The TTL sweep
 * is the only caller — it composes partial-state reports for what it takes.
 */
export function takeExpiredRunnerWatches(now: number): RunnerWatchEntry[] {
  const expired: RunnerWatchEntry[] = [];
  for (const entry of watches.values()) {
    if (now - entry.registeredAt >= entry.ttlMs) expired.push(entry);
  }
  for (const entry of expired) {
    watches.delete(entry.id);
  }
  return expired;
}

/**
 * SR-B verify 신규-2: a watch entry is the PRE-ITEM stage of the report
 * pipeline — when the registrant's session mode changes, pending chain items
 * are updated in place, but an entry still waiting to fire kept its
 * registration-time mode, and the push-time re-clamp has no live mode to read
 * once the engine is evicted (the common case: idle eviction 15 min < watch
 * TTL 30 min). Sync the entries at the same point the pending items sync.
 */
export function updateRunnerWatchRegistrantMode(sessionId: string, mode: PermissionMode): number {
  let updated = 0;
  for (const entry of watches.values()) {
    if (entry.registrantSessionId === sessionId) {
      entry.permissionMode = mode;
      updated++;
    }
  }
  return updated;
}

/**
 * RU-05.2 v2 #4: a project moved to another folder. A watch waiting to report
 * into a conversation of that project would push its report into the OLD
 * folder (the report turn fails its working-directory check and the watch is
 * already gone), and a watch on that project's runs would never match the
 * new slug's state changes. Move both in place.
 */
export function relocateRunnerWatches(move: { fromSlug: string; toSlug: string; fromPath: string; toPath: string }): number {
  const fromKey = projectSlugKey(move.fromSlug);
  let moved = 0;
  for (const entry of watches.values()) {
    let touched = false;
    const inside = whereInFolder(entry.workingDirectory, move.fromPath);
    if (inside !== null) {
      entry.workingDirectory = path.join(move.toPath, inside);
      touched = true;
    }
    if (projectSlugKey(entry.projectSlug) === fromKey) {
      entry.projectSlug = move.toSlug;
      touched = true;
    }
    if (touched) moved++;
  }
  return moved;
}

export function listRunnerWatches(): RunnerWatchEntry[] {
  return [...watches.values()];
}

/** Test-only: wipe the registry between cases. */
export function resetRunnerWatchRegistry(): void {
  watches.clear();
}
