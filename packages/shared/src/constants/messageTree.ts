/**
 * Message Tree Constants
 * Story 25.4: Server — Branch-aware Message Pagination
 */

// Special key for root-level branch selection (multi-root from compact_boundary)
export const ROOT_BRANCH_KEY = '__root__' as const;

// Prefix of the SDK-generated compact summary echo user message. The chat view
// hides messages starting with this prefix (the compact_boundary divider already
// conveys the compaction), so they cannot carry branch pagination.
export const COMPACT_MESSAGE_PREFIX = 'This session is being continued from a previous conversation';

// Command echo left in the compact epoch by a manual /compact — also hidden.
export const COMPACT_COMMAND_ECHO = '/compact';
