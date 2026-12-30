/**
 * MessageArea Component
 * Scrollable container for chat messages with auto-scroll functionality
 * [Source: Story 4.1 - Task 3, Story 4.5 - Task 7, Story 4.8 - Task 3]
 */

import { memo, useRef, useEffect, useLayoutEffect, useState, useCallback, useMemo, forwardRef, useImperativeHandle, type MutableRefObject, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, FileText, XOctagon, Database, Info, Loader2 } from 'lucide-react';
import { MessageBubble } from './MessageBubble';
import { StreamingErrorBoundary } from './StreamingErrorBoundary';
import { MessageListSkeleton } from './MessageListSkeleton';
import { StreamingIndicator, SPARKLE_FRAMES } from './StreamingIndicator';
import { CliScreenStallNotice } from './CliScreenStallNotice';
import { BackgroundWaitNotice } from './BackgroundWaitNotice';
import { ToolCard } from './ToolCard';
import { InteractiveResponseCard } from './InteractiveResponseCard';
import { isPlanExitMode } from './PlanApproval';
import { CodexAsyncQuestionCard } from './CodexAsyncQuestionCard';
import { codexQuestionAsHistory } from '../utils/codexAsyncQuestion';
import { ThinkingBlock } from './ThinkingBlock';
import { TaskNotificationCard } from './TaskNotificationCard';
import { EngineNoticeLine } from './EngineNoticeLine';
import { AutoResumeBanner } from './AutoResumeBanner';
import { CodexWriterLockActions } from './CodexWriterLockActions';
import { joinServerSentence } from '../utils/koreanParticleJoin';
import i18n from '../i18n';
import { findCodexCardPicks, getContextRingPercent, isInterruptFillerText, resolveEngineMode } from '@hammoc/shared';
import type { CodexCardPick, HistoryMessage } from '@hammoc/shared';
import type { StreamingSegment, CompactionPhase } from '../stores/chatStore';
import { isTextSegment, isToolSegment, isInteractiveSegment, isThinkingSegment, isSystemSegment, isUserSegment, isTaskNotificationSegment, isToolSummarySegment, isNoticeSegment, isResultErrorSegment, useChatStore } from '../stores/chatStore';
import { usePreferencesStore } from '../stores/preferencesStore';
import { useTaskChecklistSnapshots } from '../hooks/useTaskChecklist';
import { streamingTaskKey, findSupersededTaskCards, taskCardSlotsFromSegments } from '../utils/taskChecklist';
import { debugLogger } from '../utils/debugLogger';
import { isIntermediateSegment } from '../utils/intermediateSteps';
import { containerScrollTarget, nearestEdge, scrollElementIntoContainer } from '../utils/scrollUtils';
import { formatElapsed, formatTokensK } from '../utils/formatStreamingProgress';
import { ScrollProvider } from '../contexts/ScrollContext';
import { HistoryListContext, type HistoryListJump, type HistoryListContextValue } from '../contexts/HistoryListContext';
import { FLOATING_STACK_SPACE_CLASS, useScrollActivity } from './representative/HamiFloatingButton';

/**
 * Progress label with animated trailing dots (CLI sparkle mode). The i18n string's own trailing
 * ellipsis is stripped and replaced with `dots` visible dots; the remaining slots of the 3 stay as
 * an invisible spacer so the count can change (1 → 2 → 3) without shifting the text/counter after it.
 */
function GeneratingLabel({ text, dots }: { text: string; dots: number }) {
  const base = text.replace(/[\s.·…]+$/u, '');
  return (
    <>
      {base}
      <span aria-hidden="true">
        {'.'.repeat(dots)}
        <span className="invisible">{'.'.repeat(Math.max(0, 3 - dots))}</span>
      </span>
    </>
  );
}


/**
 * A streaming-area bubble built from primitives. Story 57.4: the message object is
 * created here (memoized) instead of inline per render, so a chunk re-renders only
 * the segment that grew — finished segments keep equal props and are skipped.
 */
const StreamingBubble = memo(function StreamingBubble({ id, type, content, timestamp, isStreaming, provisional }: {
  id: string;
  type: 'user' | 'assistant';
  content: string;
  timestamp: string;
  isStreaming?: boolean;
  provisional?: boolean;
}) {
  const message = useMemo(() => ({ id, type, content, timestamp }), [id, type, content, timestamp]);
  return <MessageBubble message={message} isStreaming={isStreaming} provisional={provisional} />;
});

interface UseAutoScrollOptions {
  /** Threshold in pixels - auto-scroll when within this distance from bottom */
  threshold?: number;
  /** Use smooth scroll animation */
  smooth?: boolean;
  /** Whether currently loading older messages (for scroll position preservation) */
  isLoadingMore?: boolean;
  /** Whether currently streaming (disables smooth scroll to prevent race conditions) */
  isStreaming?: boolean;
  /** Intermediate steps are hidden (a change re-renders the list — see holdReadingPosition) */
  hideIntermediateSteps?: boolean;
}

interface MessageAreaProps {
  /** Child elements to render (messages) */
  children: ReactNode;
  /** Dependencies that trigger auto-scroll check */
  scrollDependencies?: unknown[];
  /** Empty state content when no children */
  emptyState?: ReactNode;
  /** Auto-scroll options */
  autoScrollOptions?: UseAutoScrollOptions;
  /** Streaming segments (ordered text/tool segments). Omitted = read from the chat store
   *  (Story 57.4: the page no longer subscribes to chunks, so the list reads them itself). */
  streamingSegments?: StreamingSegment[];
  /** Whether currently streaming (for waiting indicator before first segment) */
  isStreaming?: boolean;
  /** Where a context compaction stands — running, done (reply being rebuilt) or none */
  compactionPhase?: CompactionPhase | null;
  /** Whether a fork operation is in progress */
  isForking?: boolean;
  /** Whether currently loading older messages (for scroll position preservation) */
  isLoadingMore?: boolean;
  /** Story 57.3: earlier messages exist before the loaded history window */
  hasEarlierMessages?: boolean;
  /** Story 57.3: load the page before the window (top reach / top button) */
  onLoadEarlier?: () => void;
  /** Codex async questions left unanswered in the transcript — pinned at the bottom. */
  openCodexQuestions?: HistoryMessage[];
  /** Leave tool calls, thinking and task notices out of the streaming area (the header toggle). */
  hideIntermediateSteps?: boolean;
  /**
   * The text of the settled list's last bubble, when it is an assistant message. The
   * result-error card right under it leaves out a body that only repeats it — a failed API
   * call's message is both the turn's bubble and its error card's text (RU-03.2.1 v2 verify23 #27).
   */
  lastAssistantText?: string;
  /**
   * BS-47: a button that floats in the bottom-right group under "scroll to bottom"
   * (the Hami button). The list then ends with room for the group, so the last card
   * is never under it while the bottom is in view.
   */
  floatingAction?: ReactNode;
}

/**
 * A Codex async question: it never blocks later output (Codex keeps working after
 * asking) and never renders where Codex asked — pinned at the bottom until its answer
 * enters the turn, then once, at that answer.
 */
function isCodexQuestionSegment(seg: Extract<StreamingSegment, { type: 'interactive' }>): boolean {
  return seg.toolCall?.input?.codexAsync === true;
}

/** A live user segment's id while pairing Codex answers with their questions. */
const CODEX_ANSWER_KEY = 'live-answer-';
function codexAnswerKey(segmentIndex: number): string {
  return `${CODEX_ANSWER_KEY}${segmentIndex}`;
}

/** Story 57.3: within this distance of the top, a user scroll asks for the earlier page. */
const LOAD_EARLIER_THRESHOLD = 120;

/**
 * Hook for managing auto-scroll behavior
 */
