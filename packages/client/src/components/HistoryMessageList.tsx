/**
 * HistoryMessageList - The settled conversation, grouped by turn.
 * [Source: Story 57.4 - Task 2.3, 2.4]
 *
 * Split out of ChatPage so a streaming chunk never reaches it: the list is
 * memoized on inputs that a chunk does not change (the message array, the turn
 * groups, branch/lock flags, stable handlers), and every row is memoized on its
 * own message object. A message object keeps its identity across turn-end diffs
 * (57.2) and earlier-page prepends (57.3) unless its content changed, so object
 * identity is the row's comparison key.
 *
 * Rows never read their neighbors: the two neighbor-dependent facts (a hidden
 * compact echo, a codex question card's pick) are resolved here and handed
 * down as values — passing the whole array would make every row depend on it.
 */

import { memo, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useVirtualizer, observeElementRect, type Virtualizer } from '@tanstack/react-virtual';
import type { HistoryMessage, HistoryPrefixSummary } from '@hammoc/shared';
import { COMPACT_MESSAGE_PREFIX, toolBlockIdOf } from '@hammoc/shared';
import type { TurnGroup } from '../utils/messageTree';
import { getBaseUuid } from '../utils/messageTree';
import { historyTaskKey } from '../utils/taskChecklist';
import { isUserDeniedToolError } from '../utils/toolUtils';
import { isHiddenCompactEcho } from '../utils/windowedHistory';
import { findNearestKept, isIntermediateMessage } from '../utils/intermediateSteps';
import { lastTurnAbortIndex } from '../utils/abortCard';
import { useChatStore } from '../stores/chatStore';
import { MessageBubble, type EditSubmitParams } from './MessageBubble';
import { BranchPagination } from './BranchPagination';
import { TaskNotificationCard } from './TaskNotificationCard';
import { EngineNoticeLine } from './EngineNoticeLine';
import { ToolCallCard } from './ToolCallCard';
import { InteractiveResponseCard } from './InteractiveResponseCard';
import { CodexAsyncQuestionCard } from './CodexAsyncQuestionCard';
import { CODEX_ASYNC_QUESTION_TOOL, findCodexCardPicks, type CodexCardPick } from '@hammoc/shared';
import { ThinkingBlock } from './ThinkingBlock';
import { useHistoryListContext } from '../contexts/HistoryListContext';
import { useScrollContext } from '../contexts/ScrollContext';

interface HistoryMessageRowProps {
  message: HistoryMessage;
  /** The user message is the `/compact` echo of a compaction already shown as a divider. */
  hideCompactEcho: boolean;
  /** This user message is a Codex question card's pick — rendered as that answered card (null = typed). */
  cardPick: CodexCardPick | null;
  /** Intermediate steps are hidden — an assistant message shows its text without its thinking. */
  hideThinking: boolean;
  onNavigateBranch?: (messageId: string, direction: 'prev' | 'next') => void;
  isBranchNavigationDisabled?: boolean;
  onEditSubmit?: (params: EditSubmitParams) => void;
  isStreaming?: boolean;
  onRewind?: (messageUuid: string) => void;
  isRewinding?: boolean;
  onSummarize?: (messageUuid: string) => void;
  /** Already narrowed to THIS message (true only while it is the one being summarized). */
  isSummarizing?: boolean;
  actionsLocked?: boolean;
  onFork?: (assistantMessageId: string) => void;
}

/**
 * One history message as the matching component.
 * Handles AskUserQuestion → InteractiveResponseCard, tool messages → ToolCallCard,
 * and text messages → MessageBubble. (Story 7.1 - QA fix MAINT-001)
 */
