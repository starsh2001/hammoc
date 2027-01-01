/**
 * Story 66.4 (SM decision 6): "this tab just made this id for an empty conversation".
 *
 * A conversation id the client makes up has no history anywhere, so the chat screen
 * opening it may show the new-session view at once — without waiting for the server's
 * answer, which may not come soon (a disconnected open) and which the agent / task
 * auto-send of a new conversation does not wait for either. Every place that opens an
 * empty conversation makes its id here.
 *
 * Used up by the first chat screen that opens the id: opening the same id later (it may
 * have a history by then) must wait for the server, not flash the new-session view —
 * navigation state comes back on Back, a page-lifetime one-shot mark does not. After a
 * reload the mark is gone and the server's empty history does the same job.
 *
 * `startSessionWithPrompt` makes its id without this mark: it sends the first turn
 * before the screen opens, so that conversation is not empty (its running turn shows
 * under the loading skeleton until the server's answer). Same shape as
 * `utils/startedSends.ts`, a separate mark — that one means "the first turn went out",
 * the opposite of empty.
 */

import { generateUUID } from './uuid';

const created = new Set<string>();

/** Make a new conversation id for an empty conversation this tab is about to open. */
export function createNewSessionId(): string {
  const sessionId = generateUUID();
  created.add(sessionId);
  return sessionId;
}

/** True once, for an id {@link createNewSessionId} made; the mark is used up. */
export function takeCreatedSession(sessionId: string): boolean {
  return created.delete(sessionId);
}