function useAutoScroll(
  depSignature: string,
  options: UseAutoScrollOptions = {},
  /** The element holding the history rows (scroll-position anchors). */
  listRef?: RefObject<HTMLElement>,
  /** Story 57.4: the virtualized history list's index jump (null until it registers). */
  historyJumpRef?: RefObject<HistoryListJump | null>,
  /**
   * The mounted scroll container (state, not the ref): the resize observers below
   * re-attach when it mounts — the empty state renders no container, so a list that
   * starts empty (session entry, new session) would otherwise never be observed.
   */
  containerEl?: HTMLElement | null,
) {
  const { threshold = 100, smooth = true, isLoadingMore = false, isStreaming = false, hideIntermediateSteps = false } = options;
  const containerRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const [isUserScrolledUp, setIsUserScrolledUp] = useState(false);

  // Track initial mount to skip smooth scroll on first render
  const isInitialMountRef = useRef(true);

  // Story 57.3: the row the reader is looking at while older messages load, and its
  // offset from the container top. Restoring THAT offset after the prepend (instead of
  // adding the height difference) is correct whether or not the browser's own scroll
  // anchoring already kept the row in place — adding the height on top of an anchored
  // position threw the reader thousands of pixels down.
  const loadAnchorRef = useRef<{ el: Element; offset: number } | null>(null);
  const wasLoadingMoreRef = useRef<boolean>(false);
  // Set when a load just finished and restored the position — the auto-scroll effect
  // that runs for the same commit must not move it again.
  const restoredAfterLoadRef = useRef(false);

  const captureLoadAnchor = useCallback((): { el: Element; offset: number } | null => {
    const container = containerRef.current;
    const list = listRef?.current;
    if (!container || !list) return null;
    const top = container.getBoundingClientRect().top;
    // Story 57.4: message rows, not the list's direct children — under virtualization the
    // direct child is the sizer; the rows are the mounted message wrappers inside it.
    for (const el of Array.from(list.querySelectorAll('[data-message-id]'))) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom > top) return { el, offset: rect.top - top };
    }
    return null;
  }, [listRef]);

  // The card held last time (hide-intermediate-steps toggle) — taken again when the reader
  // toggles back without scrolling.
  const lastReadingAnchorRef = useRef<ReadingAnchor | null>(null);

  // "Pinned to the bottom", one value: the ref is read at once (observers, handlers), the
  // state renders (the bottom button) — setPinned is the only writer of both.
  const isAtBottomRef = useRef(true);
  const setPinned = useCallback((pinned: boolean) => {
    isAtBottomRef.current = pinned;
    setIsUserScrolledUp(!pinned);
    // The last hold's "took the view to the bottom" fact holds only while the view stays
    // there: once it lets go of the bottom — by any scroll, marked as the reader's or not (a
    // find-in-page jump, a Tab focus scroll) — toggling back judges by the card's place
    // again (RU-03.2.1 v2 verify43 신규-A). The bottom-keeping never lets go.
    if (!pinned && lastReadingAnchorRef.current) lastReadingAnchorRef.current.pinnedByHold = undefined;
  }, []);

  // Track whether the user is physically touching/dragging the scroll area.
  // Used to distinguish genuine user scroll from trackpad inertia events.
  const userTouchActiveRef = useRef(false);
  // The reader's input the next scroll event belongs to: a press held inside the list (a
  // scrollbar drag, a text selection), and a wheel notch or a key until its first scroll
  // event (or its scroll's end).
  const pressActiveRef = useRef(false);
  const pendingInputRef = useRef(false);
  // The middle button's autoscroll (Windows browsers): the reader scrolls with no wheel, key
  // or held main button to mark it. Held — dragged with the button down, over at its release;
  // sticky — released without dragging or scrolling, it runs on until the next press, key or
  // the window losing focus (RU-03.2.1 v2 verify20 신규-가운데단추자동스크롤). `x`/`y`: where
  // it was pressed — a move past the browser's dead zone makes it a drag.
  const autoscrollRef = useRef<{ held: boolean; moved: boolean; x: number; y: number } | null>(null);

  // Hide-intermediate-steps toggle: the card the reader keeps their place by, held while
  // the list settles (see holdReadingPosition). Set only while the hold is the command.
  const readingAnchorRef = useRef<ReadingAnchor | null>(null);
  const readingHoldUntilRef = useRef(0);
  // Pinned to the bottom, the toggle holds the end of the list instead of a card
  // (RU-03.2.1 v2 #43). Set only while that hold is the command.
  const holdingBottomRef = useRef(false);

  // Judge "pinned to the bottom" from where the view actually is — the end of a command
  // that did not head for the bottom.
  const syncPinnedState = useCallback(() => {
    const c = containerRef.current;
    if (c) setPinned(c.scrollHeight - c.scrollTop - c.clientHeight < threshold);
  }, [threshold, setPinned]);

  // The scroll command slot. Everything the app does to move the view (following the
  // bottom, the bottom button, a jump to an element, the reading hold, a position-keeping
  // correction, an earlier page's restore) starts a command; a new one replaces the last
  // (whose remaining writes and end judgment are void). While a command runs its scroll
  // events are not judged — they are not the reader's; the command judges once when it ends:
  // one heading for the bottom pins, any other judges from where the view landed. A scroll
  // event that follows the reader's input is the reader's: it drops the command and is
  // judged itself (handleScroll). Nothing is judged by counting frames or waiting out a window.
  const commandRef = useRef<ScrollCommand | null>(null);
  const dropCommand = useCallback(() => {
    const cmd = commandRef.current;
    if (!cmd) return;
    commandRef.current = null;
    cmd.dispose();
  }, []);
  const endCommand = useCallback((cmd: ScrollCommand) => {
    if (commandRef.current !== cmd) return;
    commandRef.current = null;
    cmd.dispose();
    if (cmd.heading === 'bottom') setPinned(true);
    else syncPinnedState();
  }, [setPinned, syncPinnedState]);
  /**
   * `ends`: 'frame' — an instant write, done the next frame; 'smooth' — on `scrollend`, or
   * 600ms for browsers without it; a number — after that many ms; 'open' — its caller ends it.
   */
  const startCommand = useCallback((
    heading: ScrollCommand['heading'],
    ends: 'frame' | 'smooth' | 'open' | number,
    onDispose?: () => void,
  ): ScrollCommand => {
    dropCommand();
    // Taken elsewhere (a jump, a restore), the view is no longer where the last hold's pin
    // left it: toggling back judges by the card's place again.
    if (heading === 'elsewhere' && lastReadingAnchorRef.current) lastReadingAnchorRef.current.pinnedByHold = undefined;
    const cmd: ScrollCommand = { heading, dispose: () => onDispose?.() };
    commandRef.current = cmd;
    const end = () => endCommand(cmd);
    if (ends === 'frame') {
      const frame = requestAnimationFrame(end);
      cmd.dispose = () => { cancelAnimationFrame(frame); onDispose?.(); };
    } else if (ends === 'smooth' || typeof ends === 'number') {
      const container = containerRef.current;
      const timer = setTimeout(end, ends === 'smooth' ? 600 : ends);
      if (ends === 'smooth') container?.addEventListener('scrollend', end, { once: true });
      cmd.dispose = () => {
        clearTimeout(timer);
        container?.removeEventListener('scrollend', end);
        onDispose?.();
      };
    }
    return cmd;
  }, [dropCommand, endCommand]);

  // The bottom-keeping corrections (content and container resizes, the keyboard, returning
  // to the tab, a position-keeping correction) stick to the bottom only while pinned, with
  // no command taking the view elsewhere, and never mid-touch.
  const keepsBottom = useCallback(() => (
    isAtBottomRef.current && !userTouchActiveRef.current && commandRef.current?.heading !== 'elsewhere'
  ), []);

  // Set while a write is told to the list (writeAndTell) — the layout pass that telling may
  // start must not write again inside it.
  const tellingListRef = useRef(false);

  // Every instant write of the view goes through here: write the command's target and tell
  // the list at once. The virtualizer keeps its own copy of the scroll position, updated
  // from scroll events a frame later, and corrects the position from that copy when it
  // re-measures rows — a stale copy undid the write: the reading hold's threw the reader
  // thousands of px away, and the bottom-keeping's left a just-opened conversation stuck
  // hundreds of px above its end (the rows above the view re-measured in the frame the
  // bottom was written).
  const writeAndTell = useCallback((container: HTMLElement, cmd: ScrollCommand, target: number) => {
    if (Math.abs(target - container.scrollTop) < 1) return;
    tellingListRef.current = true;
    try {
      container.scrollTop = target;
      cmd.wrote = container.scrollTop;
      container.dispatchEvent(new Event('scroll'));
    } finally {
      tellingListRef.current = false;
    }
  }, []);

  // An instant move to the end: the bottom-keeping corrections, the bottom button.
  const writeBottom = useCallback((container: HTMLElement) => {
    writeAndTell(container, startCommand('bottom', 'frame'), container.scrollHeight - container.clientHeight);
  }, [writeAndTell, startCommand]);

  // While the bottom hold is the command (RU-03.2.1 v2 #43), the bottom-keeping corrections
  // (new content, the content and container resizes, the keyboard, returning to the tab)
  // do not stand aside as they do for a command headed elsewhere: the hold's aim is the
  // end, so an end that moves — a reply streaming in, the input box growing — is followed.
  // The write goes through the hold (writeAndTell tells the list), so the list's copy of the
  // position stays the end (RU-03.2.1 v2 verify40 신규-A). True when the hold took the
  // correction — the caller then does nothing of its own; never mid-touch.
  const followHeldBottom = useCallback((): boolean => {
    const container = containerRef.current;
    const hold = commandRef.current;
    if (!holdingBottomRef.current || !hold || !container) return false;
    if (!userTouchActiveRef.current && !tellingListRef.current) {
      writeAndTell(container, hold, container.scrollHeight - container.clientHeight);
    }
    return true;
  }, [writeAndTell]);

  // The reader's input marks the scroll events after it as the reader's (handleScroll).
  // The input itself judges nothing: one that does not scroll (a click, a copy) changes
  // nothing, and a click that starts a jump hands the slot to that jump.
  // Re-attaches when the container mounts, like the resize observers below
  // (RU-03.2.1 v2 #3: a conversation that started on the empty state had none).
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // Only an input that scrolls this list marks (RU-03.2.1 v2 verify14 신규-남은입력표지):
    // the mark stays until a scroll event of the list takes it, so one left by an input
    // that scrolled nothing here would take the app's next scroll as the reader's.
    const markInput = () => { pendingInputRef.current = true; };
    // For wheel: require meaningful deltaY to filter out trackpad inertia.
    // Normalize deltaMode: 0=pixels, 1=lines (~16px), 2=pages (~800px)
    const handleWheel = (e: WheelEvent) => {
      // A pinch (ctrl + wheel) zooms; a wheel a handler took scrolls nothing.
      if (e.ctrlKey || e.defaultPrevented) return;
      const multiplier = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 800 : 1;
      const dy = e.deltaY * multiplier;
      if (Math.abs(dy) > 2 && scrollsContainer(container, e.target, dy < 0)) markInput();
    };
    const handleKey = (e: KeyboardEvent) => {
      const way = SCROLL_KEYS[e.key];
      if (!way || e.defaultPrevented) return;
      const target = e.target instanceof Element ? e.target : null;
      // Typing moves the caret, and Space presses the control it is on: neither scrolls the list.
      if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
      if (e.key === ' ' && target?.closest('button, summary, [role="button"]')) return;
      if (scrollsContainer(container, target, way === 'up' || (e.key === ' ' && e.shiftKey))) markInput();
    };
    // A touch is the reader's until the finger lifts (touchend). Some browsers (Samsung
    // Internet) cancel the touch when they take it over for a pan instead: the finger is
    // still on the list, and no touchend follows. A cancelled touch that moved the way the
    // list can go is such a pan — it stays the reader's until its scroll ends (the finger
    // lifted and the momentum stopped). Taken for the finger lifting, the rest of the drag
    // read as the layout's small moves and was put back on the bottom under the finger.
    let touchStartY = 0;
    let touchLastY = 0;
    let touchTarget: EventTarget | null = null;
    let panTakenOver = false;
    const handleTouchStart = (e: TouchEvent) => {
      userTouchActiveRef.current = true;
      panTakenOver = false;
      touchStartY = touchLastY = e.touches[0]?.clientY ?? 0;
      touchTarget = e.target;
    };
    const handleTouchMove = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (touch) touchLastY = touch.clientY;
    };
    const handleTouchEnd = () => {
      userTouchActiveRef.current = false;
      panTakenOver = false;
    };
    const handleTouchCancel = () => {
      // The finger moving down scrolls the list up.
      const dy = touchLastY - touchStartY;
      panTakenOver = Math.abs(dy) > TOUCH_PAN_SLOP && scrollsContainer(container, touchTarget, dy > 0);
      if (!panTakenOver) userTouchActiveRef.current = false;
    };
    // The main button marks while held — another one drags no scrollbar and selects no text.
    const handlePress = (e: PointerEvent) => {
      if (!(e.button > 0)) pressActiveRef.current = true;
    };
    // The autoscroll mark is the window's to end, as the autoscroll is: any press anywhere
    // ends one running — the bottom button, the header, the input box all sit outside the
    // list, and a mark they left up took the app's scrolls for the reader's (RU-03.2.1 v2
    // verify21 신규-자동스크롤표지잔류). A middle press in the list starts one, except on a
    // link (it opens the link instead).
    // Only where the browser starts one for this list does the press mark (RU-03.2.1 v2
    // verify22 #24, owner Q32 ⓑ): a mark left by a press that started none took the
    // layout's small moves for the reader's and let go of the bottom.
    const autoscrolls = browserMiddleAutoscrolls();
    const handleWindowPress = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const starts = autoscrolls && e.button === 1 && target !== null && container.contains(target)
        && !target.closest('a[href]') && autoscrollTakesContainer(container, target);
      autoscrollRef.current = starts ? { held: true, moved: false, x: e.clientX, y: e.clientY } : null;
    };
    // Held past the browser's dead zone, the press is a drag — its release ends the
    // autoscroll even when the list did not move (dragged down at the bottom).
    const handleMove = (e: PointerEvent) => {
      const autoscroll = autoscrollRef.current;
      if (!autoscroll?.held || autoscroll.moved) return;
      if (Math.abs(e.clientX - autoscroll.x) > AUTOSCROLL_DEAD_ZONE || Math.abs(e.clientY - autoscroll.y) > AUTOSCROLL_DEAD_ZONE) {
        autoscroll.moved = true;
      }
    };
    // The press is over at its release — or when it opened the context menu, which takes
    // the release away from the page.
    const handlePressEnd = () => { pressActiveRef.current = false; };
    const handleRelease = (e: PointerEvent) => {
      handlePressEnd();
      const autoscroll = autoscrollRef.current;
      if (!autoscroll) return;
      // Only the release of the middle press that started it, neither dragged nor scrolled,
      // leaves it running (sticky). Any other release ends it — a drag's, and that of the
      // press that ends a sticky one (Chromium keeps that press itself from the page).
      if (e.button === 1 && autoscroll.held && !autoscroll.moved) autoscroll.held = false;
      else autoscrollRef.current = null;
    };
    const endAutoscroll = () => { autoscrollRef.current = null; };
    // A wheel or key whose scroll ended without a scroll event reaching us is done too —
    // and so is a pan the browser took over from a touch.
    const handleScrollEnd = () => {
      pendingInputRef.current = false;
      if (panTakenOver) {
        panTakenOver = false;
        userTouchActiveRef.current = false;
      }
    };

    container.addEventListener('wheel', handleWheel, { passive: true });
    container.addEventListener('touchstart', handleTouchStart, { passive: true });
    container.addEventListener('touchmove', handleTouchMove, { passive: true });
    container.addEventListener('touchend', handleTouchEnd, { passive: true });
    container.addEventListener('touchcancel', handleTouchCancel, { passive: true });
    container.addEventListener('keydown', handleKey);
    container.addEventListener('pointerdown', handlePress);
    container.addEventListener('contextmenu', handlePressEnd);
    container.addEventListener('scrollend', handleScrollEnd);
    // The press may end outside the list.
    window.addEventListener('pointerdown', handleWindowPress, true);
    window.addEventListener('pointermove', handleMove, { capture: true, passive: true });
    window.addEventListener('pointerup', handleRelease, true);
    window.addEventListener('pointercancel', handlePressEnd, true);
    window.addEventListener('pointercancel', endAutoscroll, true);
    window.addEventListener('keydown', endAutoscroll, true);
    window.addEventListener('blur', endAutoscroll);
    return () => {
      container.removeEventListener('wheel', handleWheel);
      container.removeEventListener('touchstart', handleTouchStart);
      container.removeEventListener('touchmove', handleTouchMove);
      container.removeEventListener('touchend', handleTouchEnd);
      container.removeEventListener('touchcancel', handleTouchCancel);
      // A pan still held when the list goes leaves no touch behind.
      if (panTakenOver) userTouchActiveRef.current = false;
      container.removeEventListener('keydown', handleKey);
      container.removeEventListener('pointerdown', handlePress);
      container.removeEventListener('contextmenu', handlePressEnd);
      container.removeEventListener('scrollend', handleScrollEnd);
      window.removeEventListener('pointerdown', handleWindowPress, true);
      window.removeEventListener('pointermove', handleMove, true);
      window.removeEventListener('pointerup', handleRelease, true);
      window.removeEventListener('pointercancel', handlePressEnd, true);
      window.removeEventListener('pointercancel', endAutoscroll, true);
      window.removeEventListener('keydown', endAutoscroll, true);
      window.removeEventListener('blur', endAutoscroll);
      autoscrollRef.current = null;
    };
  }, [containerEl]);

  // No command outlives the list.
  useEffect(() => dropCommand, [dropCommand]);

  // Story 57.3: load start → remember the anchor row; load end (the same commit that
  // prepended the rows) → put that row back at its offset. A layout effect, so the
  // correction lands before paint (no one-frame jump).
  useLayoutEffect(() => {
    const was = wasLoadingMoreRef.current;
    wasLoadingMoreRef.current = isLoadingMore;
    if (isLoadingMore && !was) {
      loadAnchorRef.current = captureLoadAnchor();
      return;
    }
    if (!isLoadingMore && was) {
      const anchor = loadAnchorRef.current;
      loadAnchorRef.current = null;
      const container = containerRef.current;
      if (anchor && container && anchor.el.isConnected) {
        const delta = (anchor.el.getBoundingClientRect().top - container.getBoundingClientRect().top) - anchor.offset;
        if (delta !== 0) {
          startCommand('elsewhere', 'frame');
          container.scrollTop += delta;
        }
      }
      restoredAfterLoadRef.current = true;
    }
  }, [isLoadingMore, captureLoadAnchor, startCommand]);

  // Track last scrollTop to derive scroll direction. Updated on every scroll
  // event (even unjudged ones) so direction comparisons never use a stale value.
  const lastScrollTopRef = useRef(0);
  // Set while the history list sends the scroll event that makes its own copy of the
  // position read the real one (rereadListPosition). That event is the app's, sent from
  // inside a commit — nobody scrolled; whatever moved, the layout moved.
  const listRereadingRef = useRef(false);

  // Detect when user scrolls up
  const handleScroll = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;

    const { scrollTop, scrollHeight, clientHeight } = container;
    const prevScrollTop = lastScrollTopRef.current;
    lastScrollTopRef.current = scrollTop;

    // Story 57.3: the reader moved while older messages load — follow the row they now see.
    if (wasLoadingMoreRef.current) loadAnchorRef.current = captureLoadAnchor();

    // A scroll event right where the command last wrote is that write heard back — at once
    // (applyReadingAnchor tells the list) or a frame later from the browser — not the
    // reader's input, whatever mark is up (RU-03.2.1 v2 verify14 신규-남은입력표지).
    const wrote = commandRef.current?.wrote;
    const byList = listRereadingRef.current;
    const autoscroll = autoscrollRef.current;
    const byReader = !byList
      && (pressActiveRef.current || userTouchActiveRef.current || pendingInputRef.current || autoscroll !== null)
      && !(wrote !== undefined && Math.abs(scrollTop - wrote) < 1);
    if (byReader) {
      if (autoscroll) autoscroll.moved = true;
      // The reader's scroll: whatever the app was doing to the view gives way, unjudged.
      pendingInputRef.current = false;
      dropCommand();
      // …and the next toggle is not "toggled back without scrolling", even when the reader
      // comes back to exactly where the last hold left the view — the ends of the list
      // (Home, End, the bottom button) are such places (RU-03.2.1 v2 verify37 신규-A).
      lastReadingAnchorRef.current = null;
    } else if (commandRef.current) {
      // The command's own scroll (or the list settling under it): the command judges at its end.
      return;
    }

    const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
    const isNearBottom = distanceFromBottom < threshold;
    const movedUp = scrollTop < prevScrollTop;

    if (byReader) {
      // Upward movement by the reader is explicit intent to leave the bottom — honor
      // it immediately instead of waiting for the threshold distance. During
      // streaming, chunks arrive faster than a mobile drag can cover the
      // threshold, so a position-only check keeps snapping the user back down
      // before they ever "count" as scrolled up. The distance > 1 guard keeps
      // iOS rubber-band bounce at the bottom (scrollTop briefly decreasing while
      // still at the bottom edge) from being mistaken for an upward scroll.
      setPinned(!(movedUp && distanceFromBottom > 1) && isNearBottom);
      return;
    }

    // No input mark and no command: nobody asked for this scroll — or the list's own
    // re-read of the position (byList, any distance: it is sent mid-commit, while the live
    // reply has been taken out and the history rows that replace it are not sized yet, so
    // it reads a short list — measured 202px up, 140px from the bottom; RU-03.2.1 v2
    // verify19 #24). A small move up is the
    // layout's doing — the content under the view shrank (a notice at the bottom hiding
    // itself) and the browser clipped the position, a row re-measured, scroll anchoring —
    // not the reader's intent, so it does not let go of the bottom: the pinned state
    // stays, and a pinned view is put back on the bottom (as the resize watch would).
    // Turns nobody sent (a task-done notice, a chain item) were left below the view
    // when this took the 1px reader rule (RU-03.2.1 v2 verify19 #24). A far move up (a
    // find-in-page jump) still lets go; momentum after a drag that already let go stays
    // let go (the state does not change), it is not pulled back down.
    if (byList || (movedUp && isNearBottom)) {
      if (keepsBottom() && distanceFromBottom > 1) {
        writeBottom(container);
      }
      return;
    }
    setPinned(isNearBottom);
  }, [threshold, captureLoadAnchor, dropCommand, setPinned, keepsBottom, startCommand]);

  // The content signal the auto-scroll effect last ran on — it also runs when the pinned
  // state changes, which is no new output.
  const lastDepSignatureRef = useRef(depSignature);

  // Auto-scroll to the bottom on new content (skipped right after an older-messages load)
  useEffect(() => {
    // New output: the view follows it along the bottom, which moves the card the last hold
    // left — that is the app's new content, not the hide (RU-03.2.1 v2 verify42 신규-A).
    if (lastDepSignatureRef.current !== depSignature) {
      lastDepSignatureRef.current = depSignature;
      if (lastReadingAnchorRef.current) lastReadingAnchorRef.current.pinnedByHold = undefined;
    }
    const container = containerRef.current;
    if (!container) return;

    // A load just finished and its layout effect already restored the position.
    if (restoredAfterLoadRef.current) {
      restoredAfterLoadRef.current = false;
      return;
    }

    // Never fight an active touch gesture: writing scrollTop mid-drag aborts
    // the native gesture on mobile browsers and yanks the user back down.
    // Auto-scroll resumes on the next content update after the finger lifts.
    if (userTouchActiveRef.current) return;
    // The bottom hold follows the new content to the end itself.
    if (followHeldBottom()) return;
    // A command is taking the view elsewhere (a jump, the reading hold): its end judges.
    if (commandRef.current?.heading === 'elsewhere') return;

    // Normal auto-scroll behavior (for new messages at bottom)
    if (!isUserScrolledUp && !isLoadingMore) {
      // During streaming, use instant scroll to prevent race condition:
      // smooth animation can lag behind new content → handleScroll detects "not near bottom"
      // → isUserScrolledUp becomes true → auto-scroll permanently stops
      const useSmooth = smooth && !isInitialMountRef.current && !isStreaming;

      if (!useSmooth && container) {
        // Instant scroll: use scrollTop instead of scrollIntoView to prevent
        // mobile browsers from scrolling the entire page (pushing InputArea off-screen)
        writeBottom(container);
      } else if (container) {
        // Smooth scroll: use container.scrollTo instead of scrollIntoView to prevent
        // mobile browsers from scrolling ancestor containers / the entire page
        startCommand('bottom', 'smooth');
        container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
      }

      isInitialMountRef.current = false;
    }
  }, [depSignature, isUserScrolledUp, smooth, isLoadingMore, isStreaming, startCommand, followHeldBottom]);

  // Force scroll to bottom (for "new messages" button and ScrollContext)
  const scrollToBottom = useCallback((options?: { smooth?: boolean }) => {
    const container = containerRef.current;
    if (!container) return;

    if (options?.smooth ?? true) {
      startCommand('bottom', 'smooth');
      container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
    } else {
      writeBottom(container);
    }

    setPinned(true);
  }, [startCommand, writeBottom, setPinned]);

  // A smooth jump to an element keeps hold of the view until it reaches its target
  // (RU-03.2.3 v2 verify22 #24). Rows above the target taking their real height move it,
  // and the list's correction for that — an instant write — stopped the smooth scroll where
  // it was; the command then judged that stopping point (one inside the pin threshold pinned,
  // and the view was pulled to the bottom). So while it runs the list's size correction
  // stands aside, the target is measured again whenever the list places or re-measures rows
  // (reaimJump, from onLayoutChange) and when the scroll ends, and the jump is aimed again
  // until the view is there — its end judges from the target, or after JUMP_MAX_RETRIES
  // scroll ends that missed it. An instant jump is at its target at once, and the list's
  // correction keeps it there: it ends the next frame, as before.
  const jumpRef = useRef<{ cmd: ScrollCommand; reaim: () => void } | null>(null);
  const startJump = useCallback((
    container: HTMLElement,
    element: HTMLElement,
    id: string | null,
    options: { block?: 'center' | 'start' | 'end' | 'nearest'; smooth?: boolean },
  ) => {
    const block = options.block ?? 'center';
    if (!options.smooth) {
      // Its end judges the pinned state from where the jump lands (the bottom pins again).
      startCommand('elsewhere', 'frame');
      scrollElementIntoContainer(container, element, { block });
      return;
    }
    // 'nearest' picks its edge from where the target is now, and is kept to that edge for
    // the whole jump: measured again after aligning one edge, a target taller than the view
    // answers the other, and the jump went back and forth between them (RU-03.2.3 v2
    // verify23 신규-nearest왕복). null: already in view, nowhere to go.
    const edge = block === 'nearest' ? nearestEdge(container, element) : block;
    // The row may be mounted again as a new element; the id finds the one in the list now.
    const targetTop = () => {
      const el = (id ? findScrollTarget(container, id) : null) ?? (element.isConnected ? element : null);
      return el && edge ? containerScrollTarget(container, el, edge) : null;
    };
    const list = historyJumpRef?.current ?? null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retries = 0;
    let aimed = NaN;
    const cmd = startCommand('elsewhere', 'open', () => {
      if (jumpRef.current?.cmd === cmd) jumpRef.current = null;
      clearTimeout(timer);
      container.removeEventListener('scrollend', settle);
      list?.holdSizeCorrections(false);
    });
    const aim = (top: number) => {
      aimed = top;
      // 600ms: the end for browsers without `scrollend`.
      clearTimeout(timer);
      timer = setTimeout(settle, 600);
      container.scrollTo({ top, behavior: 'smooth' });
    };
    // The scroll ended: done if the view is at the target, else aimed again.
    function settle() {
      if (commandRef.current !== cmd) return;
      const top = targetTop();
      if (top === null || Math.abs(top - container.scrollTop) < 1 || retries >= JUMP_MAX_RETRIES) {
        endCommand(cmd);
        return;
      }
      retries++;
      aim(top);
    }
    const reaim = () => {
      if (commandRef.current !== cmd) return;
      const top = targetTop();
      if (top !== null && Math.abs(top - aimed) >= 1) aim(top);
    };
    const top = targetTop();
    if (top === null) {
      // 'nearest' and already in view: nowhere to go — judged from here.
      endCommand(cmd);
      return;
    }
    jumpRef.current = { cmd, reaim };
    list?.holdSizeCorrections(true);
    container.addEventListener('scrollend', settle);
    aim(top);
  }, [startCommand, endCommand, historyJumpRef]);

  const reaimJump = useCallback(() => { jumpRef.current?.reaim(); }, []);

  // Scroll to a specific element within the container (for ScrollContext).
  // Story 57.4: a string is an element id or a message id; a target that is loaded but
  // not mounted (virtualized out) is reached through the history list's index jump
  // first. Resolves to the element it scrolled to, or null when the target is not in
  // the loaded list — callers highlight the resolved element and treat null as "not
  // loaded" (57.3: ask for the earlier page).
  const scrollToElement = useCallback(async (
    elementOrId: HTMLElement | string,
    options: { block?: 'center' | 'start' | 'end' | 'nearest'; smooth?: boolean } = {},
  ): Promise<HTMLElement | null> => {
    const container = containerRef.current;
    if (!container) return null;

    let element = typeof elementOrId === 'string' ? findScrollTarget(container, elementOrId) : elementOrId;
    if (!element && typeof elementOrId === 'string') {
      const jump = historyJumpRef?.current;
      const index = jump ? jump.indexOf(elementOrId) : -1;
      if (!jump || index < 0) return null;
      // Heading for an element, not the bottom: the command holds the slot (the bottom
      // corrections stand aside) until the element mounts and its own scroll takes over.
      const indexJump = startCommand('elsewhere', 'open');
      jump.scrollToIndex(index, options.block === 'nearest' || !options.block ? 'auto' : options.block);
      element = await waitForElement(() => findScrollTarget(container, elementOrId));
      if (!element) {
        endCommand(indexJump);
        return null;
      }
    }
    if (!element) return null;
    startJump(container, element, typeof elementOrId === 'string' ? elementOrId : null, options);
    return element;
  }, [startCommand, endCommand, historyJumpRef, startJump]);

  // Adjust scroll by a delta amount (for position-preserving adjustments like ThinkingBlock toggle).
  // Story 57.4: while pinned to the bottom, the bottom IS the position being preserved —
  // stay there instead of holding the toggled row in place.
  const adjustScrollBy = useCallback((deltaY: number) => {
    const container = containerRef.current;
    if (!container || deltaY === 0) return;

    if (keepsBottom()) {
      writeBottom(container);
      return;
    }
    startCommand('elsewhere', 'frame');
    container.scrollTop += deltaY;
  }, [keepsBottom, startCommand]);

  // The bottom hold's end: one last write to the end, then the pinned state is judged from
  // where the view is — a hold that ended on "it headed for the bottom" pinned a view the
  // list had moved away meanwhile.
  const endBottomHold = useCallback((hold: ScrollCommand) => {
    if (commandRef.current !== hold) return;
    const container = containerRef.current;
    if (container) writeAndTell(container, hold, container.scrollHeight - container.clientHeight);
    endCommand(hold);
  }, [writeAndTell, endCommand]);

  // The card hold's end (its time, or the first layout pass past it): judged pinned, the
  // hold is what took the view to the bottom — recorded on the card as a fact, since the
  // bottom-keeping the pin wakes moves the card off where the hold left it (RU-03.2.1 v2
  // verify42 신규-A).
  const endCardHold = useCallback((hold: ScrollCommand) => {
    if (commandRef.current !== hold) return;
    const anchor = readingAnchorRef.current;
    endCommand(hold);
    if (anchor && isAtBottomRef.current && lastReadingAnchorRef.current === anchor) anchor.pinnedByHold = true;
  }, [endCommand]);

  // Hide-intermediate-steps toggle: rows appear or vanish all around the reader. Right
  // before the change the card the reader keeps their place by is picked
  // (holdReadingPosition — pickReadingAnchor says which); the change and the
  // re-measuring after it then move everything else, never that card. Pinned to the
  // bottom, the bottom is what stays — the end of the list is held instead of a card —
  // unless the last hold took the view there and nothing has moved since.
  // The hold is a command: it ends after READING_HOLD_MS (or at the first layout pass past
  // that) and judges the pinned state then; the reader's scroll or a new command ends it sooner.
  const holdReadingPosition = useCallback(() => {
    // A new toggle: the hold it starts (or the pinned state it keeps) replaces the last one's.
    if (readingAnchorRef.current || holdingBottomRef.current) dropCommand();
    const container = containerRef.current;
    const list = listRef?.current;
    if (!container || !list) {
      lastReadingAnchorRef.current = null;
      return;
    }
    const hiding = !hideIntermediateSteps;
    // Toggled back without scrolling in between: the same card again, so going there and
    // back ends where it began. A fresh pick would take whatever slid into view meanwhile.
    // "Without scrolling": the reader has not scrolled since (their scroll forgets the last
    // hold — handleScroll), and the card is where the last hold left it — not where it
    // asked, which an end of the list may have cut short (RU-03.2.1 v2 verify36 #42); the
    // place tells apart what the app moved meanwhile (new output followed along the bottom).
    // A hold whose end pinned the view needs no place: the bottom-keeping that pin woke
    // moves the card while nobody scrolled, and the fact is on the card (verify42 신규-A).
    const last = lastReadingAnchorRef.current;
    const lastEl = last ? findScrollTarget(container, last.id) : null;
    const unmoved = !!last && !!lastEl
      && (!!last.pinnedByHold || Math.abs(edgeOffset(container, lastEl, last.edge) - (last.landed ?? last.offset)) < 1)
      && !(hiding && lastEl.hasAttribute('data-intermediate-step'));
    // Pinned to the bottom, the bottom stays — unless the last hold is what took the view
    // there (its end judged the view pinned) and nobody has moved it elsewhere since: the
    // reader never went to the bottom. New output followed there clears that.
    // The bottom is held like a card (RU-03.2.1 v2 #43): left to the resize watch, its
    // write went untold to the list, whose corrections for the rows coming back — first
    // measured, in a list loaded from history — wrote from the old position and let go of
    // the bottom thousands of px up.
    if (isAtBottomRef.current && !unmoved) {
      lastReadingAnchorRef.current = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const hold = startCommand('elsewhere', 'open', () => {
        clearTimeout(timer);
        holdingBottomRef.current = false;
      });
      holdingBottomRef.current = true;
      timer = setTimeout(() => endBottomHold(hold), READING_HOLD_MS);
      readingHoldUntilRef.current = performance.now() + READING_HOLD_MS;
      return;
    }
    // Back from a steps-only collapse, the held card's place was made up: return to the
    // step card the reader had in view instead (RU-03.2.1 v2 #42). Held from then on, it is
    // a step — the next hide picks afresh and collapses to the same place again.
    const reused = unmoved ? (hiding ? last : last?.back ?? last) : null;
    const anchor = reused
      ? { ...reused, landed: undefined, pinnedByHold: undefined }
      : pickReadingAnchor(container, list, hiding, historyJumpRef?.current ?? null);
    lastReadingAnchorRef.current = anchor;
    if (!anchor) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hold = startCommand('elsewhere', 'open', () => {
      clearTimeout(timer);
      readingAnchorRef.current = null;
    });
    timer = setTimeout(() => endCardHold(hold), READING_HOLD_MS);
    readingAnchorRef.current = anchor;
    readingHoldUntilRef.current = performance.now() + READING_HOLD_MS;
  }, [listRef, hideIntermediateSteps, historyJumpRef, dropCommand, startCommand, endBottomHold, endCardHold]);

  // Put the held card (or the held end) back where the reader had it. Runs when the toggle
  // commits and again whenever the list places or re-measures its rows (onLayoutChange) —
  // rows get their real height a frame or two later and would otherwise push the card away.
  // Each write is told to the list at once (writeAndTell).
  const applyReadingAnchor = useCallback(() => {
    const anchor = readingAnchorRef.current;
    const container = containerRef.current;
    const hold = commandRef.current;
    if (!container || !hold || tellingListRef.current) return;
    if (holdingBottomRef.current) {
      if (performance.now() > readingHoldUntilRef.current) endBottomHold(hold);
      else writeAndTell(container, hold, container.scrollHeight - container.clientHeight);
      return;
    }
    if (!anchor) return;
    if (performance.now() > readingHoldUntilRef.current) {
      endCardHold(hold);
      return;
    }
    // Where the held edge is in the scroll content.
    let at: number;
    const el = findScrollTarget(container, anchor.id);
    if (el) {
      at = container.scrollTop + edgeOffset(container, el, anchor.edge);
    } else {
      // Moved out of the mounted range by the change: place it from the list's layout;
      // the pass after it mounts makes that exact.
      const span = historyJumpRef?.current?.spanOf(anchor.id);
      if (!span) return;
      at = anchor.edge === 'bottom' ? span.end : span.start;
    }
    const target = Math.max(0, Math.min(at - anchor.offset, container.scrollHeight - container.clientHeight));
    writeAndTell(container, hold, target);
    // Cut short by an end of the list, the card is not where the hold asked: toggling back
    // without scrolling is judged against where it is (RU-03.2.1 v2 verify36 #42).
    anchor.landed = at - container.scrollTop;
  }, [endCardHold, endBottomHold, writeAndTell, historyJumpRef]);

  // The history list's virtualizer keeps its own copy of the scroll position, updated from
  // scroll events; when that copy is past the reachable end the list sends one to have it
  // read the real position. Sent through here, the pinned-state judgment knows it for the
  // app's event (handleScroll's byList).
  const rereadListPosition = useCallback(() => {
    const container = containerRef.current;
    if (!container || listRereadingRef.current) return;
    listRereadingRef.current = true;
    try {
      container.dispatchEvent(new Event('scroll'));
    } finally {
      listRereadingRef.current = false;
    }
  }, []);

  useLayoutEffect(() => {
    applyReadingAnchor();
  }, [hideIntermediateSteps, applyReadingAnchor]);

  // Keep scroll at bottom when the container height changes (e.g., textarea grows
  // from multiline input, keyboard opens/closes). Without this, the container's
  // clientHeight shrinks but scrollTop stays unchanged, hiding bottom content.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const observer = new ResizeObserver(() => {
      if (followHeldBottom()) return;
      // Skip while the user is touch-dragging: mobile URL bar collapse/expand
      // resizes the container mid-gesture, and snapping here would abort it.
      if (keepsBottom() && containerRef.current) {
        writeBottom(containerRef.current);
      }
    });

    observer.observe(container);
    return () => observer.disconnect();
  }, [keepsBottom, startCommand, followHeldBottom, containerEl]);

  // Story 57.4: keep the bottom while pinned when the CONTENT changes height without a
  // content signal — virtualized rows replacing their estimated height with the measured
  // one, late-rendering markdown/code blocks. Not while a command runs (a smooth scroll is
  // already headed for the bottom), and never mid-touch.
  useEffect(() => {
    const content = containerRef.current?.firstElementChild;
    if (!content) return;

    const observer = new ResizeObserver(() => {
      const container = containerRef.current;
      if (followHeldBottom()) return;
      if (!container || !keepsBottom() || commandRef.current) return;
      if (container.scrollHeight - container.scrollTop - container.clientHeight <= 1) return;
      writeBottom(container);
    });

    observer.observe(content);
    return () => observer.disconnect();
  }, [keepsBottom, startCommand, followHeldBottom, containerEl]);

  // Handle mobile keyboard show/hide (visualViewport resize)
  // When keyboard opens/closes and user is near bottom, scroll to bottom.
  // Debounced to ignore rapid resize events from textarea adjustHeight (layout reflow).
  useEffect(() => {
    if (!window.visualViewport) {
      debugLogger.info('visualViewport not supported');
      return;
    }

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const handleViewportResize = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        const container = containerRef.current;
        if (!container) return;

        // Use the pre-resize "at bottom" state from the ref.
        // We can't recalculate isNearBottom here because the container has already
        // resized (keyboard opened → clientHeight shrunk → distanceFromBottom
        // jumped by keyboard height, exceeding threshold even though user was at bottom).
        // Skip while the user is touch-dragging: URL bar show/hide fires this
        // during scroll gestures, and snapping would abort the gesture.
        if (followHeldBottom()) return;
        if (keepsBottom()) {
          writeBottom(container);
          setPinned(true);
        }
      }, 100);
    };

    const vv = window.visualViewport;
    vv.addEventListener('resize', handleViewportResize);
    return () => {
      vv.removeEventListener('resize', handleViewportResize);
      if (debounceTimer) clearTimeout(debounceTimer);
    };
  }, [keepsBottom, startCommand, setPinned, followHeldBottom]);

  // On mobile sleep/wake the browser suspends JS. When the page becomes visible again,
  // the scroll position can land mid-content (the container resized or content reflowed
  // while suspended). Back to the bottom — when the reader was at the bottom, like every
  // other correction here; one reading further up keeps their place (RU-03.2.1 v2 #6).
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      const container = containerRef.current;
      if (followHeldBottom()) return;
      if (!container || !keepsBottom()) return;
      writeBottom(container);
      setPinned(true);
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [keepsBottom, startCommand, setPinned, followHeldBottom]);

  return {
    containerRef,
    bottomRef,
    isUserScrolledUp,
    scrollToBottom,
    scrollToElement,
    adjustScrollBy,
    holdReadingPosition,
    applyReadingAnchor,
    reaimJump,
    rereadListPosition,
    handleScroll,
  };
}

