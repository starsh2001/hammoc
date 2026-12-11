/**
 * useDecisions — the decisions panel's subscription to the server's pending-card
 * list (Story 60.4). Panel-local state on purpose: only the residence chat screen
 * shows it (SM decision 6), so no global store.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import type { DecisionListEvent, DecisionRespondAck, PendingDecision } from '@hammoc/shared';
import { getSocket } from '../services/socket';
import type { InteractiveStatus } from '../stores/chatStore';
import i18n from '../i18n';

type AnswerValue = string | string[] | Record<string, string | string[]>;

/** The "already answered elsewhere" toast's id — one per request, shared with the chat
 * screen's `permission:already-resolved` toast so the two never stack. */
export const alreadyRespondedToastId = (requestId: string) => `permission-already-resolved:${requestId}`;

/** One card's local answer state — the shape respondToInteractive gives a chat card. */
export interface DecisionAnswerState {
  status: InteractiveStatus;
  response?: AnswerValue;
  /** A permission card's outcome (RU-03.2.3 v2 #2 — the flag, not translated text). */
  approved?: boolean;
  errorMessage?: string;
}

export interface UseDecisionsReturn {
  items: PendingDecision[];
  omitted: number;
  answers: Record<string, DecisionAnswerState>;
  respond: (item: PendingDecision, approved: boolean, value?: AnswerValue) => void;
}

export function useDecisions(): UseDecisionsReturn {
  const [list, setList] = useState<DecisionListEvent>({ items: [], omitted: 0 });
  const [answers, setAnswers] = useState<Record<string, DecisionAnswerState>>({});

  useEffect(() => {
    const socket = getSocket();
    const subscribe = () => socket.emit('decisions:subscribe');
    const onList = (event: DecisionListEvent) => {
      setList(event);
      // A card that left the list needs no local state any more.
      setAnswers((prev) => {
        const live = new Set(event.items.map((i) => i.requestId));
        const next: Record<string, DecisionAnswerState> = {};
        for (const [id, state] of Object.entries(prev)) if (live.has(id)) next[id] = state;
        return next;
      });
    };

    // An answer still waiting for its acknowledgement when the connection drops never
    // gets one (RU-03.2.2 v2 #1): it may not have reached the server, so the card is
    // answerable again — the list the reconnect brings shows whether it still waits.
    const onDisconnect = () => {
      setAnswers((prev) => {
        const next: Record<string, DecisionAnswerState> = {};
        for (const [id, state] of Object.entries(prev)) if (state.status !== 'sending') next[id] = state;
        return next;
      });
    };

    if (socket.connected) subscribe();
    socket.on('connect', subscribe);
    socket.on('disconnect', onDisconnect);
    socket.on('decisions:list', onList);
    return () => {
      socket.emit('decisions:unsubscribe');
      socket.off('connect', subscribe);
      socket.off('disconnect', onDisconnect);
      socket.off('decisions:list', onList);
    };
  }, []);

  const respond = useCallback((item: PendingDecision, approved: boolean, value?: AnswerValue) => {
    const socket = getSocket();
    const id = item.requestId;
    const set = (state: DecisionAnswerState) => setAnswers((prev) => ({ ...prev, [id]: state }));
    set({ status: 'sending' });
    if (!socket.connected) {
      set({ status: 'error', errorMessage: i18n.t('notification:streaming.disconnectedRetry') });
      return;
    }
    // "Answered" only on the server's word (RU-03.2.2 v2 #1): a card that still waits —
    // re-asked, or the answer not taken — is answerable again at once, since the list
    // may never drop it in between. A closed card that did NOT take this answer (another
    // screen answered first, or the turn ended — RU-03.2.2 v2 verify7 신규-A) never reads as
    // answered with my choice: the state goes and the person is told the answer was dropped.
    const onAck = ({ open, taken }: DecisionRespondAck) => {
      const dropped = !open && taken === false;
      setAnswers((prev) => {
        if (prev[id]?.status !== 'sending') return prev;
        const next = { ...prev };
        if (open || dropped) delete next[id];
        else next[id] = { status: 'responded', response: value, approved };
        return next;
      });
      if (dropped) toast.info(i18n.t('notification:streaming.alreadyResponded'), { id: alreadyRespondedToastId(id) });
    };
    socket.emit(
      'decisions:respond',
      { sessionId: item.sessionId, requestId: id, approved, interactionType: item.interactionType, response: value },
      onAck,
    );
  }, []);

  return { items: list.items, omitted: list.omitted, answers, respond };
}
