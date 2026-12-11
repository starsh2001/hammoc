/**
 * Story 64.2: human confirmation cards — a conversation's reads. Answering is not here: a
 * card is answered over the socket (`decisions:respond`), like every card in Hami's decisions.
 */

import { api } from './client';
import type { HumanConfirmationState } from '@hammoc/shared';

export const confirmationsApi = {
  /** The conversation's cards (open, settling, recent ended) — read on entry and on reconnect. */
  list: (sessionId: string) => api.get<HumanConfirmationState>(`/confirmations/${encodeURIComponent(sessionId)}`),

  /**
   * The edited code an open card would resume on — null when there is none (or it ended); Story
   * 64.3: also an open tool-call / run-level card's folded input values by item name (`values`).
   */
  source: (sessionId: string, cardId: string) =>
    api.get<{ source: string | null; values?: Record<string, string> | null }>(`/confirmations/${encodeURIComponent(sessionId)}/${encodeURIComponent(cardId)}/source`),
};
