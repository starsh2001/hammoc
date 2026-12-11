import { useMemo } from 'react';
import type { HistoryMessage, SlashCommand } from '@hammoc/shared';
import { findActiveAgent } from '../utils/windowedHistory';

/**
 * Detect the active agent from session messages.
 * Scans loaded messages in reverse for the last agent command (handles
 * mid-session agent switching and streaming detection), then — Story 57.3 —
 * the agent-command candidates the server summarized from the conversation
 * before the history window, newest first.
 */
export function useActiveAgent(
  messages: HistoryMessage[],
  commands: SlashCommand[],
  earlierAgentCommands?: readonly string[] | null
): { activeAgent: SlashCommand | null } {
  const activeAgent = useMemo(
    () => findActiveAgent(messages, commands, earlierAgentCommands),
    [messages, commands, earlierAgentCommands],
  );

  return { activeAgent };
}
