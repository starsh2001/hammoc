/**
 * Story 57.3: whole-conversation answers from (prefix summary, window messages).
 *
 * The client holds only the end of the conversation (the history window) plus
 * the server's summary of everything before it. Each view that used to scan the
 * whole conversation combines the two here, so the answer does not depend on
 * how far back the window reaches. `prefix` null = the window is the whole
 * conversation and these reduce to the plain scans.
 */

import type { HistoryMessage, HistoryPrefixSummary, SlashCommand } from '@hammoc/shared';
import { COMPACT_COMMAND_ECHO } from '@hammoc/shared';
import { detectAgentFromPrompt } from './agentUtils';

/**
 * The active agent: the most recent user message that is exactly an agent
 * command. Window first (newest), then the prefix's candidates, newest first.
 */
export function findActiveAgent(
  messages: readonly HistoryMessage[],
  commands: SlashCommand[],
  earlierAgentCommands: readonly string[] | null | undefined,
): SlashCommand | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].type === 'user') {
      const agent = detectAgentFromPrompt(messages[i].content, commands);
      if (agent) return agent;
    }
  }
  for (const candidate of earlierAgentCommands ?? []) {
    const agent = detectAgentFromPrompt(candidate, commands);
    if (agent) return agent;
  }
  return null;
}

/** Some message of the conversation has sibling branches. */
export function conversationHasBranches(messages: readonly HistoryMessage[], prefix: HistoryPrefixSummary | null): boolean {
  return !!prefix?.hasBranches || messages.some((m) => m.branchInfo && m.branchInfo.total > 1);
}

/** Some message of the conversation sits on a non-latest branch. */
export function conversationOnOldBranch(messages: readonly HistoryMessage[], prefix: HistoryPrefixSummary | null): boolean {
  return !!prefix?.onOldBranch || messages.some((m) => m.branchInfo && m.branchInfo.current < m.branchInfo.total - 1);
}

/**
 * The `/compact` echo at `index` is hidden when a compact boundary comes before
 * it anywhere in the conversation — in the prefix or earlier in the window.
 */
export function isHiddenCompactEcho(
  messages: readonly HistoryMessage[],
  index: number,
  prefix: HistoryPrefixSummary | null,
): boolean {
  const message = messages[index];
  if (message.type !== 'user' || message.content !== COMPACT_COMMAND_ECHO) return false;
  return !!prefix?.hasCompactBoundary
    || messages.some((m, j) => j < index && m.type === 'system' && m.subtype === 'compact_boundary');
}