export const HistoryMessageRow = memo(function HistoryMessageRow({
  message,
  hideCompactEcho,
  cardPick,
  hideThinking,
  onNavigateBranch,
  isBranchNavigationDisabled,
  onEditSubmit,
  isStreaming,
  onRewind,
  isRewinding,
  onSummarize,
  isSummarizing,
  actionsLocked,
  onFork,
}: HistoryMessageRowProps) {
  const { t } = useTranslation('chat');
  const branchInfo = message.branchInfo;

  // Render task notification as notification card (not user bubble).
  //
  // Story 47.4 (QA 47.4-DISPLAY-001): the branch terminates on the TYPE, not on
  // "type AND status". Folding the status into the `if` made this look like a
  // visibility gate while it was only the card branch: a status-less
  // notification (a Monitor progress event) failed the condition, fell past
  // every branch below and landed on the unconditional MessageBubble return —
  // so a progress report was painted as something the assistant said, summary
  // and all. Nothing upstream filters it (useMessageTree passes messages
  // through verbatim). "status absent = not displayed" is a rule the story
  // decided; the turn-group render loop enforces it wrapper-and-all
  // (isDroppedFromHistory — an empty wrapper still costs a space-y gap), and
  // this null is the backstop for any call path that skips that predicate.
  if (message.type === 'task_notification') {
    return message.taskStatus
      ? <TaskNotificationCard status={message.taskStatus} summary={message.taskSummary} toolUseId={message.taskToolUseId} />
      : null;
  }

  // Render abort system message as red divider + badge. The wording is the
  // viewer's language, not the stored body (RU-03.1 v2 #31): a card restored from
  // the record's stop marker says "interrupted" — a timeout leaves the same
  // marker — and only the stopping tab's own card says "canceled by user". The card
  // of a turn the server's stopped-turn store knows a person stopped arrives
  // without the neutral mark and says "canceled by user" too (RU-08 v2 #46, Q69 ⓑ).
  if (message.type === 'system' && message.subtype === 'abort') {
    return (
      <div className="flex items-center gap-3 my-4 px-4" data-testid="abort-card">
        <div className="flex-1 border-t border-red-300 dark:border-red-700" />
        <span className="text-xs text-red-500 dark:text-red-400 whitespace-nowrap">
          {t(message.abortFromTranscript ? 'notification:streaming.interrupted' : 'notification:streaming.aborted')}
        </span>
        <div className="flex-1 border-t border-red-300 dark:border-red-700" />
      </div>
    );
  }

  // Story BS-32: steers the turn dropped unexecuted — a client-only card right
  // after the stop card, carrying each original text so it is never lost.
  if (message.type === 'system' && message.subtype === 'steer-dropped') {
    return (
      <div className="mx-4 my-3 px-4 py-3 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/30 text-sm text-amber-800 dark:text-amber-300" data-testid="steer-dropped-card">
        <p>{message.content}</p>
        {message.droppedSteers?.map((text, i) => (
          <blockquote key={i} className="mt-2 pl-3 border-l-2 border-amber-300 dark:border-amber-700 whitespace-pre-wrap break-words text-gray-700 dark:text-gray-300">
            {text}
          </blockquote>
        ))}
      </div>
    );
  }

  if (message.type === 'system' && message.subtype === 'engine-notice' && message.notice) {
    return <EngineNoticeLine notice={message.notice} />;
  }

  // Render compact_boundary system message as divider + badge
  // When in branch viewer mode, show pagination to navigate between epochs
  if (message.type === 'system' && message.subtype === 'compact_boundary') {
    return (
      <div>
        <div className="flex items-center gap-3 my-4 px-4">
          <div className="flex-1 border-t border-zinc-300 dark:border-zinc-600" />
          <span className="text-xs text-zinc-500 dark:text-zinc-400 whitespace-nowrap">
            {t('compaction.boundary')}
          </span>
          <div className="flex-1 border-t border-zinc-300 dark:border-zinc-600" />
        </div>
        {branchInfo && onNavigateBranch && (
          <BranchPagination
            messageId={message.id}
            total={branchInfo.total}
            current={branchInfo.current}
            onNavigate={onNavigateBranch}
            disabled={isBranchNavigationDisabled}
          />
        )}
      </div>
    );
  }

  // Skip compact-related noise in the compact epoch.
  // The compact_boundary separator already tells the user that compaction occurred.
  // - Summary ("This session is being continued..."): redundant, caused ordering confusion
  // - "/compact" command: belongs to the previous epoch conceptually (the user sent it
  //   before compact), but the SDK places it inside the compact epoch tree.
  if (message.type === 'user' && typeof message.content === 'string') {
    if (message.content.startsWith(COMPACT_MESSAGE_PREFIX)) return null;
    // Story 57.3: the boundary may sit before the history window (prefix summary).
    if (hideCompactEcho) return null;
    if (cardPick !== null) {
      return <CodexAsyncQuestionCard toolInput={cardPick.question.toolInput} answerMessage={message.content} />;
    }
  }

  if (message.type === 'tool_use' && message.toolName === 'AskUserQuestion') {
    // The recorded input is whatever the model sent — RU-03.2.1 v2 #14: a question
    // without an options array (or a non-array `questions`) threw here and took the
    // whole conversation screen down with it, every time it was opened.
    const rawQuestions = Array.isArray(message.toolInput?.questions)
      ? message.toolInput.questions as Array<{
        question: string;
        header: string;
        options?: Array<{ label: string; description?: string; preview?: string }>;
        multiSelect?: boolean;
      }>
      : undefined;
    // Map all questions with their choices
    const mappedQuestions = rawQuestions?.map((q) => ({
      question: q.question,
      header: q.header,
      choices: (Array.isArray(q.options) ? q.options : []).map((opt) => ({
        label: opt.label, description: opt.description, preview: opt.preview, value: opt.label,
      })),
      multiSelect: q.multiSelect,
    }));
    // First question's choices as top-level for backward compat
    const firstChoices = mappedQuestions?.[0]?.choices || [];
    return (
      <InteractiveResponseCard
        type="question"
        toolName="AskUserQuestion"
        toolInput={message.toolInput}
        choices={firstChoices}
        questions={mappedQuestions}
        multiSelect={rawQuestions?.[0]?.multiSelect}
        status="responded"
        // Only a successful result carries an answer. A rejected one — the turn was
        // stopped, or the engine closed, while the question waited — has none, and
        // the card says so instead of claiming a reply.
        response={message.toolResult?.success
          ? message.toolResult.answers ?? message.toolResult.output
          : undefined}
      />
    );
  }
  // Codex async question: never where Codex asked — open, it is pinned at the bottom
  // (MessageArea); answered, it renders at its answer (cardPick above). Backstop for
  // call paths that skip the list's drop predicate.
  if (message.type === 'tool_use' && message.toolName === CODEX_ASYNC_QUESTION_TOOL) return null;
  // tool_use: result already merged by parser — pass as resultOutput
  if (message.type === 'tool_use') {
    const card = <div id={`tool-${toolBlockIdOf(message)}`}><ToolCallCard message={message} resultOutput={message.toolResult?.output} turnInProgress={isStreaming} /></div>;
    // RU-03.2.1 v2 #10: the parser keeps a thinking block that came right before a
    // tool call on that call — shown live, it vanished from the settled record.
    if (!message.thinking || hideThinking) return card;
    return (
      <Fragment>
        <div className="flex justify-start">
          <div className="max-w-[90%] md:max-w-[80%]">
            <ThinkingBlock content={message.thinking} />
          </div>
        </div>
        {card}
      </Fragment>
    );
  }
  // Skip successful tool_result — already merged into tool_use by parser
  if (message.type === 'tool_result' && message.toolResult?.success !== false) {
    return null;
  }
  // Skip user-denied tool_result — already shown as denied in the tool_use card
  if (message.type === 'tool_result' && isUserDeniedToolError(message.toolResult?.error)) {
    return null;
  }
  // Failed tool_result that couldn't be merged
  if (message.type === 'tool_result') {
    return <ToolCallCard message={message} />;
  }

  const bubble = <MessageBubble message={message} branchInfo={branchInfo} onNavigateBranch={onNavigateBranch} isBranchNavigationDisabled={isBranchNavigationDisabled} onEditSubmit={onEditSubmit} isStreaming={isStreaming} onRewind={onRewind} isRewinding={isRewinding} onSummarize={onSummarize} isSummarizing={isSummarizing} actionsLocked={actionsLocked} onFork={onFork} />;

  // Assistant message with thinking → separate ThinkingBlock card + the same bubble
  // (RU-03.2.1 v2 #9: this bubble got none of the actions, so no fork point here).
  if (message.type === 'assistant' && message.thinking) {
    return (
      <Fragment>
        {!hideThinking && (
          <div className="flex justify-start">
            <div className="max-w-[90%] md:max-w-[80%]">
              <ThinkingBlock content={message.thinking} />
            </div>
          </div>
        )}
        {message.content && bubble}
      </Fragment>
    );
  }

  return bubble;
});

