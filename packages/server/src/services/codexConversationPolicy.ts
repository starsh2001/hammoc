/**
 * The approval/sandbox pair a Codex conversation keeps when a turn that does not
 * speak for it runs there — another conversation's tool call or schedule (its cap
 * narrows the turn), a runner turn (the instance's run level), a turn whose empty
 * axes were filled from the project defaults. Such a turn runs at its own policy,
 * but its session init records and broadcasts the conversation's: recording the
 * turn's narrowed or widened the conversation's controls for every later direct
 * turn (RU-01.2.1 v2 #36, verify5 widening/runner). The Claude counterpart is
 * websocket's turnEndPermissionModeToPersist (runner and foreign turns never write
 * the conversation's permission memory).
 */
import type { CodexSessionSettings } from '@hammoc/shared';
import { projectService } from './projectService.js';
import { sessionService } from './sessionService.js';

export type CodexPolicyPair = Pick<CodexSessionSettings, 'approvalPolicy' | 'sandboxPolicy'>;

/** The pair the conversation had before the turn — its record (or its last rollout
 * turn), read before the turn runs; the project defaults when it has none (a new
 * conversation: what a person entering it would get). */
export async function codexConversationPolicy(projectSlug: string, sessionId: string | undefined, workingDirectory: string): Promise<CodexPolicyPair> {
  let recorded: CodexSessionSettings | undefined;
  try {
    if (sessionId) recorded = await sessionService.getCodexSessionSettings(projectSlug, sessionId);
  } catch {
    // Unreadable record: the project defaults below, as for a conversation without one.
  }
  if (recorded) return { approvalPolicy: recorded.approvalPolicy, sandboxPolicy: recorded.sandboxPolicy };
  const defaults = await projectService.getEffectiveCodexDefaults(workingDirectory);
  return { approvalPolicy: defaults.approvalPolicy, sandboxPolicy: defaults.sandboxPolicy };
}

/**
 * The Codex model / effort a resumed turn runs on — the Codex mirror of
 * resolveClaudeModelEffort (BS-46, RU-01.2.1 v2 #58). Three states per axis: a
 * value the turn names runs as named; an axis the person SENT at "Default"
 * (`atDefault` — the screen's modelDefault / effortDefault) stays empty, so the
 * engine re-asserts the Codex config default and the record write clears the
 * pick; an axis the turn says nothing about — one the server opens on its own
 * (schedule, limit auto-resume, tool push, a runner turn with no project
 * default) — takes the conversation's recorded explicit pick, so it runs on the
 * model the person chose and the record keeps it (RU-08 v2 verify48 신규-A: the
 * engine read "nothing" as "Default" and dropped the pick). An unreadable record
 * leaves the axis empty, as for a conversation without one.
 */
export async function resolveCodexModelEffort(args: {
  projectSlug: string;
  sessionId?: string;
  isResuming: boolean;
  model?: string;
  effort?: string;
  atDefault?: { model?: boolean; effort?: boolean };
}): Promise<{ model?: string; effort?: string }> {
  let model = args.model || undefined;
  let effort = args.effort || undefined;
  const fillModel = !model && !args.atDefault?.model;
  const fillEffort = !effort && !args.atDefault?.effort;
  if (args.isResuming && args.sessionId && (fillModel || fillEffort)) {
    try {
      const entry = await sessionService.getSessionIndexEntry(args.projectSlug, args.sessionId);
      if (entry?.provider === 'codex') {
        if (fillModel) model = entry.codexModel || undefined;
        if (fillEffort) effort = entry.codexEffort || undefined;
      }
    } catch {
      // Unreadable record: the axis stays empty (the engine's Default), as for a conversation without one.
    }
  }
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** Session-init metadata with the conversation's pair in place of the turn's
 * (no pair = the turn speaks for the conversation — metadata unchanged). */
export function withConversationCodexPolicy<M extends { codexSettings?: CodexSessionSettings } | undefined>(metadata: M, policy: CodexPolicyPair | undefined): M {
  if (!policy || !metadata?.codexSettings) return metadata;
  return { ...metadata, codexSettings: { ...metadata.codexSettings, ...policy } };
}