/**
 * A card the reader is looking at is mostly in view (this share of it) or fills this
 * share of the view — not a sliver at an edge.
 */
const READING_CARD_SHARE = 0.75;
const READING_VIEW_SHARE = 0.25;
/** How long the reading anchor is held while the list settles after the hide toggle. */
const READING_HOLD_MS = 1000;
/** How many more times a smooth jump is aimed when its scroll ended short of the target. */
const JUMP_MAX_RETRIES = 2;

interface ReadingAnchor {
  /** Message id of the held row. */
  id: string;
  /** The edge held in place. The bottom keeps the message itself still when its own thinking goes or comes back above it. */
  edge: 'top' | 'bottom';
  /** Where that edge sits, in px from the top of the scroll view. */
  offset: number;
  /**
   * Where the hold actually left that edge (applyReadingAnchor). The same as `offset`
   * unless the list ended before it: the view cannot go above the top nor below the end.
   */
  landed?: number;
  /**
   * The hold ended judging the view pinned to the bottom: the hold took the view there, not
   * the reader. Kept while only the bottom-keeping corrections move the view (following
   * the bottom the pin woke, the resize watches, the keyboard) — those move the card off
   * `landed` without the reader going anywhere (RU-03.2.1 v2 verify42 신규-A). New output,
   * a command headed elsewhere and the view letting go of the bottom (verify43 신규-A) clear
   * it; the reader's scroll forgets the whole hold.
   */
  pinnedByHold?: boolean;
  /**
   * Hiding with nothing but steps in view: `offset` is a made-up place (mid-view), not
   * where the row was. This is the step card the reader saw the most of, at its real
   * place — what toggling back without scrolling returns to.
   */
  back?: ReadingAnchor;
}