/** Spacing between turn groups (the list used to sit in a `space-y-4` container). */
const GROUP_GAP_PX = 16;
/** Height guess for a turn group that has not been measured yet. */
const ESTIMATED_GROUP_PX = 160;
/** Groups kept mounted beyond each edge of the viewport. */
const OVERSCAN_GROUPS = 4;
/** The size-change predicate while a smooth jump holds the corrections (holdSizeCorrections). */
const neverAdjust = () => false;

/**
 * The scroll container's rect, with a fallback when it reports no height: an
 * environment without layout (jsdom) or a hidden container would otherwise mount
 * only the overscan; one window's height is the honest guess there.
 */
function observeContainerRect(
  instance: Virtualizer<HTMLDivElement, Element>,
  cb: (rect: { width: number; height: number }) => void,
) {
  return observeElementRect(instance, (rect) => {
    cb(rect.height > 0 ? rect : { width: rect.width, height: window.innerHeight });
  });
}

/** Item index of a jump target: `tool-<toolBlockId>` element id or a message id. */
function groupIndexOf(groups: readonly TurnGroup[], target: string): number {
  const toolId = target.startsWith('tool-') ? target.slice('tool-'.length) : null;
  return groups.findIndex((g) => g.messages.some((m) => (
    m.id === target
    || (toolId !== null && m.type === 'tool_use' && toolBlockIdOf(m) === toolId)
  )));
}

