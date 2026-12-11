/**
 * "This tab just started that conversation" — the marker that lets the chat
 * screen follow an engine handoff it could not have heard (RU-03.2.1 v2 #36).
 *
 * The engine fallback tells the failed conversation's viewers once
 * (`session:engine-fallback`, to the conversation's room). A send that starts a
 * conversation and then takes the person there can lose that race: the Hami
 * card / tab start over REST (no socket in the room yet), and the chat screen is
 * a lazily loaded page whose listener only exists once it has mounted. When the
 * first request fails right after the conversation got its id, the message moves
 * on before the screen arrives, and the screen is left on the failed
 * conversation with only the "moved · open" line.
 *
 * The server records the move on the failed conversation BEFORE it tells anyone,
 * so the history the turn end settles carries it. Only a screen that came here
 * because of its own send may act on that record — a screen opened later
 * (another device, a click from the list) keeps seeing just the line (E7).
 * Hence a per-tab, one-shot marker: set by the send that navigates, claimed by the
 * chat screen when it arrives at that conversation, and used on the first settled
 * history it sees there (verify29 #38 — not while the turn is still open).
 */

/** A start the person backed away from must not move a much later visit. */
const STARTED_SEND_TTL_MS = 2 * 60_000;

const startedAt = new Map<string, number>();

/** Mark a conversation this tab has just started and is about to show. */
export function markStartedSend(sessionId: string): void {
  const now = Date.now();
  for (const [id, at] of startedAt) {
    if (now - at >= STARTED_SEND_TTL_MS) startedAt.delete(id);
  }
  startedAt.set(sessionId, now);
}

/** True once, for a conversation this tab started within the window; the mark is used up either way. */
export function consumeStartedSend(sessionId: string): boolean {
  const at = startedAt.get(sessionId);
  if (at === undefined) return false;
  startedAt.delete(sessionId);
  return Date.now() - at < STARTED_SEND_TTL_MS;
}
