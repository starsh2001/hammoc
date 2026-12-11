/**
 * Prefix-based status matching.
 * Handles statuses with parenthetical annotations like
 * "Ready for Review (QA fixes applied — REACT-001, PERF-001)".
 * (Story 61.3: moved here from the client so the board badge judgment is shared.)
 */
export function statusMatches(actual: string | null | undefined, expected: string): boolean {
  if (actual == null) return false;
  return actual === expected || actual.startsWith(expected + ' ');
}

/**
 * The status name a Status line starts with, without its trailing note:
 * "Deferred — waiting on Epic 10" → "Deferred". For statuses outside a known
 * vocabulary, where prefix matching cannot tell how long the name is.
 */
export function statusName(status: string): string {
  return status.split(/\s[—–-]\s|\s\(|:\s/, 1)[0].trim() || status;
}