/** What the app is doing to the view (useAutoScroll's command slot). */
interface ScrollCommand {
  /** The bottom: its end pins. Elsewhere: its end judges the pinned state from where the view landed. */
  heading: 'bottom' | 'elsewhere';
  /** Drops the command's end listeners and timers. */
  dispose: () => void;
  /** Where the command's last write left the view (the reading hold, which writes again and again). */
  wrote?: number;
}

/** How far (px, each axis) a held middle press moves before the browser takes it for a drag
 *  — Chromium's no-autoscroll radius: inside it the release leaves the autoscroll running. */
const AUTOSCROLL_DEAD_ZONE = 15;

/** How far (px) a touch moves before a cancel of it is a pan the browser took over, not a
 *  long press (a menu, a selection) that ended it. */
const TOUCH_PAN_SLOP = 10;

/** The keys that scroll the view the focus is in, and which way. */
const SCROLL_KEYS: Record<string, 'up' | 'down' | undefined> = {
  ArrowUp: 'up', PageUp: 'up', Home: 'up', ArrowDown: 'down', PageDown: 'down', End: 'down', ' ': 'down',
};

/**
 * Whether a wheel or key from `target` scrolls `container` (`up` or down): the browser
 * scrolls the innermost element that can still go that way — a scrollable element inside
 * the list (an open thinking block, a task's output) takes it first, and one that keeps
 * its overscroll passes nothing on; at its end in that direction the list moves nowhere.
 */
