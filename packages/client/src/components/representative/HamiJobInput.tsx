/**
 * HamiJobInput (Story 63.6) — the input that hands Hami a new job, shared by Hami's
 * tab (63.5) and the project list's Hami card (Epic 63 hard constraint 8, SM 결정 2):
 * text and `@` projects only (G5). Sending starts a Hami conversation on the server
 * (`POST /api/representative/conversations`); what happens after a send is the
 * caller's — the tab confirms in place, the card moves to the new conversation.
 *
 * The text not sent yet and its chips live in the tab store, so the tab, the Hami
 * window and the card keep one unsent message (63.5 SM 결정 9). The tab fills it
 * ([Hand to Hami]) and asks it for focus through the handle.
 */

import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type KeyboardEvent } from 'react';
import type { NavigateFunction } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Loader2, SendHorizontal } from 'lucide-react';
import type { RepresentativeStartConversationResponse } from '@hammoc/shared';
import { ApiError } from '../../services/api/client';
import { representativeApi } from '../../services/api/representative';
import { useHamiTabStore } from '../../stores/hamiTabStore';
import { useProjectStore } from '../../stores/projectStore';
import { markStartedSend } from '../../utils/startedSends';
import { fitTextareaHeight } from '../../utils/textareaHeight';
import { useRepresentativeName } from '../../hooks/useRepresentativeName';
import { useProjectMentions, PROJECT_MENTION_LIST_ID, projectMentionOptionId } from '../../hooks/useProjectMentions';
import { ProjectMentionPalette } from '../ProjectMentionPalette';
import { ProjectMentionChips } from '../ProjectMentionChips';
import type { HamiHandOffSeed } from './HamiNotificationsList';

export interface HamiJobInputHandle {
  /** Replace the text, add the seed's chips and put the caret at the end. */
  fill: (seed: HamiHandOffSeed) => void;
  focus: () => void;
}

interface HamiJobInputProps {
  /** Prefix of the input / send / error test ids (`hami-tab` → `hami-tab-input`). */
  testIdPrefix: string;
  /** Runs after a successful send, once the text and chips are cleared; the input stays disabled until it settles. */
  onSent: (result: RepresentativeStartConversationResponse) => void | Promise<void>;
  /** Where the `@` list opens — below for an input at the top of a scrolling page. */
  palettePlacement?: 'above' | 'below';
}

/** The send failure's line, by the server's error code. */
function sendErrorKey(err: unknown): string {
  const code = err instanceof ApiError ? err.code : undefined;
  if (code === 'REPRESENTATIVE_DISABLED') return 'hami.tab.error.disabled';
  if (code === 'PROJECT_RELOCATING') return 'hami.tab.error.relocating';
  if (code === 'REPRESENTATIVE_START_FAILED') return 'hami.tab.error.engine';
  return 'hami.tab.error.other';
}

/**
 * Go to the conversation a send started. The chat screen finds its working folder in
 * the project list, so a residence just made (or missing from the list) is read first
 * (useOpenHami's rule).
 */
export async function goToStartedConversation(
  { projectSlug, sessionId, created }: RepresentativeStartConversationResponse,
  navigate: NavigateFunction,
): Promise<void> {
  const { projects, fetchProjects } = useProjectStore.getState();
  if (created || !projects.some((p) => p.projectSlug === projectSlug)) await fetchProjects();
  // The screen follows a handoff it may arrive too late to hear (RU-03.2.1 v2 #36).
  markStartedSend(sessionId);
  navigate(`/project/${projectSlug}/session/${encodeURIComponent(sessionId)}`);
}