interface HistoryMessageListProps {
  /** The displayed (active-branch) messages, in order. */
  messages: HistoryMessage[];
  turnGroups: TurnGroup[];
  /** Story 57.3: summary of the conversation before the history window. */
  prefixSummary: HistoryPrefixSummary | null;
  /** Checklist cards collapsed into a newer one (history task keys). */
  supersededTaskCards: Set<string>;
  /** Tool calls, thinking and task notices are left out (the header's hide-intermediate-steps toggle). */
  hideIntermediateSteps: boolean;
  isStreaming: boolean;
  isBranchViewerMode: boolean;
  isOnOldBranch: boolean;
  isCliMode: boolean;
  isCodexSession: boolean;
  isBranchNavigationDisabled: boolean;
  isRewinding: boolean;
  isSummarizing: boolean;
  summarizingMessageUuid: string | null;
  /** A message is being edited somewhere in the list. */
  isEditing: boolean;
  onNavigateBranch: (messageId: string, direction: 'prev' | 'next') => void;
  /** Absent = editing into a new branch is closed (a script runner holds the session). */
  onEditSubmit?: (params: EditSubmitParams) => void;
  onRewind: (messageUuid: string) => void;
  onSummarize: (messageUuid: string) => void;
  onFork: (assistantMessageId: string) => void;
}