function scrollsContainer(container: HTMLElement, target: EventTarget | null, up: boolean): boolean {
  const canGo = (el: Element) => (up ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1);
  for (let el = target instanceof Element ? target : null; el && el !== container; el = el.parentElement) {
    if (el.scrollHeight <= el.clientHeight) continue;
    const style = getComputedStyle(el);
    if (!/auto|scroll|overlay/.test(style.overflowY)) continue;
    if (canGo(el)) return false;
    if (style.overscrollBehaviorY && style.overscrollBehaviorY !== 'auto') return false;
  }
  return canGo(container);
}

/**
 * Whether this browser starts an autoscroll on a middle press: Chromium-based browsers and
 * Firefox on Windows, by default (owner Q32 ⓑ). macOS has none, and Linux browsers paste on a
 * middle press instead. Only a reader who changed the browser's setting is misjudged.
 */
function browserMiddleAutoscrolls(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  return /Windows/.test(ua) && /Chrome\/|Chromium\/|Firefox\//.test(ua);
}

/**
 * Whether a middle press on `target` autoscrolls `container`: the browser takes the nearest
 * box that scrolls — a scrollable box inside the list (an open thinking block, a task's
 * output) takes it instead — and a list with nothing to scroll starts none.
 */
function autoscrollTakesContainer(container: HTMLElement, target: Element): boolean {
  for (let el: Element | null = target; el && el !== container; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight && /auto|scroll|overlay/.test(getComputedStyle(el).overflowY)) return false;
  }
  return container.scrollHeight > container.clientHeight;
}

/** Where `edge` of `el` sits, in px from the top of the scroll view. */
function edgeOffset(container: HTMLElement, el: HTMLElement, edge: ReadingAnchor['edge']): number {
  const rect = el.getBoundingClientRect();
  return (edge === 'bottom' ? rect.bottom : rect.top) - container.getBoundingClientRect().top;
}

/**
 * The row the reader keeps their place by across the hide toggle: the last row that
 * stays and is mostly in view (or fills a good part of it) — a chat reads toward the
 * bottom, and pinned to the bottom the bottom stays too. A card only peeking in at an
 * edge does not count: holding a sliver while everything else moves reads as a jump.
 * Failing that, the staying row we see the most of; with nothing but steps in view
 * (about to hide them), the place they collapse to goes mid-view — the row before them
 * ends there — and the step card seen the most is kept as the place to come back to.
 */
function pickReadingAnchor(container: HTMLElement, list: HTMLElement, hiding: boolean, jump: HistoryListJump | null): ReadingAnchor | null {
  const viewTop = container.getBoundingClientRect().top;
  const viewHeight = container.clientHeight;
  let last: DOMRect | null = null;
  let lastId = '';
  let most: { rect: DOMRect; id: string; visible: number } | null = null;
  let firstStepId: string | null = null;
  let mostStep: { rect: DOMRect; id: string; visible: number } | null = null;
  for (const el of Array.from(list.querySelectorAll<HTMLElement>('[data-message-id]'))) {
    const id = el.dataset.messageId ?? '';
    const rect = el.getBoundingClientRect();
    const visible = Math.min(rect.bottom - viewTop, viewHeight) - Math.max(rect.top - viewTop, 0);
    if (visible <= 0) continue;
    if (hiding && el.hasAttribute('data-intermediate-step')) {
      firstStepId ??= id;
      if (!mostStep || visible > mostStep.visible) mostStep = { rect, id, visible };
      continue;
    }
    if (visible >= Math.min(rect.height * READING_CARD_SHARE, viewHeight * READING_VIEW_SHARE) - 1) {
      last = rect;
      lastId = id;
    }
    if (!most || visible >= most.visible) most = { rect, id, visible };
  }
  if (last) return { id: lastId, edge: 'bottom', offset: last.bottom - viewTop };
  if (most) return { id: most.id, edge: 'bottom', offset: most.rect.bottom - viewTop };
  const kept = firstStepId ? jump?.nearestKept(firstStepId) : null;
  if (!kept) return null;
  const back: ReadingAnchor | undefined = mostStep
    ? { id: mostStep.id, edge: 'top', offset: mostStep.rect.top - viewTop }
    : undefined;
  return { id: kept.id, edge: kept.before ? 'bottom' : 'top', offset: viewHeight / 2, back };
}

/**
 * Story 57.4: an id names an element (`tool-<toolId>`) or a message (`data-message-id`).
 * The document lookup keeps element ids working as before; message ids are matched
 * inside the scroll container.
 */
function findScrollTarget(container: HTMLElement, id: string): HTMLElement | null {
  const byId = document.getElementById(id);
  if (byId) return byId;
  for (const el of Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]'))) {
    if (el.dataset.messageId === id) return el;
  }
  return null;
}