export const HamiJobInput = forwardRef<HamiJobInputHandle, HamiJobInputProps>(function HamiJobInput(
  { testIdPrefix, onSent, palettePlacement = 'above' },
  ref,
) {
  const { t } = useTranslation('common');
  const name = useRepresentativeName();
  const text = useHamiTabStore((s) => s.draft);
  const setText = useHamiTabStore((s) => s.setDraft);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const mentions = useProjectMentions({ enabled: true, text, setText, textareaRef });
  const [isTouch] = useState(() => window.matchMedia?.('(pointer: coarse)').matches ?? false);
  const sending = useHamiTabStore((s) => s.draftSending);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  // The chips picked before the input last went away come back with the text (63.5 SM 결정 9).
  const [restoredMentions] = useState(() => useHamiTabStore.getState().draftMentions);
  const { addMentions, reset: resetMentions } = mentions;
  useEffect(() => {
    if (restoredMentions.length > 0) addMentions(restoredMentions);
  }, [restoredMentions, addMentions]);
  const chips = mentions.chips;
  const restoredRef = useRef(restoredMentions.length === 0);
  useEffect(() => {
    // Wait for the restored chips to show before writing back (the first pass has none yet).
    if (!restoredRef.current) {
      if (chips.length === 0) return;
      restoredRef.current = true;
    }
    useHamiTabStore.getState().setDraftMentions(chips);
  }, [chips]);

  useImperativeHandle(ref, () => ({
    fill: (seed) => {
      // The old text goes with its tokens, so its picks go too — kept, a pick of the
      // same folder name would take the seed's token and push the seed's project out
      // (RU-03.2.2 v2 verify24 신규-A).
      resetMentions();
      setText(seed.text);
      addMentions(seed.mentions);
      setErrorKey(null);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      });
    },
    focus: () => textareaRef.current?.focus(),
  }), [setText, addMentions, resetMentions]);

  // Fits the content — the placeholder when empty, which wraps to two lines on a narrow
  // box — up to the max height, then scrolls (ChatInput's rule). The line count follows
  // the width as well as the text, so a width change measures again (RU-03.2.2 v2 #20 —
  // a box measured at a wide width kept one line after narrowing and cut the placeholder).
  // A hidden copy measures, so the box is never shrunk on screen — that shrink let the
  // list or page above clamp its scroll position (RU-03.3 v2 verify22 신규-A).
  const fitHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    fitTextareaHeight(el);
  }, []);
  useEffect(() => { fitHeight(); }, [text, fitHeight]);
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    // Only a width change: setting the height wakes the observer too.
    let lastWidth: number | null = null;
    const observer = new ResizeObserver((entries) => {
      const next = entries[entries.length - 1]?.contentRect.width;
      if (next === undefined || next === lastWidth) return;
      lastWidth = next;
      fitHeight();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [fitHeight]);

  const canSend = text.trim().length > 0 && !sending;

  // Sending disables the box and its button. A browser may drop the focus they held to
  // the page body, or keep it on the button (Chrome does). Either way the send gives it
  // to the box once the box is usable again, so a failed send goes out again with Enter
  // and the next job can be typed (RU-03.2.2 v2 #23, #25) — unless the person has put
  // the focus somewhere else meanwhile: the element that held it when the send started
  // is remembered, and only the body or that same element counts as "not moved".
  const boxRef = useRef<HTMLDivElement>(null);
  const focusAtSendRef = useRef<Element | null>(null);
  useEffect(() => {
    const held = focusAtSendRef.current;
    if (sending || !held) return;
    focusAtSendRef.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active !== held) return;
    textareaRef.current?.focus();
  }, [sending]);

  const send = async () => {
    const store = useHamiTabStore.getState();
    if (!canSend || store.draftSending) return;
    const active = document.activeElement;
    focusAtSendRef.current = active && boxRef.current?.contains(active) ? active : null;
    store.setDraftSending(true);
    setErrorKey(null);
    const sent = text;
    try {
      const result = await representativeApi.startConversation(mentions.withReferences(sent));
      // The draft is shared: clear it only while it is still the text this send carried
      // (RU-03.2.2 v2 #4 — a fill or another input may have replaced it meanwhile).
      if (useHamiTabStore.getState().draft === sent) {
        setText('');
        mentions.reset();
        useHamiTabStore.getState().setDraftMentions([]);
      }
      await onSent(result);
    } catch (err) {
      setErrorKey(sendErrorKey(err));
    } finally {
      useHamiTabStore.getState().setDraftSending(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent?.isComposing) return;
    if (mentions.handleKeyDown(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !isTouch) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <>
      {errorKey && (
        <p className="mb-2 text-xs text-red-600 dark:text-red-400" role="alert" data-testid={`${testIdPrefix}-send-error`}>
          {t(errorKey, { name })}
        </p>
      )}
      <div className="relative">
        {mentions.open && (
          <ProjectMentionPalette
            candidates={mentions.candidates}
            loading={mentions.loading}
            selectedIndex={mentions.selectedIndex}
            onSelect={mentions.pick}
            placement={palettePlacement}
          />
        )}
        <div ref={boxRef} className="flex min-w-0 flex-wrap items-end rounded-lg border border-sky-400/70 bg-white focus-within:ring-2 focus-within:ring-sky-500 dark:border-sky-400/40 dark:bg-surface-raised">
          {chips.length > 0 && (
            <div className="basis-full min-w-0">
              <ProjectMentionChips chips={chips} onRemove={mentions.remove} />
            </div>
          )}
          <textarea
            ref={textareaRef}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              mentions.syncCaret();
            }}
            onSelect={mentions.syncCaret}
            onKeyDown={onKeyDown}
            disabled={sending}
            rows={1}
            placeholder={t('hami.inputPlaceholder', { name })}
            aria-label={t('hami.tab.inputAria', { name })}
            role={mentions.open ? 'combobox' : undefined}
            aria-expanded={mentions.open ? true : undefined}
            aria-controls={mentions.open ? PROJECT_MENTION_LIST_ID : undefined}
            aria-activedescendant={mentions.open && mentions.candidates.length > 0 ? projectMentionOptionId(mentions.selectedIndex) : undefined}
            aria-autocomplete={mentions.open ? 'list' : undefined}
            data-testid={`${testIdPrefix}-input`}
            className="min-w-0 flex-1 resize-none overflow-y-auto bg-transparent px-3 py-2.5 text-sm leading-5 text-gray-900 placeholder-gray-500 focus:outline-none disabled:cursor-not-allowed dark:text-gray-100 dark:placeholder-gray-400"
            style={{ maxHeight: '120px' }}
          />
          <button
            type="button"
            onClick={() => void send()}
            disabled={!canSend}
            aria-label={t('hami.tab.send', { name })}
            data-testid={`${testIdPrefix}-send`}
            className="m-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sky-600 text-white hover:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {sending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <SendHorizontal className="h-4 w-4" aria-hidden="true" />}
          </button>
        </div>
      </div>
    </>
  );
});
