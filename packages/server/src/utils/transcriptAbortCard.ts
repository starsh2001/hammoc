import type { HistoryMessage } from '@hammoc/shared';

/**
 * The stop card a transcript restore puts where the record says a turn was
 * interrupted (RU-03.1 v2 #31). The live screen places the same `system`/`abort`
 * card only in the tab that stopped the turn; without this one a reload, another
 * tab or the next turn's canonical list showed a cut-off answer with no sign that
 * the turn was stopped.
 *
 * A timeout interrupts the engine the same way a Stop does, so the record cannot
 * tell the two apart: the card says "interrupted", never "canceled by user"
 * (owner answer Q64 ⓑ). `content` is what an older client — which renders the
 * body as-is — shows; a current client renders its own translated wording from
 * `abortFromTranscript`. A turn the stopped-turn store knows a person stopped is
 * no longer in doubt: its card drops the mark (asPersonStopCard — RU-08 v2 #46,
 * owner answer Q69 ⓑ), so only a timeout and a turn older than the store stay neutral.
 */
export const TRANSCRIPT_ABORT_CONTENT = 'Response was interrupted.';

export function transcriptAbortCard(id: string, timestamp: string, parentId?: string): HistoryMessage {
  return {
    id,
    type: 'system',
    subtype: 'abort',
    content: TRANSCRIPT_ABORT_CONTENT,
    timestamp,
    ...(parentId !== undefined && { parentId }),
    abortFromTranscript: true,
  };
}

/**
 * RU-08 v2 #46 (owner answer Q69 ⓑ): the stop card of a turn the stopped-turn store
 * holds — a person stopped it — speaks as the stopping tab's own card ("canceled by
 * user") on every reload: the same card without the neutral mark. The same object
 * when it carries no mark.
 */
export function asPersonStopCard(card: HistoryMessage): HistoryMessage {
  if (!card.abortFromTranscript) return card;
  const out = { ...card };
  delete out.abortFromTranscript;
  return out;
}

/**
 * The Claude harness's "a person stopped this turn" markers — recorded as a user
 * row after a Stop / Esc / Ctrl+C, or after a denied approval ("…for tool use").
 * A subset of the shared interrupt-filler list (which also holds the empty turn's
 * "No response requested." and the session-ended sub-agent marker — neither is a
 * stop). Matched exact-after-trim like the filler list, so a person quoting the
 * phrase inside a longer message stays a bubble.
 */
const CLAUDE_USER_STOP_MARKERS: ReadonlySet<string> = new Set<string>([
  '[Request interrupted by user]',
  '[Request interrupted by user for tool use]',
]);

export function isClaudeUserStopMarker(text: string | undefined | null): boolean {
  return !!text && CLAUDE_USER_STOP_MARKERS.has(text.trim());
}