/** Poll a few frames for an element the virtualized list is about to mount. */
function waitForElement(find: () => HTMLElement | null, maxFrames = 30): Promise<HTMLElement | null> {
  return new Promise((resolve) => {
    let frames = 0;
    const tick = () => {
      const el = find();
      if (el || frames++ >= maxFrames) { resolve(el); return; }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/** Imperative handle exposed to parent components via ref */
export interface MessageAreaHandle {
  /** Resolves to the element scrolled to, or null when the target is not in the loaded list (Story 57.4). */
  scrollToElement: (
    elementOrId: HTMLElement | string,
    options?: { block?: 'center' | 'start' | 'end' | 'nearest'; smooth?: boolean },
  ) => Promise<HTMLElement | null>;
  scrollToBottom: (options?: { smooth?: boolean }) => void;
  adjustScrollBy: (deltaY: number) => void;
  /** Call right before toggling hideIntermediateSteps: keeps the row the reader is looking at in place. */
  holdReadingPosition: () => void;
}

/**
 * Build a stable, value-comparable signature of everything that should trigger an auto-scroll,
 * returned as a STRING (compared by value). The auto-scroll effect keys off this so it fires only
 * when scroll-relevant content actually changes — never on a cosmetic re-render. In CLI mode the
 * spinner frame, the 1-second elapsed clock, and the "↓ N tokens" counter re-render MessageArea
 * several times a second; none of those are inputs here, so they no longer move the scroll
 * position. (The previous dependency was a fresh ARRAY every render, so the effect ran — and
 * snapped a scrolled-up reader back to the bottom — on every spinner tick.) Streaming text uses
 * total LENGTH (grows as it streams) instead of the joined string, and tool *statuses* are
 * included so a pending→done transition, which appends result content, still scrolls.
 *
 * Story 57.3: an array dependency contributes its TAIL (the last element's id), not its
 * length — earlier history pages are prepended, and a prepend must not read as "new content
 * at the bottom" and drag the reader down. Appends change the tail, so they still scroll.
 */
export function computeScrollSignature(
  scrollDependencies: unknown[],
  streamingSegments: StreamingSegment[],
): string {
  const streamingTextLength = streamingSegments
    .filter(isTextSegment)
    .reduce((acc, s) => acc + s.content.length, 0);
  const thinkingContentLength = streamingSegments
    .filter(isThinkingSegment)
    .reduce((acc, s) => acc + s.content.length, 0);
  const toolStatuses = streamingSegments
    .filter(isToolSegment)
    .map((s) => s.status)
    .join(',');
  const depPart = scrollDependencies
    .map((d) => (Array.isArray(d) ? arrayTail(d) : d == null ? '' : typeof d === 'object' ? '·' : String(d)))
    .join(',');
  return [depPart, streamingTextLength, streamingSegments.length, thinkingContentLength, toolStatuses].join('|');
}

/** Identity of an array's last element: its `id` when it has one, else the length. */
function arrayTail(arr: unknown[]): string {
  if (arr.length === 0) return '∅';
  const last = arr[arr.length - 1] as { id?: unknown } | null;
  return last && typeof last === 'object' && last.id != null ? `#${String(last.id)}` : String(arr.length);
}

export const MessageArea = forwardRef<MessageAreaHandle, MessageAreaProps>(function MessageArea({
  children,
  scrollDependencies = [],
  emptyState,
  autoScrollOptions,
  streamingSegments: streamingSegmentsProp,
  isStreaming = false,
  compactionPhase = null,
  isForking = false,
  isLoadingMore = false,
  hasEarlierMessages = false,
  onLoadEarlier,
  openCodexQuestions,
  hideIntermediateSteps = false,
  lastAssistantText,
  floatingAction,
}, ref) {
  const { t } = useTranslation('chat');
  // Card text is the server's sentence — joined like the app's own Korean (RU-13.2 v2 verify23 #29).
  const serverText = (text: string) => joinServerSentence(text, i18n.language);
  const { scrolling, onScroll: noteScrollActivity } = useScrollActivity();
  const storeSegments = useChatStore((s) => s.streamingSegments);
  const streamingSegments = streamingSegmentsProp ?? storeSegments;
  // Value-comparable content signature (see computeScrollSignature) so auto-scroll fires only on
  // genuine content change — never on a cosmetic CLI spinner / elapsed-clock / token-counter tick.
  const scrollSignature = computeScrollSignature(scrollDependencies, streamingSegments);
  const historyListRef = useRef<HTMLDivElement>(null);
  // Story 57.4: the virtualized history list registers its index jump here.
  const historyJumpRef = useRef<HistoryListJump | null>(null);

  // The container also as state, so the history list (and the auto-scroll hook's
  // resize observers) pick it up once it exists.
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);

  const { containerRef, bottomRef, isUserScrolledUp, scrollToBottom, scrollToElement, adjustScrollBy, holdReadingPosition, applyReadingAnchor, reaimJump, rereadListPosition, handleScroll } =
    useAutoScroll(scrollSignature, { ...autoScrollOptions, isLoadingMore, isStreaming, hideIntermediateSteps }, historyListRef, historyJumpRef, scrollElement);

  const setContainer = useCallback((el: HTMLDivElement | null) => {
    (containerRef as MutableRefObject<HTMLDivElement | null>).current = el;
    setScrollElement(el);
  }, [containerRef]);
  const historyListContextValue = useMemo<HistoryListContextValue>(() => ({
    scrollElement,
    registerJump: (jump) => { historyJumpRef.current = jump; },
    // The rows moved: the reading hold puts its card back, a smooth jump re-aims at its target.
    onLayoutChange: () => { applyReadingAnchor(); reaimJump(); },
    rereadPosition: rereadListPosition,
  }), [scrollElement, applyReadingAnchor, reaimJump, rereadListPosition]);

  // Story 57.3: reaching the top asks for the earlier page — once per request (the
  // store shares an in-flight one). Read through a ref so the scroll handler stays stable.
  const loadEarlierRef = useRef({ hasEarlierMessages, isLoadingMore, onLoadEarlier });
  loadEarlierRef.current = { hasEarlierMessages, isLoadingMore, onLoadEarlier };
  const handleContainerScroll = useCallback(() => {
    handleScroll();
    noteScrollActivity();
    const container = containerRef.current;
    const { hasEarlierMessages: hasEarlier, isLoadingMore: loading, onLoadEarlier: load } = loadEarlierRef.current;
    if (container && hasEarlier && !loading && load && container.scrollTop <= LOAD_EARLIER_THRESHOLD) load();
  }, [handleScroll, containerRef, noteScrollActivity]);

  // Story 57.3: a window shorter than the viewport cannot be scrolled to the top,
  // so it keeps asking until the content fills the view or nothing earlier is left.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !hasEarlierMessages || isLoadingMore || !onLoadEarlier) return;
    if (container.scrollHeight - container.clientHeight <= LOAD_EARLIER_THRESHOLD) onLoadEarlier();
  }, [hasEarlierMessages, isLoadingMore, onLoadEarlier, containerRef]);

  // Expose scroll functions to parent via ref
  useImperativeHandle(ref, () => ({
    scrollToElement,
    scrollToBottom,
    adjustScrollBy,
    holdReadingPosition,
  }), [scrollToElement, scrollToBottom, adjustScrollBy, holdReadingPosition]);

  // Provide scroll functions to children via context
  const scrollContextValue = useMemo(() => ({
    scrollToElement,
    scrollToBottom,
    adjustScrollBy,
  }), [scrollToElement, scrollToBottom, adjustScrollBy]);

  // Detect buffer replay restoration (stream:status received but buffer not yet processed)
  const streamingMessageId = useChatStore((s) => s.streamingMessageId);
  const isRestoringStream = isStreaming && streamingMessageId === 'restoring';

  // Story 32.7: transient CLI generation progress ("↓ N tokens · Ns"). Additive next
  // to the streaming indicators below — null in SDK mode (real token streaming), so the
  // indicators keep their existing text unchanged. Its presence is the CLI-mode signal
  // (the SDK engine never emits it) and also switches the spinner to the sparkle variant.
  const generationProgress = useChatStore((s) => s.generationProgress);

  // Story 36.2: CLI pre-generation phase (launching/submitting/waiting); null in SDK mode
  // and once the first block arrives. Drives the waiting-indicator label + sparkle spinner
  // so the ~3s boot/inject window reads as "working" instead of a frozen spinner.
  const cliPhase = useChatStore((s) => s.cliPhase);

  // The answer is done and the turn only stays open for background tasks — the main line
  // writes nothing meanwhile, so the wait card below speaks for this stretch, not the
  // "generating" line (RU-03.2.1 v2 #39). The server lowers the flag the moment a
  // follow-up starts writing, which brings the line back.
  const backgroundWaiting = useChatStore((s) => s.backgroundWaiting);

  // Card entrance animation (Advanced toggle, default ON): streaming cards bubble in
  // (fade + slide up) one by one as they mount, instead of popping in all at once.
  // Applies to BOTH engines, streaming segments only — history/reload is left static.
  const cardEntranceAnimation = usePreferencesStore((s) => s.preferences.cardEntranceAnimation ?? true);

  // Replayed task list over history + this turn, so a task created in an earlier
  // turn still carries its subject when updated here.
  const taskChecklistSnapshots = useTaskChecklistSnapshots(streamingSegments);

  // Elapsed seconds SCRAPED from claude's spinner (generationProgress.elapsedSeconds) — the user opted
  // for the parsed value over a client-side wall-clock so the counter matches the claude/mirror screen
  // exactly. Accepted trade-off: the scraped value freezes when the token count stalls and reads 0 on
  // counter-only frames, so the clock can hitch instead of ticking smoothly. CLI-style format: "Ns" under
  // a minute, "Nm Ns" otherwise (700s → "11m 40s"). See formatElapsed.
  const elapsedClock = formatElapsed(generationProgress?.elapsedSeconds ?? 0);
  // Story 37.11: while claude's spinner reports the THINKING phase, the LEFT indicator label reads
  // "Thinking" (vs "Generating response") — see `thinkingActive` below. The RIGHT counter is ALWAYS the
  // plain token/elapsed readout, so "Thinking" isn't duplicated on both sides (the user's report). The
  // reasoning content itself streams separately as a provisional `∴` card when it lands.
  const thinkingActive = generationProgress?.thinking === true;
  const generationProgressLabel = generationProgress
    // Story 37.2 fallback: before claude paints the first "↓ N tokens" counter only the elapsed clock
    // exists (tokens 0). Show the time alone instead of "↓ 0 토큰", which reads as a stalled counter.
    ? (generationProgress.tokens > 0
        ? t('streaming.generationProgress', { tokens: formatTokensK(generationProgress.tokens), time: elapsedClock })
        : elapsedClock)
    : null;

  // Story 36.2: localized phase label, shown in the waiting indicator before the first block.
  const cliPhaseLabel = cliPhase ? t(`streaming.cliPhase.${cliPhase}`) : null;

  // CLI sparkle spinner + the "생성 중…" dots share ONE timer so they advance together. Gated on
  // CLI mode (project override > global pref > sdk) and isStreaming — NOT on a progress/phase
  // signal having arrived — so the sparkle shows from the very first frame instead of flashing the
  // SDK wave dots at send time or across the phase→generation gap. The 100ms tick is held for 2
  // ticks per glyph (≈200ms, half speed), and the dot count cycles 1 → 2 → 3 once per full spin of
  // the star (one turn of SPARKLE_FRAMES). frame is handed to StreamingIndicator so the two never
  // drift. (SDK mode keeps the static i18n label + its own CSS wave dots.)
  const engineModeOverride = useChatStore((s) => s.projectSettings?.engineModeOverride);
  const globalEngineMode = usePreferencesStore((s) => s.preferences.engineMode);
  // ISSUE-132: same resolver the server spawns from — while CLI mode is blocked this
  // reads a stored 'cli' back as 'sdk', so the UI never claims an engine the turn is not on.
  const isCliMode = resolveEngineMode(engineModeOverride, globalEngineMode) === 'cli';
  const sparkleActive = isStreaming && isCliMode;
  const [spinnerTick, setSpinnerTick] = useState(0);
  useEffect(() => {
    if (!sparkleActive) {
      setSpinnerTick(0);
      return;
    }
    const id = setInterval(() => setSpinnerTick((tk) => tk + 1), 100);
    return () => clearInterval(id);
  }, [sparkleActive]);
  const spinnerFrame = Math.floor(spinnerTick / 2);
  const dotCount = Math.floor(((spinnerFrame % SPARKLE_FRAMES.length) * 3) / SPARKLE_FRAMES.length) + 1;

  // Show compaction hint when waiting too long with high context usage
  const isWaitingWithNoContent = isStreaming && compactionPhase === null && !isRestoringStream && streamingSegments.length === 0;
  // Followed, not read once: usage often lands after the wait began (session entry),
  // and the hint never came then (RU-03.2.1 v2 #16).
  const contextNearlyFull = useChatStore((s) =>
    !!s.contextUsage && s.contextUsage.contextWindow > 0
      && getContextRingPercent(s.contextUsage, s.currentSessionProvider) >= 95);
  const [showCompactionHint, setShowCompactionHint] = useState(false);
  // When this wait began — the hint comes 10s into the wait, whenever usage arrived.
  const waitStartedAtRef = useRef(0);
  useEffect(() => {
    if (isWaitingWithNoContent) waitStartedAtRef.current = Date.now();
  }, [isWaitingWithNoContent]);
  useEffect(() => {
    if (!isWaitingWithNoContent) {
      setShowCompactionHint(false);
      return;
    }
    if (!contextNearlyFull) return;
    const timer = setTimeout(() => setShowCompactionHint(true), Math.max(0, 10000 - (Date.now() - waitStartedAtRef.current)));
    return () => clearTimeout(timer);
  }, [isWaitingWithNoContent, contextNearlyFull]);

  // Render streaming segments during active streaming or while awaiting confirmation (abort)
  const shouldRenderSegments = isStreaming || streamingSegments.length > 0;

  const hasChildren = Array.isArray(children)
    ? children.length > 0
    : children !== null && children !== undefined;
  const hasContent = hasChildren || streamingSegments.length > 0;

  // Persisted result-error card (shared by the normal list and the empty state).
  // Story 44.4: a pre-block error on an UNBORN session (e.g. chat:send rejected
  // before any user:message broadcast) leaves messages empty — without this the
  // empty-state early return below would silently swallow the only error surface.
  // `above`: the text of the bubble the card sits right under (none in the empty state). A
  // body that only repeats it is left out — the title says it failed, the bubble says why.
  const renderLastResultError = (above?: string) => {
    const err = useChatStore.getState().lastResultError;
    if (isStreaming || !err) return null;
    const errorLabel = err.subtype.replace(/^error_/, '').replace(/_/g, ' ');
    const body = err.result && err.result.trim() !== above?.trim() ? err.result : undefined;
    return (
      <div className="flex min-w-0 justify-start" data-testid="last-result-error">
        <div className="max-w-[90%] bg-red-50 dark:bg-red-900/20 rounded-lg p-4 border border-red-200 dark:border-red-800">
          <div className="flex items-center gap-2">
            <XOctagon className="w-5 h-5 text-red-500" aria-hidden="true" />
            <span className="text-sm font-bold text-red-700 dark:text-red-400">
              {errorLabel === 'error' ? t('message.errorGeneric') : t('message.error', { label: errorLabel })}
            </span>
          </div>
          {body && (
            <p className="mt-2 text-sm text-red-600 dark:text-red-400">{serverText(body)}</p>
          )}
          {err.errors && err.errors.length > 0 && (
            <ul className="mt-2 space-y-1 text-xs text-red-500">
              {err.errors.map((e, i) => (
                <li key={i}>{serverText(e)}</li>
              ))}
            </ul>
          )}
          {err.codexWriterLock && <CodexWriterLockActions info={err.codexWriterLock} />}
          <div className="mt-2 flex gap-4 text-xs text-gray-500 dark:text-gray-300">
            {err.totalCostUSD != null && <span>{t('message.cost', { amount: err.totalCostUSD.toFixed(4) })}</span>}
            {err.numTurns != null && <span>{t('message.turns', { count: err.numTurns })}</span>}
          </div>
          {/* Story 50.4: the same turn's card in its persisted (post-stream) lifetime.
              The banner's own freshness judgment (future fireAt) keeps a stale
              re-render bannerless — see AutoResumeBanner. 'error_api_overloaded'
              (529 family) rides the same strip: its death books a 5-min retry. */}
          {(err.subtype === 'error_api_rate_limit' || err.subtype === 'error_api_overloaded') && <AutoResumeBanner />}
        </div>
      </div>
    );
  };

  // BS-47: the bottom-right button group ("scroll to bottom" over the floating
  // action) sits at the right edge of the conversation column (.content-container),
  // so it follows Narrow/Wide; the layer itself lets clicks through.
  const renderFloatingStack = (scrollButton: ReactNode) => (scrollButton || floatingAction) ? (
    <div className="pointer-events-none absolute inset-0">
      <div className="content-container relative h-full">
        <div
          className={`absolute bottom-4 right-4 flex flex-col items-center gap-2 transition-opacity duration-200 ${scrolling ? 'opacity-40' : ''}`}
          data-testid="floating-stack"
        >
          {scrollButton}
          {floatingAction}
        </div>
      </div>
    </div>
  ) : null;

  // Show empty state if no children and no streaming.
  // No items-center/justify-center here: the content centers itself with
  // m-auto, which degrades to top-aligned scrolling (instead of clipping)
  // when the content is taller than the viewport on small screens.
  if (!hasContent && emptyState) {
    const emptyStateError = renderLastResultError();
    const emptySection = (
      <section
        role="log"
        aria-label={t('messageArea.ariaLabel')}
        aria-live="polite"
        data-testid="message-area"
        className={`flex-1 flex overflow-y-auto bg-white dark:bg-surface-page ${floatingAction ? FLOATING_STACK_SPACE_CLASS : ''}`}
      >
        {emptyStateError ? (
          // Error present: column-wrap so the card lands under the welcome
          // content. The error-free path below stays byte-identical.
          <div className="m-auto w-full">
            {emptyState}
            <div className="mx-auto mt-4 flex max-w-3xl justify-center px-4 pb-8">
              {emptyStateError}
            </div>
          </div>
        ) : (
          emptyState
        )}
      </section>
    );
    if (!floatingAction) return emptySection;
    return (
      <div className="relative flex-1 flex min-h-0">
        {emptySection}
        {renderFloatingStack(null)}
      </div>
    );
  }

  // Hide segments after a pending permission/interactive to prevent content
  // from appearing below unanswered approval buttons (parallel tool execution).
  // A Codex async question does not block (Codex keeps working) — it is pinned
  // at the bottom instead, below whatever arrives after it.
  const blockIdx = streamingSegments.findIndex((seg) =>
    (seg.type === 'tool' && seg.permissionStatus === 'waiting') ||
    (seg.type === 'interactive' && seg.status === 'waiting' && !isCodexQuestionSegment(seg))
  );
  const visibleSegments = blockIdx === -1 ? streamingSegments : streamingSegments.slice(0, blockIdx + 1);
  // The engine is stopped on the person's answer — nothing is being generated meanwhile
  // (RU-03.2.1 v2 #15: the "generating" indicator kept spinning under the card).
  const awaitingAnswer = blockIdx !== -1;

  // Codex question cards (live, and left open in the transcript): an answer reaches
  // Codex as a user message — steered into this turn — and the card renders once, at
  // that message; until then it stays pinned at the bottom (the history list follows
  // the same rule after the turn-end reload).
  // Paired in turn order, as the settled list pairs them: an answer goes to the earliest
  // question still open BEFORE it, and one answer to one question (RU-03.2.1 v2 #8 —
  // two same-titled questions both took the first one's card, the second stayed open).
  const openBefore = openCodexQuestions ?? [];
  const openBeforeIds = new Set(openBefore.map((q) => q.id));
  const turnOrder: HistoryMessage[] = [];
  streamingSegments.forEach((seg, i) => {
    if (isInteractiveSegment(seg) && isCodexQuestionSegment(seg)) {
      const q = codexQuestionAsHistory(seg, '');
      if (q && !openBeforeIds.has(q.id)) turnOrder.push(q);
    } else if (isUserSegment(seg) && !seg.dropped) {
      turnOrder.push({ id: codexAnswerKey(i), type: 'user', content: seg.content, timestamp: '' });
    }
  });
  /** Streaming segment index of a user message that is a card's pick → the pick. */
  const codexPicks = new Map<number, CodexCardPick>();
  const answeredCodexQuestions = new Set<string>();
  for (const [key, pick] of findCodexCardPicks(turnOrder, openBefore)) {
    codexPicks.set(Number(key.slice(CODEX_ANSWER_KEY.length)), pick);
    answeredCodexQuestions.add(pick.question.id);
  }

  const isLastSegmentIndex = (index: number) => index === visibleSegments.length - 1;

  const renderInteractive = (seg: Extract<StreamingSegment, { type: 'interactive' }>) => (
    <InteractiveResponseCard
      type={seg.interactionType}
      toolName={seg.toolCall?.name}
      toolInput={seg.toolCall?.input}
      choices={seg.choices}
      questions={seg.questions}
      multiSelect={seg.multiSelect}
      runLevelChoice={seg.runLevelChoice}
      status={seg.status}
      response={seg.response}
      approved={seg.approved}
      errorMessage={seg.errorMessage}
      onRespond={(approved, value) => {
        // A plan approval raised outside a turn (RU-03.2.3 v2 verify20 #23) answers the way
        // the tool card's does: hand the conversation the picked mode, then approve.
        if (seg.toolCall?.name === 'ExitPlanMode' && approved && isPlanExitMode(value)) {
          debugLogger.info('PERM-TRACE plan-exit click', { mode: value, standalone: true });
          useChatStore.getState().setPermissionMode(value, 'plan-exit');
          useChatStore.getState().respondToInteractive(seg.id, { approved: true });
          return;
        }
        useChatStore.getState().respondToInteractive(seg.id, { approved, value });
      }}
    />
  );

  // Back-to-back checklist cards collapse to the newest one. Computed over the
  // VISIBLE segments so a card hidden behind a pending permission can never
  // supersede — and thus erase — the last card the user can actually see.
  const supersededTaskCards = findSupersededTaskCards(
    taskCardSlotsFromSegments(
      visibleSegments,
      taskChecklistSnapshots,
      (content) => !content.trim() || isInterruptFillerText(content)
    )
  );

  return (
    <ScrollProvider value={scrollContextValue}>
    <section
      role="log"
      aria-label={t('messageArea.ariaLabel')}
      aria-live="polite"
      data-testid="message-area"
      className="flex-1 overflow-hidden bg-white dark:bg-surface-page relative"
    >
      <div
        ref={setContainer}
        onScroll={handleContainerScroll}
        className="h-full overflow-y-auto overscroll-contain"
        tabIndex={0}
      >
      <div className={`content-container px-4 pt-4 ${floatingAction ? FLOATING_STACK_SPACE_CLASS : 'pb-4'} space-y-4`}>
        {/* Story 57.3: earlier history exists — fallback for the top-reach auto load */}
        {hasEarlierMessages && onLoadEarlier && (
          <button
            type="button"
            onClick={onLoadEarlier}
            disabled={isLoadingMore}
            className="w-full py-3 text-sm text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 hover:bg-gray-50 dark:hover:bg-surface-raised/50 rounded-lg transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
            data-testid="load-more-messages"
          >
            {isLoadingMore && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
            <span>{isLoadingMore ? t('chatPage.loadingMore') : t('chatPage.loadMore')}</span>
          </button>
        )}
        {/* History messages — virtualized by the list itself (Story 57.4), scrolling this container */}
        <div ref={historyListRef} className={`space-y-4${isRestoringStream ? ' invisible' : ''}`}>
          <HistoryListContext.Provider value={historyListContextValue}>
            {children}
          </HistoryListContext.Provider>
        </div>

        {/* Stream restoring overlay — skeleton shown briefly while buffer replay is being processed */}
        {isRestoringStream && (
          <MessageListSkeleton count={3} />
        )}

        {/* Streaming segments - rendered in order (hidden after pending permission, hidden during restore) */}
        {!isRestoringStream && shouldRenderSegments && visibleSegments.map((seg, index) => {
          // Skipped here, not filtered out of the list: indexes (last-segment streaming) stay put.
          if (hideIntermediateSteps && isIntermediateSegment(seg)) return null;
          // Story 37.11/37.12: a PROVISIONAL segment is a CLI screen scrape (live estimate). The card is
          // dimmed (wrapper below) AND a "preview" chip sits beside that card's OWN title (tool name /
          // "Claude" / thinking header) — passed into each card component here.
          const segProvisional = (seg as { provisional?: boolean }).provisional === true;
          const el: ReactNode = (() => {
          if (isThinkingSegment(seg)) {
            // Thinking is still streaming only if it's the last segment and overall streaming is active
            const isThinkingStillStreaming = isStreaming && isLastSegmentIndex(index);
            return (
              <div key={`seg-thinking-${index}`} className="flex justify-start">
                <div className="max-w-[90%] md:max-w-[80%]">
                  <ThinkingBlock content={seg.content} isStreaming={isThinkingStillStreaming} provisional={segProvisional} />
                </div>
              </div>
            );
          }

          if (isSystemSegment(seg)) {
            const isAbort = seg.subtype === 'abort';
            const isCompact = seg.subtype === 'compact';
            const Icon = isAbort ? XOctagon : isCompact ? Database : Info;
            const colorClasses = isAbort
              ? 'bg-red-50 dark:bg-red-900/30 text-red-600 dark:text-red-400 border-red-200 dark:border-red-800'
              : isCompact
              ? 'bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-800'
              : 'bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400 border-blue-200 dark:border-blue-800';
            return (
              <div key={`seg-system-${index}`} className="flex justify-center">
                <div className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm border ${colorClasses}`}>
                  <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{seg.message}</span>
                </div>
              </div>
            );
          }

          if (isUserSegment(seg)) {
            // Mid-turn steered user message — a real user bubble at the position
            // it was injected into the running turn (the turn-end reload then
            // re-renders it from the transcript). A Codex card's answer is the card.
            const pick = codexPicks.get(index);
            if (pick) {
              return (
                <div key={`seg-user-${index}`}>
                  <CodexAsyncQuestionCard toolInput={pick.question.toolInput} answerMessage={seg.content} />
                </div>
              );
            }
            const bubble = (
              <StreamingBubble
                key={`seg-user-${index}`}
                id={`steered-user-${index}`}
                type="user"
                content={seg.content}
                timestamp={seg.timestamp ?? new Date().toISOString()}
              />
            );
            // Story BS-32: the turn dropped this steer unexecuted — dimmed and
            // labelled until the turn-end reload (where it is absent) replaces it.
            if (!seg.dropped) return bubble;
            return (
              <div key={`seg-user-${index}`} data-testid="steer-dropped-bubble">
                <div className="opacity-50">{bubble}</div>
                <div className="flex justify-end px-1 mt-1 text-xs text-gray-500 dark:text-gray-400">
                  {t('steerDropped.label')}
                </div>
              </div>
            );
          }

          if (isTextSegment(seg)) {
            // Skip empty/whitespace-only text segments (e.g., before thinking blocks)
            if (!seg.content.trim()) return null;
            // Skip harness interrupt/empty-turn filler (e.g. "No response requested.")
            // so it never flashes as a live bubble; the authoritative reload omits it too.
            if (isInterruptFillerText(seg.content)) return null;
            const isStillStreaming = isStreaming && isLastSegmentIndex(index);
            const segTimestamp = seg.createdAt ?? useChatStore.getState().streamingStartedAt?.toISOString() ?? new Date().toISOString();
            return (
              <StreamingErrorBoundary key={`seg-text-${index}`}>
                <StreamingBubble
                  id={`streaming-text-${index}`}
                  type="assistant"
                  content={seg.content}
                  timestamp={segTimestamp}
                  isStreaming={isStillStreaming}
                  provisional={segProvisional}
                />
              </StreamingErrorBoundary>
            );
          }

          if (isInteractiveSegment(seg)) {
            // Codex async question — pinned below, or rendered at its answer.
            if (isCodexQuestionSegment(seg)) return null;
            return <div key={`seg-interactive-${seg.id}`}>{renderInteractive(seg)}</div>;
          }

          if (isToolSegment(seg)) {
            // Superseded by the next checklist card — drop it entirely.
            if (supersededTaskCards.has(streamingTaskKey(seg.toolCall.id))) return null;
            return (
              <div key={seg.toolCall.id} id={`tool-${seg.toolCall.id}`}>
                <ToolCard
                  toolName={seg.toolCall.name}
                  toolInput={seg.toolCall.input}
                  status={seg.status === 'error' ? 'error' : seg.status === 'completed' ? 'completed' : 'pending'}
                  startedAt={seg.toolCall.startedAt}
                  duration={seg.toolCall.duration}
                  output={seg.toolCall.output}
                  images={seg.toolCall.images}
                  permissionStatus={seg.permissionStatus}
                  onPermissionRespond={seg.permissionStatus === 'waiting' ? (approved) => {
                    useChatStore.getState().respondToolPermission(seg.toolCall.id, approved);
                  } : undefined}
                  onPlanModeExit={seg.toolCall.name === 'ExitPlanMode' && seg.permissionStatus === 'waiting' ? (mode) => {
                    debugLogger.info('PERM-TRACE plan-exit click', { mode });
                    useChatStore.getState().setPermissionMode(mode, 'plan-exit');
                    useChatStore.getState().respondToolPermission(seg.toolCall.id, true);
                  } : undefined}
                  provisional={segProvisional}
                  taskChecklist={taskChecklistSnapshots.get(streamingTaskKey(seg.toolCall.id))}
                />
              </div>
            );
          }

          if (isTaskNotificationSegment(seg)) {
            return (
              <TaskNotificationCard
                key={`seg-task-${seg.taskId}-${index}`}
                status={seg.status}
                summary={seg.summary}
                toolUseId={seg.toolUseId}
              />
            );
          }

          if (isToolSummarySegment(seg)) {
            return (
              <div key={`seg-summary-${index}`} className="flex justify-start">
                <div className="max-w-[80%] bg-blue-50 dark:bg-blue-900/20 rounded-lg p-3 border border-blue-200 dark:border-blue-800">
                  <div className="flex items-center gap-2">
                    <FileText className="w-4 h-4 text-blue-500" aria-hidden="true" />
                    <span className="text-sm font-medium text-blue-700 dark:text-blue-400">
                      {t('message.toolSummary')}
                    </span>
                    <span className="text-xs text-blue-500 dark:text-blue-400">
                      ({t('message.toolCount', { count: seg.precedingToolUseIds.length })})
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">{seg.summary}</p>
                </div>
              </div>
            );
          }

          if (isNoticeSegment(seg)) {
            return <EngineNoticeLine key={`seg-notice-${index}`} notice={seg.notice} />;
          }

          if (isResultErrorSegment(seg)) {
            // Generic subtype 'error' carries no information — "오류: error" reads
            // as a bug. Show the plain title; real subtypes keep the labeled form.
            // 'error_api_rate_limit' (synthetic usage-limit turn) gets a dedicated
            // label — the body carries the engine's reset time.
            const errorLabel = seg.subtype.replace(/^error_/, '').replace(/_/g, ' ');
            const isUsageLimit = seg.subtype === 'error_api_rate_limit';
            // 529-family card: no dedicated label, but it hosts the auto-resume
            // strip too (its death books a 5-minute retry reservation).
            const hasAutoResumeStrip = isUsageLimit || seg.subtype === 'error_api_overloaded';
            return (
              <div key={`seg-error-${index}`} className="flex justify-start">
                <div className="max-w-[90%] bg-red-50 dark:bg-red-900/20 rounded-lg p-4 border border-red-200 dark:border-red-800">
                  <div className="flex items-center gap-2">
                    <XOctagon className="w-5 h-5 text-red-500" aria-hidden="true" />
                    <span className="text-sm font-bold text-red-700 dark:text-red-400">
                      {isUsageLimit
                        ? t('message.usageLimitReached')
                        : errorLabel === 'error' ? t('message.errorGeneric') : t('message.error', { label: errorLabel })}
                    </span>
                  </div>
                  {seg.result && (
                    <p className="mt-2 text-sm text-red-600 dark:text-red-400">{serverText(seg.result)}</p>
                  )}
                  {seg.errors && seg.errors.length > 0 && (
                    <ul className="mt-2 space-y-1 text-xs text-red-500">
                      {seg.errors.map((err, i) => (
                        <li key={i}>{serverText(err)}</li>
                      ))}
                    </ul>
                  )}
                  {seg.codexWriterLock && <CodexWriterLockActions info={seg.codexWriterLock} />}
                  <div className="mt-2 flex gap-4 text-xs text-gray-500 dark:text-gray-300">
                    {seg.totalCostUSD != null && <span>{t('message.cost', { amount: seg.totalCostUSD.toFixed(4) })}</span>}
                    {seg.numTurns != null && <span>{t('message.turns', { count: seg.numTurns })}</span>}
                  </div>
                  {/* Story 50.4: auto-resume judgment strip. Only the usage-limit and
                      overloaded cards query — every other error subtype renders exactly
                      as before. */}
                  {hasAutoResumeStrip && <AutoResumeBanner />}
                </div>
              </div>
            );
          }

          return null;
          })();
          if (el == null) return null;
          // Story 37.11 (AC4): a PROVISIONAL card is a CLI grid SCREEN-SCRAPE (preview estimate) not yet
          // replaced by the file-parsed authoritative copy — DIM it (opacity, not a color-only cue) and
          // tag it for a11y + selectors. The WORDED "preview" indicator no longer rides each card; it sits
          // once on the streaming status line (the in-progress response's title) — see
          // `hasProvisionalSegments` above. The turn-end authoritative reload clears streamingSegments, so
          // the dimming disappears on completion. `data-provisional` is the locale-independent test hook.
          const isProvisional = segProvisional;
          const card: ReactNode = isProvisional ? (
            <div
              key={`seg-prov-${index}`}
              className="opacity-[0.65] transition-opacity"
              data-provisional="true"
              aria-label={t('streamingMessage.provisionalAriaLabel')}
            >
              {el}
            </div>
          ) : el;
          // Bubble each streaming card in as it mounts. A new segment mounts fresh → the
          // animation plays once; an existing segment keeps the same wrapper key, so its
          // text can keep growing without replaying. Toggle off → original static render.
          if (!cardEntranceAnimation) return card;
          return <div key={`seg-anim-${index}`} className="animate-fadeInUp">{card}</div>;
        })}

        {/* Last result error (persisted after streaming completes) — under the last bubble
            shown: a streaming segment left on screen, else the settled list's last message */}
        {renderLastResultError((() => {
          if (isRestoringStream || !shouldRenderSegments) return lastAssistantText;
          const shown = visibleSegments.filter((seg) => !(hideIntermediateSteps && isIntermediateSegment(seg)));
          if (shown.length === 0) return lastAssistantText;
          const last = shown[shown.length - 1];
          return isTextSegment(last) ? last.content : undefined;
        })())}

        {/* Compaction in progress: show amber indicator (highest priority, persists even when text arrives) */}
        {isStreaming && compactionPhase !== null && (() => {
          const chatState = useChatStore.getState();
          const ctx = chatState.contextUsage;
          const usagePct = ctx && ctx.contextWindow > 0
            ? getContextRingPercent(ctx, chatState.currentSessionProvider)
            : null;
          // The words follow the stage the engine announced — not whether this turn already
          // shows content (a compaction started after a tool card is still running; one that
          // ended before any reply is done) (RU-03.2.1 v2 verify45 신규-A).
          return (
            <div className="flex justify-center animate-fadeInUp">
              <div className="flex items-center gap-2 px-4 py-2 bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 rounded-lg text-sm border border-amber-200 dark:border-amber-800">
                <Database className="w-4 h-4 animate-pulse" aria-hidden="true" />
                <span>
                  {compactionPhase === 'done'
                    ? t('compaction.complete')
                    : usagePct !== null
                      ? t('compaction.inProgress', { percent: usagePct })
                      : t('compaction.inProgressNoPercent')}
                </span>
                <StreamingIndicator variant="compact" />
              </div>
            </div>
          );
        })()}

        {/* Normal streaming indicator: text is being generated (not compacting) */}
        {isStreaming && compactionPhase === null && streamingSegments.length > 0 && !awaitingAnswer && !backgroundWaiting && (
          <div className="flex justify-start">
            <div className="max-w-[80%] bg-gray-50 dark:bg-surface-raised rounded-r-lg rounded-tl-lg border border-gray-300 dark:border-surface-line p-3 shadow-sm">
              <div className="flex items-center gap-2.5">
                <StreamingIndicator variant={sparkleActive ? 'sparkle' : 'default'} frame={sparkleActive ? spinnerFrame : undefined} />
                <span className="text-sm text-gray-500 dark:text-gray-300">
                  {(() => {
                    const label = thinkingActive ? t('streaming.thinking') : t('streaming.generating');
                    return sparkleActive ? <GeneratingLabel text={label} dots={dotCount} /> : label;
                  })()}
                </span>
                {generationProgressLabel && (
                  <span className="text-xs text-gray-400 dark:text-gray-400 tabular-nums">{generationProgressLabel}</span>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Waiting indicator: streaming started but no content yet (not compacting) */}
        {isWaitingWithNoContent && (
          <div className="flex justify-start">
            <div className="max-w-[80%] bg-gray-50 dark:bg-surface-raised rounded-r-lg rounded-tl-lg border border-gray-300 dark:border-surface-line p-3 shadow-sm">
              <div className="flex items-center gap-2.5">
                <StreamingIndicator variant={sparkleActive ? 'sparkle' : 'default'} frame={sparkleActive ? spinnerFrame : undefined} />
                <span className="text-sm text-gray-500 dark:text-gray-300">
                  {(() => {
                    const label = thinkingActive
                      ? t('streaming.thinking')
                      : (cliPhaseLabel ?? (isForking ? t('streaming.forking') : t('streaming.waiting')));
                    return sparkleActive ? <GeneratingLabel text={label} dots={dotCount} /> : <span>{label}</span>;
                  })()}
                  {!isForking && !cliPhaseLabel && showCompactionHint && (
                    <span className="text-amber-600 dark:text-amber-400"> ({t('streaming.compactionHint')})</span>
                  )}
                </span>
                {generationProgressLabel && (
                  <span className="text-xs text-gray-400 dark:text-gray-400 tabular-nums">{generationProgressLabel}</span>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Soft "CLI screen looks frozen" affordance — self-gates on stalled + streaming. */}
        <CliScreenStallNotice />
        {/* Background task wait card — self-gates on backgroundWaiting + streaming. */}
        <BackgroundWaitNotice />

        {/* Codex questions whose answer has not entered the turn yet — always last, whatever
            Codex outputs after asking: the live ones (parked on the question seam, picked
            ones included until their answer lands) and any left open in the transcript. */}
        {!isRestoringStream && streamingSegments.filter(isInteractiveSegment).filter(isCodexQuestionSegment)
          .filter((seg) => !answeredCodexQuestions.has(seg.toolCall?.id || seg.id)).map((seg) => (
          <div key={`seg-interactive-${seg.id}`}>{renderInteractive(seg)}</div>
        ))}
        {!isRestoringStream && openCodexQuestions
          ?.filter((q) => !answeredCodexQuestions.has(q.id) && !streamingSegments.some((seg) => isInteractiveSegment(seg) && seg.id === q.id))
          .map((q) => (
            <div key={`codex-question-${q.id}`} data-message-id={q.id}>
              <CodexAsyncQuestionCard toolInput={q.toolInput} answerMessage={null} />
            </div>
          ))}

        <div ref={bottomRef} aria-hidden="true" />
      </div>
      </div>

      {/* "Scroll to bottom" button when user scrolled up — stacked over the floating action */}
      {renderFloatingStack(isUserScrolledUp ? (
        <button
          onClick={() => scrollToBottom()}
          className="pointer-events-auto p-2 bg-blue-100 hover:bg-blue-200
                     dark:bg-blue-500 dark:hover:bg-blue-600 text-gray-900 dark:text-white rounded-full
                     shadow-lg transition-colors focus:outline-none focus:ring-2
                     focus:ring-blue-500 focus:ring-offset-2"
          aria-label={t('messageArea.scrollToBottom')}
        >
          <ChevronDown className="w-5 h-5" />
        </button>
      ) : null)}
    </section>
    </ScrollProvider>
  );
});
