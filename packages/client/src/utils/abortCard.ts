import type { HistoryMessage } from '@hammoc/shared';

/**
 * Index of the last turn's stop card — a `system`/`abort` message after the last
 * person's message — or -1 (RU-03.1 v2 #31). The stop card comes from the
 * transcript's stop marker (server restore) or, when the record holds none, from
 * the tab that stopped the turn; the last turn has at most one.
 */
export function lastTurnAbortIndex(messages: readonly HistoryMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.type === 'user') return -1;
    if (m.type === 'system' && m.subtype === 'abort') return i;
  }
  return -1;
}