/**
 * Message list — grouped by turn so same-turn fragments share a tight container.
 *
 * Story 57.4: virtualized by turn group (the 57.3 window/page boundary unit), so
 * only the groups near the viewport are in the DOM however much history is
 * loaded. It scrolls MessageArea's container — MessageArea keeps owning the
 * scroller, the auto-scroll hook and the imperative scroll API; this list only
 * registers its index jump with it. Groups that render nothing are not items.
 */
export const HistoryMessageList = memo(function HistoryMessageList({
  messages,
  turnGroups,
  prefixSummary,
  supersededTaskCards,
  hideIntermediateSteps,
  isStreaming,
  isBranchViewerMode,
  isOnOldBranch,
  isCliMode,
  isCodexSession,
  isBranchNavigationDisabled,
  isRewinding,
  isSummarizing,
  summarizingMessageUuid,
  isEditing,
  onNavigateBranch,
  onEditSubmit,
  onRewind,
  onSummarize,
  onFork,
}: HistoryMessageListProps) {
  const listCtx = useHistoryListContext();
  const scrollCtx = useScrollContext();
  const rootRef = useRef<HTMLDivElement>(null);

  // Neighbor-dependent facts, resolved once per message array (rows get values).
  const neighborFacts = useMemo(() => {
    const hiddenEchoes = new Set<string>();
    messages.forEach((m, idx) => {
      if (m.type === 'user' && typeof m.content === 'string' && isHiddenCompactEcho(messages, idx, prefixSummary)) {
        hiddenEchoes.add(m.id);
      }
    });
    // A question before the window (57.3 prefix) may be answered inside it.
    const cardPicks = findCodexCardPicks(messages, prefixSummary?.openCodexQuestions);
    return { hiddenEchoes, cardPicks };
  }, [messages, prefixSummary]);

  // Disable all actions when viewing a non-latest branch (SDK limitation)
  const actionsLocked = isRewinding || isSummarizing || isEditing || isOnOldBranch || isBranchViewerMode;
  // Story 41.5: codex fork = HEAD fork only — the affordance exists
  // ONLY on the LAST assistant message and never while streaming
  // (affordance absent = beyond-limit points blocked honestly).
  const codexForkableId = useMemo(
    () => (isCodexSession && !isStreaming
      ? [...messages].reverse().find((m) => m.type === 'assistant')?.id
      : undefined),
    [isCodexSession, isStreaming, messages],
  );
  const readOnly = isOnOldBranch || isBranchViewerMode || isCliMode || isCodexSession;
  const navigationDisabled = isBranchNavigationDisabled || isRewinding || isSummarizing || isEditing;
  const summarizingBase = isSummarizing ? summarizingMessageUuid : null;

  // Story 47.4 follow-up: "status absent = not displayed" has to drop the
  // WRAPPERS too. A row returning null still left the per-message
  // <div data-message-id> and the turn-group <div> behind, and the list's
  // spacing turns every empty div into a visible blank gap. Same treatment as
  // superseded checklist cards: skip the message wrapper and all, and when that
  // empties a whole group, the group is not a list item at all (Story 57.4: an
  // empty item would also skew the spacing and the height estimate).
  // A Codex async question is not shown where Codex asked either: open, it sits
  // pinned at the bottom of the message area (MessageArea); answered, it renders
  // once, at its answer message — where the answer entered the conversation.
  // Hidden intermediate steps leave the list the same way.
  // RU-03.1 v2 #31 (Q64 ⓑ): a timeout interrupts the engine like a Stop and leaves
  // the same marker, so the record restores a (neutral) stop card for it too. While the
  // latest turn's error card is up (it is cleared when the next turn starts), that
  // card tells what ended the turn — the recorded stop card of that turn stays out.
  const hasTurnError = useChatStore((s) => s.lastResultError !== null);
  const errorTurnAbortId = useMemo(() => {
    if (isStreaming || !hasTurnError) return undefined;
    const idx = lastTurnAbortIndex(messages);
    return idx >= 0 && messages[idx].abortFromTranscript ? messages[idx].id : undefined;
  }, [isStreaming, hasTurnError, messages]);
  const isAlwaysDropped = useCallback((m: HistoryMessage) =>
    m.id === errorTurnAbortId ||
    supersededTaskCards.has(historyTaskKey(m.id)) ||
    (m.type === 'task_notification' && !m.taskStatus) ||
    (m.type === 'tool_use' && m.toolName === CODEX_ASYNC_QUESTION_TOOL),
  [supersededTaskCards, errorTurnAbortId]);
  const isDroppedFromHistory = useCallback((m: HistoryMessage) =>
    isAlwaysDropped(m) || (hideIntermediateSteps && isIntermediateMessage(m)),
  [isAlwaysDropped, hideIntermediateSteps]);
  const groups = useMemo(
    () => turnGroups.filter((g) => !g.messages.every(isDroppedFromHistory)),
    [turnGroups, isDroppedFromHistory],
  );

  // Where the list starts inside the scroll content (the earlier-page button and the
  // container padding sit above it) — the virtualizer measures offsets from there.
  const [scrollMargin, setScrollMargin] = useState(0);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const scroller = listCtx?.scrollElement;
    if (!root || !scroller) return;
    const margin = Math.round(root.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
    if (margin !== scrollMargin) setScrollMargin(margin);
  });

  const virtualizer = useVirtualizer({
    count: groups.length,
    getScrollElement: () => listCtx?.scrollElement ?? null,
    estimateSize: () => ESTIMATED_GROUP_PX,
    getItemKey: (index) => groups[index].groupId,
    overscan: OVERSCAN_GROUPS,
    scrollMargin,
    // Where the container already is — never a reset. The virtualizer scrolls its
    // element to this offset when it attaches; the default (0) dragged a freshly
    // opened conversation to the top, which also fired the 57.3 top-reach request.
    // Before the container exists (first render) a chat opens at its bottom.
    initialOffset: () => listCtx?.scrollElement?.scrollTop ?? Number.MAX_SAFE_INTEGER,
    observeElementRect: observeContainerRect,
    // Item positions and the total height are written straight to the DOM, so a scroll
    // (each streaming chunk's auto-scroll included) re-renders this list only when the
    // mounted range changes — not on every scroll event.
    directDomUpdates: true,
    // Called after the new positions are written — MessageArea holds the reader's place here.
    onChange: () => listCtx?.onLayoutChange(),
  });

  // Earlier page prepended (57.3): the groups the reader was looking at moved down by
  // the height of the new ones — move the scroll position with them, before paint.
  // MessageArea's anchor-row restore then corrects whatever the estimate missed.
  const firstKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const prevFirst = firstKeyRef.current;
    const first = groups[0]?.groupId ?? null;
    firstKeyRef.current = first;
    if (prevFirst === null || first === prevFirst) return;
    const shifted = groups.findIndex((g) => g.groupId === prevFirst);
    if (shifted <= 0) return;
    const measurements = virtualizer.measurementsCache;
    const added = measurements[shifted].start - measurements[0].start;
    if (added > 0) scrollCtx?.adjustScrollBy(added);
  }, [groups, virtualizer, scrollCtx]);

  // The offset the virtualizer tracks past the container's reachable end — "open at the
  // bottom" from the first render, before the container existed — is only corrected by a
  // scroll event. A container the conversation fits in clamps the attach write to where it
  // already is and fires none, which left the range pinned at the last groups with the
  // earlier ones blank above them (RU-03.2.1 #17). Have it read the real position.
  useLayoutEffect(() => {
    const scroller = listCtx?.scrollElement;
    const tracked = virtualizer.scrollOffset;
    if (!scroller || tracked === null) return;
    if (tracked > scroller.scrollHeight - scroller.clientHeight + 0.5) listCtx?.rereadPosition();
  });

  // Every commit places the mounted items too (a range that a scroll asked for renders
  // later than the virtualizer's own change notice).
  useLayoutEffect(() => { listCtx?.onLayoutChange(); });

  // Index jump for MessageArea's scroll-to-element (targets that are not mounted), and the
  // layout facts its reading anchor needs.
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const isAlwaysDroppedRef = useRef(isAlwaysDropped);
  isAlwaysDroppedRef.current = isAlwaysDropped;
  useEffect(() => {
    if (!listCtx) return;
    listCtx.registerJump({
      indexOf: (target) => groupIndexOf(groupsRef.current, target),
      scrollToIndex: (index, align) => virtualizer.scrollToIndex(index, { align }),
      spanOf: (target) => {
        const index = groupIndexOf(groupsRef.current, target);
        const item = index < 0 ? undefined : virtualizer.measurementsCache[index];
        if (!item) return null;
        return { start: item.start, end: item.end - (index < groupsRef.current.length - 1 ? GROUP_GAP_PX : 0) };
      },
      nearestKept: (messageId) => findNearestKept(messagesRef.current, messageId, isAlwaysDroppedRef.current),
      // undefined = the library's own rule (rows above the view are corrected for).
      holdSizeCorrections: (held) => { virtualizer.shouldAdjustScrollPositionOnItemSizeChange = held ? neverAdjust : undefined; },
    });
    return () => listCtx.registerJump(null);
  }, [listCtx, virtualizer]);

  const items = virtualizer.getVirtualItems();

  return (
    <div ref={rootRef}>
      <div ref={virtualizer.containerRef} style={{ position: 'relative' }}>
        {items.map((item) => {
          const group = groups[item.index];
          return (
            <div
              key={item.key}
              data-index={item.index}
              ref={virtualizer.measureElement}
              // Positioned by the virtualizer (transform). Gap below, not above: a
              // prepended page then never changes the padding (and so the position)
              // of the group the reader is looking at.
              style={{
                position: 'absolute', top: 0, left: 0, width: '100%',
                ...(item.index < groups.length - 1 ? { paddingBottom: GROUP_GAP_PX } : {}),
              }}
            >
              <div data-turn-group={group.groupId} className={group.messages.length > 1 ? 'space-y-1' : undefined}>
                {group.messages.map((msg) => {
                  // Superseded checklist card / status-less notification — drop it wrapper and all.
                  if (isDroppedFromHistory(msg)) return null;
                  const isRootUser = msg.type === 'user' && !msg.parentId;
                  const base = getBaseUuid(msg.id);
                  return (
                    // data-intermediate-step: hiding drops this row (MessageArea anchors on one that stays).
                    <div key={msg.id} data-message-id={msg.id} data-intermediate-step={isIntermediateMessage(msg) ? '' : undefined}>
                      <HistoryMessageRow
                        message={msg}
                        hideCompactEcho={neighborFacts.hiddenEchoes.has(msg.id)}
                        cardPick={neighborFacts.cardPicks.get(msg.id) ?? null}
                        hideThinking={hideIntermediateSteps}
                        onNavigateBranch={isBranchViewerMode ? onNavigateBranch : undefined}
                        isBranchNavigationDisabled={navigationDisabled}
                        onEditSubmit={readOnly || isRootUser ? undefined : onEditSubmit}
                        isStreaming={isStreaming}
                        onRewind={readOnly ? undefined : onRewind}
                        isRewinding={isRewinding}
                        onSummarize={readOnly || isRootUser ? undefined : onSummarize}
                        isSummarizing={summarizingBase !== null && summarizingBase === base}
                        actionsLocked={actionsLocked}
                        onFork={
                          isOnOldBranch || isBranchViewerMode || isCliMode
                            ? undefined
                            : isCodexSession
                              ? (msg.id === codexForkableId ? onFork : undefined)
                              : onFork
                        }
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
});
