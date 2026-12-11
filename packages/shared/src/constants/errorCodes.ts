/**
 * Standard Error Codes
 * Story 1.5: End-to-End Test Page
 */

/**
 * Standard error codes for WebSocket communication
 */
export const ERROR_CODES = {
  /** General chat processing error */
  CHAT_ERROR: 'CHAT_ERROR',
  /** Claude Code CLI connection failure */
  SDK_CONNECTION_ERROR: 'SDK_CONNECTION_ERROR',
  /** SDK response timeout */
  SDK_TIMEOUT: 'SDK_TIMEOUT',
  /** Invalid working directory */
  INVALID_WORKING_DIR: 'INVALID_WORKING_DIR',
  /** Session not found */
  SESSION_NOT_FOUND: 'SESSION_NOT_FOUND',
  /** Network connection issue */
  NETWORK_ERROR: 'NETWORK_ERROR',
  // Story 3.5: Session History Loading error codes
  /** JSONL parsing failure */
  SESSION_PARSE_ERROR: 'SESSION_PARSE_ERROR',
  /** Invalid path parameter (path traversal attempt) */
  INVALID_PATH: 'INVALID_PATH',
  // Story 4.6: Timeout error code
  /** Chat response timeout */
  TIMEOUT_ERROR: 'TIMEOUT_ERROR',
  // Story 5.5: Image Attachment validation
  /** Input validation error (e.g., invalid image) */
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  // Story 24.1: Prompt chain max items exceeded
  CHAIN_MAX_EXCEEDED: 'CHAIN_MAX_EXCEEDED',
  /** Story 59.2: a person's send / chain:add into a conversation a script run
   * holds could not record the interjection — nothing was handed on; the
   * text goes back to the sender's input box (the payload's restoreContent). */
  INTERJECTION_UNRECORDED: 'INTERJECTION_UNRECORDED',
  /** chat:send arrived while the session's turn is still running (stale client state) */
  TURN_IN_PROGRESS: 'TURN_IN_PROGRESS',
  /** Story 49.4 (AC6c): a new turn was refused because an in-place restore is rewriting the disk */
  RESTORE_IN_PROGRESS: 'RESTORE_IN_PROGRESS',
  /** Story BS-35 (AC10): refused because the project is being relocated (moved to a new folder) */
  PROJECT_RELOCATING: 'PROJECT_RELOCATING',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
