/**
 * useStreaming Hook - Manages real-time streaming state via WebSocket
 * [Source: Story 4.5 - Task 2, Story 4.8 - Task 2]
 *
 * Features:
 * - WebSocket event listeners for message:chunk and message:complete
 * - Segment-based streaming (text/tool interleaved)
 * - Reconnection handling with streaming state recovery
 * - Escape key to abort streaming (Story 5.4: uses abortResponse)
 * - Ctrl+C / Cmd+C to abort streaming when no text selected (Story 5.4)
 * - Automatic cleanup on unmount
 */

import { useEffect, useCallback, useRef } from 'react';
import { toast } from 'sonner';
import { useShallow } from 'zustand/react/shallow';
import i18n from '../i18n';
import { getSocket } from '../services/socket';
import { useChatStore, appendEngineNotice, isCompactionCommand } from '../stores/chatStore';
import { useMessageStore, getCanonicalBaseline, setCanonicalBaseline, resetHistoryPrefixRequest, isHistorySettled, WHOLE_HISTORY, type HistoryWindowState } from '../stores/messageStore';
import { debugLog, debugLogger, setCLILogSocket } from '../utils/debugLogger';
// Story 47.5: the live-segments → history conversion moved to utils so the stop watchdog (here),
// the reconnect give-up path (here) and the send moment (chatStore) share ONE transform.
import { salvageSegmentsToMessages } from '../utils/salvageSegments';
import { getBaseUuid } from '../utils/messageTree';
import { joinServerSentence } from '../utils/koreanParticleJoin';

// Module-scoped cache: SDK returns filesChanged=0 for actual rewind,
// so we remember the paths from the preceding dryRun for the result toast (the count, and
// which of them a link-safety skip left — RU-03.1 v2 verify9 신규-A).
// Must live outside useEffect to survive re-renders that re-run the effect.
let __dryRunFiles: string[] = [];

/**
 * The turn error card an `error` event draws, or null — ONE rule for the live handler and the
 * buffer replay (RU-03.1 v2 #24: the replay dropped `error`, so a join in a turn's wrap-up window
 * lost the card), matching the server's own card rule (websocket `turnErrorCardOf`). Not a card:
 * a refusal the turn is not affected by (`turnUnaffected` — chain item, rewind, branch switch, a
 * rewind warning), and an interjection that could not be recorded.
 */
function turnErrorCardOf(data: unknown): ResultErrorData | null {
  if (!data || typeof data !== 'object') return null;
  const { code, message, turnUnaffected, codexWriterLock } = data as {
    code?: string; message?: unknown; turnUnaffected?: boolean; codexWriterLock?: CodexWriterLockInfo;
  };
  if (turnUnaffected || code === ERROR_CODES.INTERJECTION_UNRECORDED || code === 'REWIND_WARNING') return null;
  if (typeof message !== 'string') return null;
  return { subtype: 'error', result: message, ...(codexWriterLock ? { codexWriterLock } : {}) };
}
import { useChainStore } from '../stores/chainStore';
import { useSessionStore } from '../stores/sessionStore';
import type { StreamChunk, Message, ChatUsage, PermissionRequest, ToolResult, CompactMetadata, TaskNotificationData, SubscriptionRateLimit, ApiHealthStatus, PromptChainItem, PromptChainHalt, PermissionMode, ThinkingEffort, HistoryMessage, ImageRef, StreamHistoryPayload, StreamHistoryPrefixPayload, StreamCompleteMessagesPayload, CodexSessionSettings, EngineNotice, CodexWriterLockInfo, CodexWriterLockResend } from '@hammoc/shared';
import { applyMessagesDiff, ERROR_CODES } from '@hammoc/shared';
import type { InteractiveStatus, StreamingSegment, StreamingToolCall, ResultErrorData, CompactionPhase } from '../stores/chatStore';
import { unansweredCodexQuestionAsHistory } from '../utils/codexAsyncQuestion';
import { lastTurnAbortIndex } from '../utils/abortCard';
import { toInteractiveCard } from '../utils/permissionRequestCard';
import { alreadyRespondedToastId } from './useDecisions';

/**
 * The compaction line in the conversation, in the app language. The live handler and the
 * history replay both build it here, so the line reads the same before and after a reload.
 */
function compactionLine(trigger: CompactMetadata['trigger'], done = false): string {
  if (done) return i18n.t('chat:compaction.line.manualDone');
  return i18n.t(trigger === 'manual' ? 'chat:compaction.line.manual' : 'chat:compaction.line.auto');
}

/** A turn's identity as a timer saw it when armed (Story 47.5 guard). */
interface ArmedTurn { startedAt: Date | null; completeCount: number }

const armTurn = (): ArmedTurn => {
  const s = useChatStore.getState();
  return { startedAt: s.streamingStartedAt, completeCount: s.streamCompleteCount };
};

/**
 * Whether the turn on screen is still the one a timer was armed for. Every turn ending
 * (complete or abort) ticks the counter. The start stamp is set once per turn but may land
 * AFTER the turn opened — a send or a passive viewer's delay leaves it null until the 1s
 * waiting UI or the server's start fills it — so a null at arm time means "not stamped yet"
 * and its first stamp is the same turn, not a replacement.
 */
const isArmedTurn = (armed: ArmedTurn): boolean => {
  const s = useChatStore.getState();
  return s.streamCompleteCount === armed.completeCount
    && (armed.startedAt === null || s.streamingStartedAt === armed.startedAt);
};

/**
 * Claude mirror of the codex re-seed: restore the conversation's last EXPLICIT model /
 * effort pick a join reply carries (stream:history on an idle join, stream:status on a
 * running or just-ended one — RU-03.2.1 v2 verify5). The guard is the per-session touched
 * flag, not value-emptiness — selectedModel/selectedEffort get seeded from the default
 * chain on session switch, so a non-empty value doesn't mean the user picked anything.
 * The restore itself marks the axis touched: the pick WAS explicit, and the mark keeps
 * later default re-syncs (prefs-init resetSelectedEffort) from stomping it. The server
 * sends these fields for claude sessions only.
 */
const restoreClaudeSelection = (data: { claudeModel?: string; claudeEffort?: ThinkingEffort }): void => {
  if (data.claudeModel && !useChatStore.getState().modelTouched) {
    useChatStore.setState({ selectedModel: data.claudeModel, modelTouched: true });
  }
  if (data.claudeEffort && !useChatStore.getState().effortTouched) {
    useChatStore.setState({ selectedEffort: data.claudeEffort, effortTouched: true });
  }
};

/**
 * The cost fields an incoming usage contributes to the one on screen. A usage
 * whose source does not know the cost (the Claude re-entry seed — the transcript
 * records no cost) keeps what the screen already knows instead of overwriting
 * it with its placeholder 0; a usage carrying the engine's cost replaces it and
 * clears the unknown mark (RU-09.1.2 v2 #50).
 */
const mergedCost = (existing: ChatUsage, incoming: ChatUsage): Pick<ChatUsage, 'totalCostUSD' | 'costUnknown'> =>
  incoming.costUnknown
    ? { totalCostUSD: existing.totalCostUSD, costUnknown: existing.costUnknown }
    : { totalCostUSD: incoming.totalCostUSD, costUnknown: undefined };

export function useStreaming() {
  // Story 57.4: actions only, picked with a selector — destructuring the whole store
  // subscribed the calling page to every chunk (a hook's subscription is its caller's).
  const {
    startStreaming,
    appendStreamingContent,
    addStreamingThinking,
    addStreamingToolCall,
    updateStreamingToolCallInput,
    updateStreamingToolCall,
    completeStreaming,
    abortStreaming,
    abortResponse,
    setContextUsage,
    updateStreamingSessionId,
    addInteractiveSegment,
    setToolPermission,
    addSystemSegment,
    updateToolProgress,
    addTaskNotification,
    addToolSummary,
    addEngineNotice,
    addResultError,
    restoreStreaming,
  } = useChatStore(useShallow((s) => ({
    startStreaming: s.startStreaming,
    appendStreamingContent: s.appendStreamingContent,
    addStreamingThinking: s.addStreamingThinking,
    addStreamingToolCall: s.addStreamingToolCall,
    updateStreamingToolCallInput: s.updateStreamingToolCallInput,
    updateStreamingToolCall: s.updateStreamingToolCall,
    completeStreaming: s.completeStreaming,
    abortStreaming: s.abortStreaming,
    abortResponse: s.abortResponse,
    setContextUsage: s.setContextUsage,
    updateStreamingSessionId: s.updateStreamingSessionId,
    addInteractiveSegment: s.addInteractiveSegment,
    setToolPermission: s.setToolPermission,
    addSystemSegment: s.addSystemSegment,
    updateToolProgress: s.updateToolProgress,
    addTaskNotification: s.addTaskNotification,
    addToolSummary: s.addToolSummary,
    addEngineNotice: s.addEngineNotice,
    addResultError: s.addResultError,
    restoreStreaming: s.restoreStreaming,
  })));

  // Track seen permission request IDs to avoid duplicates on reconnect
  const seenPermissionIds = useRef(new Set<string>());


  // Handle keyboard shortcuts to abort streaming (Story 5.4)
  // Listened on window (bubble phase) so it is the LAST to see a key: a palette, menu or
  // dialog that closes on Esc marks the key as handled (preventDefault, or stops it) and
  // the key is then theirs, not a stop request.
  const handleKeyDown = useCallback((event: KeyboardEvent) => {
    if (!useChatStore.getState().isStreaming) return;
    if (event.defaultPrevented) return;

    // Escape key → abort (abortResponse handles fetch+clear internally)
    if (event.key === 'Escape') {
      event.preventDefault();
      abortResponse();
      return;
    }

    // Ctrl+C (Windows/Linux) or Cmd+C (macOS) → abort (only if no text selected).
    // event.key reflects CapsLock/Shift ('C'), so compare case-insensitively like the
    // OS copy shortcut does.
    if (event.key.toLowerCase() === 'c' && (event.ctrlKey || event.metaKey)) {
      // A selection inside an input box is not reported by window.getSelection() in
      // every browser (Firefox) — read the field's own selection range too.
      const target = event.target;
      const fieldSelected = (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
        && target.selectionStart !== null && target.selectionStart !== target.selectionEnd;
      const selection = window.getSelection();
      if (!fieldSelected && (!selection || selection.isCollapsed)) {
        event.preventDefault();
        abortResponse();
      }
      // If text is selected, let default copy behavior proceed
    }
  }, [abortResponse]);

  useEffect(() => {
    const socket = getSocket();
    setCLILogSocket(socket);
    let reconnectTimeoutId: ReturnType<typeof setTimeout> | null = null;
    const RECONNECT_TIMEOUT = 10000; // 10 seconds
    // Story 57.2: a turn-end diff that did not match the canonical baseline (late
    // join, out-of-order or lost delivery). Its side fields wait here for the
    // session's canonical (stream:history with an edition — the resync reply or a
    // reconnect join), and the turn then ends ONCE through the full-replace path.
    // Ending streaming before the canonical arrives would blank the last answer.
    let pendingTurnEnd: { sessionId: string; usage?: ChatUsage; aborted?: boolean; timer: ReturnType<typeof setTimeout>; turn: ArmedTurn } | null = null;
    // SR-A v2 #9: the session whose held turn end was settled because the next turn opened
    // before its canonical came back. That canonical (the late resync reply) still becomes the
    // diff base, but it describes the finished turn — it must not end or replace the next one.
    let orphanedResync: string | null = null;
    // Story 66.4 (QA REL-001): the running turn whose join said its history follows the turn's
    // replay (historyPending on an active stream). While that turn runs, a history the server
    // sends for the conversation holds only what came before the turn (the turn's lines are the
    // replay's), so it goes in front of the turn's entries even on a screen that already shows
    // the conversation. QA REL-003: the mark is that turn's (its turn counter), not the next
    // history's — a just-ended turn's join gets its history as the turn end, and a re-join while
    // the read is in flight (the watchdog's, leaving and coming back) gets the same history again.
    // It is over once the turn ends on this screen (every turn end ticks the counter) or the
    // socket drops.
    let historyAfterReplay: { sessionId: string; turn: number } | null = null;
    const orphanResync = (sessionId: string) => {
      orphanedResync = sessionId;
      // A reply that never comes must not swallow a later join's history.
      setTimeout(() => { if (orphanedResync === sessionId) orphanedResync = null; }, TURN_END_RESYNC_TIMEOUT);
    };
    const TURN_END_RESYNC_TIMEOUT = 10_000; // same bound as the stop watchdog (Story 47.5)
    const clearPendingTurnEnd = () => {
      if (pendingTurnEnd) {
        clearTimeout(pendingTurnEnd.timer);
        pendingTurnEnd = null;
      }
    };

    // --- Frame-based chunk coalescing ---
    // Incoming text chunks are accumulated into a buffer and flushed once per
    // animation frame. This prevents multiple React state updates per frame
    // (reducing stutter) while keeping content appearance near-instant (no
    // artificial typing delay). Before tool/thinking/system segments are
    // inserted, the buffer is flushed so text stays in its correct segment.
    let frameBuffer = '';
    let frameRequestId: number | null = null;
    // Story 37.11 (AC4): the provisional state of the coalesced frame buffer. CLI streaming text is
    // provisional (grid screen-scrape) until the authoritative file-drain / reload; SDK text never
    // is. A frame's chunks share one source, so the latest chunk's flag is the segment's flag.
    let frameBufferProvisional: boolean | undefined;
    let frameBufferMessageId: string | undefined;

    // --- Frame coalescing (all CLI/SDK streaming text) ---
    // CLI mode delivers assistant text one COMPLETED block at a time; SDK mode streams real
    // tokens. Either way, chunks are coalesced into one state update per animation frame so
    // rapid arrivals don't thrash React. (The old opt-in synthetic-typing/stagger layer was
    // removed — the provisional-card algorithm already conveys live progress, and queueing the
    // tool-completion behind a typing queue could leave a tool card spinning indefinitely.)
    const flushFrameBuffer = () => {
      frameRequestId = null;
      if (frameBuffer.length > 0) {
        const text = frameBuffer;
        const prov = frameBufferProvisional;
        const mid = frameBufferMessageId;
        frameBuffer = '';
        frameBufferProvisional = undefined;
        frameBufferMessageId = undefined;
        appendStreamingContent(text, prov, mid);
      }
    };

    /** Enqueue text content for coalesced rendering (one state update per frame) */
    const enqueueChunk = (content: string, provisional?: boolean, messageId?: string) => {
      if (frameBuffer.length > 0 && frameBufferMessageId !== messageId) {
        flushChunkQueue();
      }
      frameBuffer += content;
      // Story 37.11: a frame's chunks share one source; the latest flag wins for the coalesced segment.
      frameBufferProvisional = provisional;
      frameBufferMessageId = messageId;
      if (frameRequestId === null) {
        frameRequestId = requestAnimationFrame(flushFrameBuffer);
      }
    };

    /** Flush all buffered text immediately (before segment insertion / completion) */
    const flushChunkQueue = () => {
      if (frameRequestId !== null) {
        cancelAnimationFrame(frameRequestId);
        frameRequestId = null;
      }
      if (frameBuffer.length > 0) {
        const text = frameBuffer;
        const prov = frameBufferProvisional;
        const mid = frameBufferMessageId;
        frameBuffer = '';
        frameBufferProvisional = undefined;
        frameBufferMessageId = undefined;
        appendStreamingContent(text, prov, mid);
      }
    };

    /** Discard all pending text (for abort/error) */
    const clearChunkQueue = () => {
      frameBuffer = '';
      frameBufferProvisional = undefined;
      frameBufferMessageId = undefined;
      if (frameRequestId !== null) {
        cancelAnimationFrame(frameRequestId);
        frameRequestId = null;
      }
    };

    // The frame buffer belongs to the live stream. Every path that keeps the stream's text
    // flushes before ending it; whatever is still buffered when the stream ends (a session
    // switch tears it down with the tab hidden and the rAF paused) would otherwise come back
    // as segments of no stream — and the next send would salvage them into another
    // conversation (ISSUE-122).
    const unsubscribeStreamEnd = useChatStore.subscribe((state, prev) => {
      if (prev.isStreaming && !state.isStreaming) clearChunkQueue();
    });

    /**
     * Segment helpers. A NEW card (reveal) flushes any buffered text first so the card is ordered
     * AFTER the text being typed; an UPDATE applies in place. Both run immediately — there is no
     * typewriter/stagger to wait on.
     */
    const revealSegment = (mutate: () => void) => {
      flushChunkQueue();
      mutate();
    };
    const updateSegment = (mutate: () => void) => {
      mutate();
    };

    // A conversation-scoped event can still arrive from the conversation this
    // screen just left: the server moves the socket only once it handles the
    // leave/join. An event naming neither the shown conversation nor the stream
    // this screen follows (a codex birth's new id) belongs to another one.
    const isOtherConversation = (eventSessionId: string | undefined) => {
      if (!eventSessionId) return false;
      const viewingSessionId = useMessageStore.getState().currentSessionId;
      return !!viewingSessionId && eventSessionId !== viewingSessionId
        && eventSessionId !== useChatStore.getState().streamingSessionId;
    };

    const restoreCodexRuntimeSettings = (settings: CodexSessionSettings) => {
      const store = useChatStore.getState();
      store.resolveSessionProvider('codex');
      // RU-08 v2 #48: the selector re-seeds from the turn's PICKS — an axis sent
      // at "Default (Codex config)" reopens at Default — never from what the
      // engine ran (that only feeds the display echo below). Seeding the ran
      // value turned every Default into an explicit pick after the first echo.
      const { model: ranModel, effort: _ranEffort, selected, ...rest } = settings;
      store.restoreCodexSessionSettings({
        ...rest,
        ...(selected ? { model: selected.model ?? '', effort: selected.effort ?? '' } : {}),
      });
      if (ranModel) useChatStore.setState({ activeModel: ranModel });
      if (!settings.model && !settings.effort) return;
      // Runtime echo is independent of the user's selection for their next turn.
      setContextUsage({
        inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, totalCostUSD: 0, contextWindow: 0,
        ...store.contextUsage,
        model: settings.model ?? store.contextUsage?.model,
        codexEffort: settings.effort ?? store.contextUsage?.codexEffort,
      });
    };

    // ISSUE-122: the stop whose confirmed copy this screen still waits for (armed in
    // handleStreamDetached). Cleared when that copy arrives or the watchdog fires.
    let armedStop: { turn: ArmedTurn; watchdog: ReturnType<typeof setTimeout> } | null = null;

    /**
     * The next turn opened on top of a stopped turn that is still waiting for its
     * confirmed copy (another client or a runner sent during the server's finalize
     * window — no detach marks it, and the stopped turn's copy is skipped as
     * replaced). The live segments are the stopped turn's only copy: settle them
     * into the history now, before the next turn's chunks land on top of them.
     */
    // SR-A v2 #9: a turn end held for its canonical (holdTurnEndForResync) when the next turn
    // opens — a runner's next step or another tab sends within the resync round trip. The held
    // turn is over on the server, so it is settled here from its live segments, the stop path's
    // way (settleStoppedTurn); left held, the late reply would end the NEXT turn on screen.
    const settleHeldTurnEnd = () => {
      if (!pendingTurnEnd) return;
      const held = pendingTurnEnd;
      clearPendingTurnEnd();
      orphanResync(held.sessionId);
      if (!useChatStore.getState().isStreaming || !isArmedTurn(held.turn)) return;
      flushChunkQueue();
      const flushed = useChatStore.getState();
      if (flushed.streamingSegments.length > 0) {
        const salvaged = salvageSegmentsToMessages(flushed.streamingSegments, flushed.streamingMessageId, Date.now());
        if (salvaged.length > 0) {
          debugLog.stream('next turn while a turn end waits for its canonical: settling it', { count: salvaged.length });
          useMessageStore.getState().addMessages(salvaged);
        }
      }
      completeStreaming();
    };

    const settleStoppedTurn = () => {
      if (!armedStop) return;
      const stop = armedStop;
      armedStop = null;
      clearTimeout(stop.watchdog);
      if (!useChatStore.getState().isStreaming || !isArmedTurn(stop.turn)) return;
      flushChunkQueue();
      const flushed = useChatStore.getState();
      if (flushed.streamingSegments.length > 0) {
        const salvaged = salvageSegmentsToMessages(flushed.streamingSegments, flushed.streamingMessageId, Date.now());
        if (salvaged.length > 0) {
          debugLog.stream('next turn after a stop: settling the stopped turn', { count: salvaged.length });
          useMessageStore.getState().addMessages(salvaged);
        }
      }
      completeStreaming();
    };

    // Handle user:message — server broadcasts to ALL sockets (including sender).
    // No dedup needed — this is the single source of truth for user messages.
    const handleUserMessage = (data: { content: string; sessionId: string; timestamp?: string; images?: ImageRef[]; runnerTurn?: boolean; modelPicked?: boolean }) => {
      // Attachments with no text are a message too (RU-03.3 v2 #27).
      if (!data.content && !data.images?.length) return;
      if (isOtherConversation(data.sessionId)) return;
      debugLog.stream('user:message received', {
        sessionId: data.sessionId,
        contentPreview: data.content.slice(0, 50),
        msgCount: useMessageStore.getState().messages.length,
      });
      settleStoppedTurn();
      settleHeldTurnEnd();
      // Auto-exit branch viewer when another browser sends a message (AC: 8)
      if (useChatStore.getState().isBranchViewerMode) {
        useChatStore.getState().exitBranchViewer({ skipEmit: true });
      }
      // A real compaction command's echo is not a bubble — history hides it behind the
      // boundary the compaction writes, so live shows the compacting line only; any other
      // text (a codex new session's '/compact' included) is a bubble and compacts nothing
      // (RU-03.1 v2 verify29 신규-A — the sender's judgment, shared).
      if (isCompactionCommand(data.content, useChatStore.getState().currentSessionProvider, useMessageStore.getState().messages.length > 0)) {
        useChatStore.setState({ compactionPhase: 'running' });
      } else {
        useMessageStore.getState().addUserMessage(data.content, data.images, data.timestamp);
      }

      // Passive viewer: start optimistic streaming delay (same as sendMessage).
      // If this browser sent the message, isStreaming is already true from sendMessage.
      const chatState = useChatStore.getState();
      if (!chatState.isStreaming) {
        useChatStore.getState().startStreamingDelay(data.sessionId);
      }
      // Whose turn this is comes with the turn's first signal, so the runner banner never
      // reads it from a summary taken before the turn (RU-15.2 v2 verify24 신규-A).
      // Whether the turn runs on a pick rides the same signal (#58 — RU-01.2.1 v2 verify53).
      useChatStore.setState({ streamingRunnerTurn: data.runnerTurn, streamingTurnModelPicked: data.modelPicked === true });
    };

    // Handle user:steered — a mid-turn steered user message. Rendered as a
    // segment INSIDE the streaming area (at the injection point), not appended
    // to the history list the way a turn-opening user:message is; the turn-end
    // authoritative reload then re-derives its position from the transcript.
    const handleUserSteered = (data: { content: string; sessionId: string; timestamp?: string; steerId?: string }) => {
      if (!data.content) return;
      if (isOtherConversation(data.sessionId)) return;
      debugLog.stream('user:steered received', {
        sessionId: data.sessionId,
        contentPreview: data.content.slice(0, 50),
      });
      revealSegment(() => useChatStore.getState().addUserSegment(data.content, data.timestamp, data.steerId));
    };

    // Story BS-32 — steers the turn dropped unexecuted (a stop closed the engine
    // before it took them). Arrives before the turn-end messages: dims the live
    // bubbles now, feeds the turn-end card, and restores this tab's own text.
    const handleSteerDropped = (data: { sessionId: string; steers: Array<{ id: string; content: string }> }) => {
      const viewingSessionId = useMessageStore.getState().currentSessionId;
      if (viewingSessionId && data.sessionId !== viewingSessionId) return;
      debugLog.stream('steer:dropped received', { sessionId: data.sessionId, count: data.steers.length });
      flushChunkQueue();
      useChatStore.getState().applyDroppedSteers(data.steers);
    };

    // RU-08 v2 #9 — Codex question answers the turn ended without delivering.
    // Same path as a dropped steer: turn-end card for every viewer, the text back
    // into the input of the tab that answered.
    const handleAnswerUndelivered = (data: { sessionId: string; answers: Array<{ id: string; content: string }> }) => {
      const viewingSessionId = useMessageStore.getState().currentSessionId;
      if (viewingSessionId && data.sessionId !== viewingSessionId) return;
      debugLog.stream('answer:undelivered received', { sessionId: data.sessionId, count: data.answers.length });
      flushChunkQueue();
      useChatStore.getState().applyDroppedSteers(data.answers.map((a) => ({ ...a, kind: 'answer' as const })));
    };

    // Handle incoming thinking chunks
    const handleThinkingChunk = (data: { content: string; provisional?: boolean; messageId?: string; sessionId?: string }) => {
      if (isOtherConversation(data.sessionId)) return;
      const state = useChatStore.getState();
      // Start streaming if not yet active — covers both first chunk (sessionId null)
      // and passive viewer (another browser set streamingSessionId via session:resumed
      // but isStreaming is still false because sendMessage was never called locally)
      if (!state.isStreaming || state.streamingSessionId === null) {
        startStreaming('pending', 'pending');
      }
      // Compaction phase is over once real content arrives
      if (state.compactionPhase !== null) {
        useChatStore.setState({ compactionPhase: null });
      }
      // Reveal the thinking card: flush any buffered text first, then insert. Story 37.11: provisional
      // flag. messageId = block-stable id so deltas re-attach to their block's card when a tool card
      // (background subagent activity) interleaves mid-block.
      debugLog.cliLog('recv-thinking', { len: data.content.length, provisional: data.provisional, messageId: data.messageId, segCount: useChatStore.getState().streamingSegments.length });
      revealSegment(() => addStreamingThinking(data.content, data.provisional, data.messageId));
    };

    // Handle incoming stream chunks
    const handleChunk = (data: StreamChunk) => {
      const state = useChatStore.getState();
      debugLog.stream('message:chunk', {
        sessionId: data.sessionId,
        messageId: data.messageId,
        contentLen: data.content.length,
        isStreaming: state.isStreaming,
        streamingSessionId: state.streamingSessionId,
        segmentCount: state.streamingSegments.length,
      });

      // Safety net: drop chunks from a session we're not viewing or streaming.
      // Covers the race window between client-side cleanup and server-side detach.
      if (data.sessionId) {
        if (state.streamingSessionId && state.streamingSessionId !== 'pending'
            && state.streamingSessionId !== data.sessionId) {
          debugLog.stream('chunk dropped: streamingSessionId mismatch', {
            streaming: state.streamingSessionId, chunk: data.sessionId,
          });
          return;
        }
        if (!state.isStreaming) {
          const viewingSessionId = useMessageStore.getState().currentSessionId;
          if (viewingSessionId && viewingSessionId !== data.sessionId) {
            debugLog.stream('chunk dropped: viewingSessionId mismatch', {
              viewing: viewingSessionId, chunk: data.sessionId,
            });
            return;
          }
        }
      }

      if (!state.isStreaming || state.streamingSessionId === null) {
        // First chunk or passive viewer — initialize streaming state.
        // Passive viewers (other browsers) receive session:resumed which sets
        // streamingSessionId but not isStreaming, so we must also check isStreaming.
        startStreaming(data.sessionId, data.messageId);
      } else if (state.streamingSessionId === 'pending') {
        // Update sessionId without resetting segments (preserves thinking content)
        updateStreamingSessionId(data.sessionId);
      }
      // Compaction phase is over once real content arrives
      if (useChatStore.getState().compactionPhase !== null) {
        useChatStore.setState({ compactionPhase: null });
      }
      // Auto-resolve stale blocking cards when generation resumes. Codex async
      // questions stay open while Codex works and require an explicit answer.
      autoResolveStaleInteractiveSegments();

      // Story 37.11: a canonical (provisional === false) block FINALIZES the provisional text segment in
      // place. It runs through revealSegment (which flushes buffered text first) so it lands right after
      // the provisional segment exists → in-place replace, never a duplicate.
      // SDK engine: strip provisional (SDK text is always authoritative) but KEEP messageId — the server
      // tags every delta of one text block with the same id, and the store re-attaches a delta to its
      // block's segment by id when a tool/thinking card (e.g. background subagent activity) interleaves
      // mid-block. CLI engine: forward all three for provisional/canonical finalize + block separation.
      const isSDK = useChatStore.getState().streamingEngineMode !== 'cli';
      debugLog.cliLog('recv-text', { len: data.content.length, provisional: data.provisional, messageId: data.messageId, preview: data.content.slice(0, 60) });
      if (data.provisional === false) {
        revealSegment(() => appendStreamingContent(data.content, false, data.messageId));
      } else {
        enqueueChunk(data.content, isSDK ? undefined : data.provisional, data.messageId);
      }
    };

    /**
     * Auto-resolve interactive segments still in 'waiting' status.
     * During reconnect buffer replay, permission:request events recreate cards
     * as 'waiting', but subsequent events prove the SDK already continued.
     * Called only from the main-turn message:chunk path — background traffic
     * (background:waiting, task notifications, subagent tool cards) is not
     * evidence the turn moved past a parked question, so it must not call this.
     * Codex async questions are non-blocking: later text does not answer them.
     */
    const autoResolveStaleInteractiveSegments = () => {
      const segments = useChatStore.getState().streamingSegments;
      const hasStale = segments.some(
        (s) => s.type === 'interactive' && s.status === 'waiting' &&
               s.toolCall?.input?.codexAsync !== true
      );
      if (!hasStale) return;

      const updated = segments.map((seg) => {
        if (seg.type === 'interactive' && seg.status === 'waiting' &&
            seg.toolCall?.input?.codexAsync !== true) {
          return {
            ...seg,
            status: 'responded' as InteractiveStatus,
            response: i18n.t('notification:streaming.respondedBeforeReconnect'),
          };
        }
        return seg;
      });
      useChatStore.setState({ streamingSegments: updated });
    };

    // Handle stream completion
    const handleComplete = async (data: Message) => {
      // Flush any buffered chunks before completing.
      flushChunkQueue();

      // Update streamingSessionId with the actual sessionId from result
      // (SDK doesn't send 'init' message, so sessionId only comes in 'result')
      const chatState = useChatStore.getState();
      debugLog.stream('message:complete', {
        sessionId: data.sessionId,
        isStreaming: chatState.isStreaming,
        streamingSessionId: chatState.streamingSessionId,
        segmentCount: chatState.streamingSegments.length,
        msgCount: useMessageStore.getState().messages.length,
        hasUsage: !!data.usage,
      });

      // Safety net: drop completion from a different session (same logic as handleChunk)
      if (data.sessionId) {
        if (chatState.streamingSessionId && chatState.streamingSessionId !== 'pending'
            && chatState.streamingSessionId !== data.sessionId) {
          debugLog.stream('complete dropped: streamingSessionId mismatch', {
            streaming: chatState.streamingSessionId, complete: data.sessionId,
          });
          return;
        }
        if (!chatState.isStreaming) {
          const viewingSessionId = useMessageStore.getState().currentSessionId;
          if (viewingSessionId && viewingSessionId !== data.sessionId) {
            debugLog.stream('complete dropped: viewingSessionId mismatch', {
              viewing: viewingSessionId, complete: data.sessionId,
            });
            return;
          }
        }
      }
      // Update sessionId if not yet set, pending, or empty string (from no-init resume mode)
      // Use updateStreamingSessionId to avoid resetting segments
      if (data.sessionId && (!chatState.streamingSessionId || chatState.streamingSessionId === 'pending')) {
        updateStreamingSessionId(data.sessionId);
      }

      // Update streamingMessageId with the actual message ID from completion
      if (data.id) {
        useChatStore.setState({ streamingMessageId: data.id });
        debugLog.stream('message:complete → set streamingMessageId', { messageId: data.id });
      }

      // Extract metadata from result usage (contextWindow, model, totalCostUSD).
      // Token counts are NOT used here — result usage is cumulative billing data.
      // Accurate per-turn context usage comes from assistant:usage events instead.
      if (data.usage) {
        debugLog.stream('usage from message:complete (metadata only)', {
          contextWindow: data.usage.contextWindow,
          model: data.usage.model,
          totalCostUSD: data.usage.totalCostUSD,
        });
        const existing = useChatStore.getState().contextUsage;
        if (existing) {
          // Merge metadata into existing assistant:usage data
          setContextUsage({
            ...existing,
            contextWindow: data.usage.contextWindow,
            ...mergedCost(existing, data.usage),
            model: data.usage.model ?? existing.model,
            // BS-13: effective codex level rides result usage (codex turns only)
            codexEffort: data.usage.codexEffort ?? existing.codexEffort,
          });
        } else {
          // No assistant:usage received yet — use result data as fallback
          setContextUsage(data.usage);
        }
        if (data.usage.model) {
          useChatStore.getState().setActiveModel(data.usage.model);
        }
      }

      // Don't call completeStreaming() — stream:complete-messages handles it
      // after server confirms JSONL flush.
    };

    // Handle tool call start - add tool segment (skip AskUserQuestion — handled via permission:request)
    const handleToolCall = (data: { id: string; name: string; input?: Record<string, unknown>; startedAt?: number; provisional?: boolean }) => {
      if (data.name === 'AskUserQuestion') {
        debugLog.cliLog('recv-tool-skip', { name: data.name, id: data.id, reason: 'AskUserQuestion' });
        return;
      }
      debugLog.cliLog('recv-tool', { name: data.name, id: data.id, provisional: data.provisional });

      // Reveal the tool card. Synthetic mode: queue it so it bubbles in AFTER the assistant
      // text finishes typing (staggered). Otherwise: flush buffered text first to prevent the
      // response from splitting, then insert immediately (original behavior).
      // Story 37.11/37.20: a CLI grid tool card is provisional (name-only, empty input until the file
      // confirms it). The canonical re-sends with `provisional: false` to FINALIZE it in place (real
      // name+input, badge dropped) — both go through revealSegment so the finalize lands on the same
      // ordered chain as the provisional card (flush buffered text first, then apply).
      const applyTool = () => addStreamingToolCall({
        id: data.id,
        name: data.name,
        input: data.input,
        startedAt: data.startedAt,
        ...(data.provisional !== undefined ? { provisional: data.provisional } : {}),
      });
      revealSegment(applyTool);
    };

    // Handle permission:request event — add interactive segment for permission or question (Story 7.1)
    const handlePermissionRequest = (data: PermissionRequest) => {
      // Flush pending text before interactive/permission segment
      flushChunkQueue();
      // A request means the engine is past compaction and acting — Codex asks before its tool
      // item arrives, so the tool-call clear alone left "compacting" up for the whole wait
      // (SR-A v2 #17).
      if (useChatStore.getState().compactionPhase !== null) useChatStore.setState({ compactionPhase: null });
      const isQuestion = data.toolCall.name === 'AskUserQuestion';
      debugLog.cliLog('recv-permission', {
        permissionId: data.id,
        toolName: data.toolCall.name,
        isQuestion,
        standalone: !!(data as { standalone?: boolean }).standalone,
        hasQuestions: isQuestion && !!(data.toolCall.input?.questions),
        alreadySeen: seenPermissionIds.current.has(data.id),
        segCount: useChatStore.getState().streamingSegments.length,
      });
      // Ignore duplicate requests (reconnect guard)
      if (seenPermissionIds.current.has(data.id)) return;
      seenPermissionIds.current.add(data.id);

      // AskUserQuestion → question card. CLI engine path: no tool:call was emitted, so
      // there is no tool segment to attach to — an INDEPENDENT approval card (the same
      // mechanism AskUserQuestion uses). SDK mode leaves `standalone` falsy and keeps
      // the tool-attached behavior below.
      const card = toInteractiveCard(data);
      if (card) {
        // Ride revealSegment so the card lands AFTER any preceding text (flushed first),
        // not ahead of its own answer.
        revealSegment(() => addInteractiveSegment(card));
        return;
      }

      // Update tool input with enriched data from permission request
      // (e.g. ExitPlanMode's normalizeToolInput injects 'plan' field)
      if (data.toolCall.input) {
        updateStreamingToolCallInput(data.toolCall.id, data.toolCall.input, true);
      }
      // Default: attach permission to existing tool segment
      setToolPermission(data.toolCall.id, data.id);
    };

    // Handle permission:resolved — proactive broadcast from server when another
    // viewer resolves a permission. Includes the actual approve/deny result so
    // this client can update its tool/interactive card to the correct state.
    const handlePermissionResolved = (data: { requestId: string; approved: boolean; interactionType: 'permission' | 'question'; response?: string | string[] | Record<string, string | string[]>; cancelled?: boolean }) => {
      const segments = useChatStore.getState().streamingSegments;
      let changed = false;
      const updated = segments.map((seg) => {
        if (data.interactionType === 'question') {
          // AskUserQuestion — mark as responded with actual answer
          if (seg.type === 'interactive' && seg.id === data.requestId) {
            changed = true;
            // Format response for display
            let displayResponse: string;
            if (typeof data.response === 'string') {
              displayResponse = data.response;
            } else if (Array.isArray(data.response)) {
              displayResponse = data.response.join(', ');
            } else if (data.response && typeof data.response === 'object') {
              displayResponse = Object.values(data.response).flat().join(', ');
            } else if (data.cancelled) {
              // Closed by a stop / the turn's end, not answered anywhere (SR-A v2 #14).
              displayResponse = i18n.t('notification:streaming.aborted');
            } else {
              displayResponse = i18n.t('notification:streaming.respondedInOtherBrowser');
            }
            return { ...seg, status: 'responded' as InteractiveStatus, response: displayResponse };
          }
        } else {
          // Tool permission — update to actual approve/deny result
          if (seg.type === 'tool' && seg.permissionId === data.requestId) {
            changed = true;
            return { ...seg, permissionStatus: data.approved ? 'approved' as const : 'denied' as const };
          }
          // Standalone permission card (CLI engine / Codex) — an interactive
          // segment with interactionType 'permission', not attached to a tool
          // card. Mirror respondToInteractive's terminal state.
          if (seg.type === 'interactive' && seg.id === data.requestId) {
            changed = true;
            return {
              ...seg,
              status: 'responded' as InteractiveStatus,
              approved: data.approved,
            };
          }
        }
        return seg;
      });
      if (changed) {
        useChatStore.setState({ streamingSegments: updated });
      }
    };

    // Handle permission:already-resolved — fallback for race condition where
    // this client clicks approve/deny at nearly the same time as another viewer.
    // By the time this arrives, the local segment is already in a terminal state
    // (respondToInteractive / respondToolPermission set state immediately).
    // The toast informs the user their response was ignored. Its id is the request's, shared
    // with the decisions list's own notice (RU-03.2.2 v2 verify7 신규-A), so an answer from
    // that list while this screen is open shows one toast, not two.
    const handlePermissionAlreadyResolved = (data: { requestId: string }) => {
      toast.info(i18n.t('notification:streaming.alreadyResponded'), { id: alreadyRespondedToastId(data.requestId) });
    };

    // Handle tool input update (for real-time file path display)
    const handleToolInputUpdate = (data: { toolCallId: string; input: Record<string, unknown> }) => {
      updateSegment(() => updateStreamingToolCallInput(data.toolCallId, data.input));
    };

    // Handle tool result - update tool segment status
    const handleToolResult = (data: { toolCallId: string; result: ToolResult; provisional?: boolean }) => {
      updateSegment(() => {
        const { success, output, error, images } = data.result;
        // Story 37.11 (AC4): a provisional grid flip keeps the card live-badged (not finalized early).
        updateStreamingToolCall(data.toolCallId, output ?? error ?? '', !success, data.provisional, images);

        // Auto-resolve interactive segments (e.g., AskUserQuestion) associated
        // with this tool call. During reconnect replay, tool:result arrives for
        // questions that were already answered — mark them as responded.
        // A Codex async question's tool result only queues the question.
        const segments = useChatStore.getState().streamingSegments;
        const staleIdx = segments.findIndex(
          (s) => s.type === 'interactive' && s.status === 'waiting' &&
                 s.toolCall?.input?.codexAsync !== true &&
                 s.toolCall?.id === data.toolCallId
        );
        if (staleIdx !== -1) {
          const updated = [...segments];
          const seg = updated[staleIdx];
          if (seg.type === 'interactive') {
            updated[staleIdx] = {
              ...seg,
              status: 'responded' as InteractiveStatus,
              response: i18n.t('notification:streaming.respondedBeforeReconnect'),
            };
            useChatStore.setState({ streamingSegments: updated });
          }
        }
      });
    };

    // Handle context compaction notification
    const handleCompact = (data: CompactMetadata) => {
      // Story 27.1: cooldown guard removed — messages arrive via WebSocket only
      if (data.phase === 'start') {
        // Accurate begin signal (SDK PreCompact hook / Codex contextCompaction item):
        // compaction is running RIGHT NOW. State flip only — token counts stay as
        // they are until the boundary (or the next usage report) says otherwise.
        useChatStore.setState({ compactionPhase: 'running' });
        revealSegment(() => addSystemSegment(compactionLine(data.trigger), 'compact'));
        return;
      }
      if (data.trigger === 'manual') {
        // Manual boundary: the compaction WAS the turn and it just finished. The
        // pre-compact numbers are stale now — and the grow-only context:estimate
        // guard would pin the ring at them forever. Zero the counts (the ring drops
        // to ~0%); the next turn's exact usage report restores the true size.
        const existing = useChatStore.getState().contextUsage;
        if (existing) {
          setContextUsage({
            ...existing,
            inputTokens: 0,
            outputTokens: 0,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
          });
        }
        useChatStore.setState({ compactionPhase: null });
        revealSegment(() => addSystemSegment(compactionLine('manual', true), 'compact'));
        return;
      }
      // Auto boundary: compaction happened MID-TURN and the real response follows.
      // Show the actual pre-compact token count from the SDK (the real context size
      // when compact was triggered); the post-compact usage reports correct it down.
      if (data.preTokens > 0) {
        const existing = useChatStore.getState().contextUsage;
        const contextWindow = existing?.contextWindow ?? 0;
        setContextUsage({
          inputTokens: data.preTokens,
          outputTokens: existing?.outputTokens ?? 0,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          totalCostUSD: existing?.totalCostUSD ?? 0,
          costUnknown: existing?.costUnknown,
          contextWindow,
          model: existing?.model,
          codexEffort: existing?.codexEffort,
        });
      }
      // One compaction, one line: the start signal (PreCompact hook / Codex item) already
      // added it, and this boundary is the same compaction finishing (SR-A v2 #16). A boundary
      // with no start before it (an engine that sends only the boundary) still adds it.
      // The boundary is the compaction's end: from here the indicator says the reply is being
      // rebuilt, whatever the turn showed before (RU-03.2.1 v2 verify45 신규-A).
      const startShown = useChatStore.getState().compactionPhase === 'running';
      useChatStore.setState({ compactionPhase: 'done' });
      if (!startShown) revealSegment(() => addSystemSegment(compactionLine(data.trigger), 'compact'));
    };

    // Handle tool:progress — update elapsed time on existing tool segment
    const handleToolProgress = (data: { toolUseId: string; elapsedTimeSeconds: number; toolName: string }) => {
      updateSegment(() => updateToolProgress(data.toolUseId, data.elapsedTimeSeconds));
    };

    // Story 32.7: handle generation:progress — store the transient CLI "↓ N tokens · Ns"
    // signal. Live-only (not buffered/replayed); cleared by start/complete/abort.
    // getState() avoids adding to the effect's dependency array (matches handleSessionForked).
    const handleGenerationProgress = (data: { tokens: number; elapsedSeconds: number; thinking?: boolean }) => {
      useChatStore.getState().setGenerationProgress(data);
    };

    // Story 36.2: handle cli:phase — store the transient CLI boot/inject phase
    // (launching/submitting/waiting/null). Live-only, same lifecycle as generation:progress.
    const handleCliPhase = (data: { phase: 'launching' | 'submitting' | 'waiting' | null }) => {
      useChatStore.getState().setCliPhase(data.phase);
    };

    // Soft CLI screen-stall signal — the server's screen-frame watchdog says the reconstructed CLI
    // screen has shown no change for the configured window (looks frozen). Advisory: the UI surfaces
    // a "looks stuck — Stop?" affordance; no auto-abort. Cleared when the screen moves / turn ends,
    // and reset locally on completeStreaming/abortStreaming alongside cliPhase.
    const handleScreenStall = (data: { sessionId: string; stalled: boolean }) => {
      useChatStore.getState().setCliScreenStalled(data.stalled);
    };

    const handleBackgroundWaiting = (data: { sessionId: string; waiting: boolean; pendingCount: number; waitingElapsedMs?: number }) => {
      const viewingSessionId = useMessageStore.getState().currentSessionId;
      if (viewingSessionId && data.sessionId !== viewingSessionId) return;
      useChatStore.getState().setBackgroundWaiting(data.waiting, data.pendingCount, data.waitingElapsedMs);
    };

    // Handle system:task-notification — add task notification segment
    const handleTaskNotification = (data: TaskNotificationData) => {
      revealSegment(() => addTaskNotification(data));
    };

    // Handle tool:summary — add tool summary segment
    const handleToolSummary = (data: { summary: string; precedingToolUseIds: string[] }) => {
      revealSegment(() => addToolSummary(data.summary, data.precedingToolUseIds));
    };

    // Handle system:notice — engine status line (API retry, refusal fallback)
    const handleEngineNotice = (data: EngineNotice) => {
      revealSegment(() => addEngineNotice(data));
    };

    // Handle result:error — add result error segment before completion
    const handleResultError = (data: { subtype: string; errors?: string[]; totalCostUSD?: number; numTurns?: number; result: string; sessionId?: string }) => {
      if (isOtherConversation(data.sessionId)) return;
      revealSegment(() => addResultError(data));
    };

    // Handle session:created / session:resumed — earliest streaming signal from server.
    // For the active sender (browser A), sendMessage already set isStreaming=true, so we
    // just update the sessionId. For passive viewers (browser B), this is the first
    // reliable signal that a stream exists — start streaming here so all subsequent
    // events (tool:call, permission:request, message:chunk) render correctly.
    const handleSessionInit = (data: { sessionId: string; provisionalSessionId?: string; model?: string; engineMode?: 'sdk' | 'cli'; provider?: 'claude' | 'codex'; codexSettings?: CodexSessionSettings }) => {
      const state = useChatStore.getState();
      const viewingSessionId = useMessageStore.getState().currentSessionId;
      // A birth that names the provisional key it moved the stream off answers
      // directly whether it is THIS page's unborn conversation being born — also
      // for a page that joined the live stream after another surface sent the
      // first message (board / dashboard launcher), where the join's replay
      // marked the conversation restored and this page never streamed itself
      // (RU-03.1 v2 #21). A previous conversation's late init names another key.
      const isBirthOfViewed = !!viewingSessionId && data.provisionalSessionId === viewingSessionId;
      // Without that field (an older server) only an optimistic Codex birth can
      // mint an id different from the page; restored or already-born streams
      // must reject a previous session's init.
      const canRekeyBirth = data.provisionalSessionId !== undefined
        ? isBirthOfViewed
        : data.provider === 'codex' && state.isStreaming &&
          !state.codexSettingsRestored && state.streamingMessageId !== 'restoring' &&
          (!state.streamingSessionId || state.streamingSessionId === 'pending' || state.streamingSessionId === viewingSessionId);
      if (viewingSessionId && viewingSessionId !== data.sessionId && !canRekeyBirth && state.forkedSessionId !== data.sessionId) return;
      debugLog.stream('session:init', {
        sessionId: data.sessionId,
        model: data.model,
        engineMode: data.engineMode,
        provider: data.provider,
        currentStreamingSessionId: state.streamingSessionId,
        isStreaming: state.isStreaming,
      });
      // Story 41.4: provider wins over engineMode. On a codex stream engineMode
      // still carries the Claude transmission preference (two-axis vocabulary) —
      // applying it would route rendering into the CLI-mirror paths, so skip it.
      // A payload naming 'claude' is recorded too: only then can a claude
      // session be distinguished from one still sitting at the reset default.
      if (data.provider) useChatStore.getState().resolveSessionProvider(data.provider);
      if (data.provider === 'codex') {
        useChatStore.setState({ streamingEngineMode: null });
      } else if (data.engineMode) {
        useChatStore.setState({ streamingEngineMode: data.engineMode });
      }
      if (!state.streamingSessionId) {
        startStreaming(data.sessionId, 'pending');
      } else if (state.streamingSessionId === 'pending') {
        updateStreamingSessionId(data.sessionId);
      }
      // Story 41.4: foreign-minted session id (codex birth — the Hammoc id IS
      // the codex threadId). The page still sits on the stale preallocated
      // UUID; hand the real id to ChatPage for a replace-navigation, or a
      // refresh of the unborn URL finds no record. Claude engines always
      // honor the preallocated id, so this stays a codex-only path.
      const pageSession = useMessageStore.getState().currentSessionId;
      if (pageSession && data.sessionId !== pageSession && (state.isStreaming || isBirthOfViewed)) {
        // The waiting-UI delay timer may have seeded streamingSessionId with
        // the stale preallocated UUID (not 'pending'), which the branches
        // above deliberately leave alone — rekey it here so stream state and
        // ChatPage's session-switch guard follow the real id.
        if (useChatStore.getState().streamingSessionId !== data.sessionId) {
          updateStreamingSessionId(data.sessionId);
        }
        useChatStore.setState({ rekeyedSessionId: data.sessionId });
      }
      if (data.codexSettings) {
        restoreCodexRuntimeSettings(data.codexSettings);
      }
    };

    // Handle context usage update from result message (cumulative billing data + model info)
    const handleContextUsage = (data: ChatUsage) => {
      debugLog.stream('context:usage received', {
        inputTokens: data.inputTokens,
        outputTokens: data.outputTokens,
        cacheCreationInputTokens: data.cacheCreationInputTokens,
        cacheReadInputTokens: data.cacheReadInputTokens,
        model: data.model,
        totalCostUSD: data.totalCostUSD,
      });
      // Only use result usage for model extraction and cost tracking;
      // context window percentage comes from assistant:usage instead
      if (data.model) {
        useChatStore.getState().setActiveModel(data.model);
      }
      // Merge cost/model from result into existing contextUsage (token counts come from assistant:usage)
      const existing = useChatStore.getState().contextUsage;
      // A restored runtime echo may precede the first token seed and has no counts yet.
      if (existing && (existing.contextWindow > 0 || existing.inputTokens + existing.outputTokens + existing.cacheCreationInputTokens + existing.cacheReadInputTokens > 0)) {
        setContextUsage({
          ...existing,
          // A re-entry seed reaching a screen that knows the cost (reconnect) keeps it.
          ...mergedCost(existing, data),
          model: data.model ?? existing.model,
          codexEffort: data.codexEffort ?? existing.codexEffort,
          rateLimit: data.rateLimit ?? existing.rateLimit,
        });
      } else {
        setContextUsage({
          ...data,
          ...(data.model ?? existing?.model ? { model: data.model ?? existing?.model } : {}),
          ...(data.codexEffort ?? existing?.codexEffort ? { codexEffort: data.codexEffort ?? existing?.codexEffort } : {}),
        });
      }
    };

    // Handle assistant message usage (per-turn snapshot for context window tracking)
    const handleAssistantUsage = (data: { inputTokens: number; outputTokens: number; cacheCreationInputTokens: number; cacheReadInputTokens: number }) => {
      const totalContext = data.inputTokens + data.cacheCreationInputTokens + data.cacheReadInputTokens;
      debugLog.stream('assistant:usage received', {
        inputTokens: data.inputTokens,
        cacheCreationInputTokens: data.cacheCreationInputTokens,
        cacheReadInputTokens: data.cacheReadInputTokens,
        totalContext,
      });
      // Build ChatUsage from assistant message data + existing context usage for cost/model
      const existing = useChatStore.getState().contextUsage;
      setContextUsage({
        inputTokens: data.inputTokens,
        outputTokens: data.outputTokens,
        cacheCreationInputTokens: data.cacheCreationInputTokens,
        cacheReadInputTokens: data.cacheReadInputTokens,
        totalCostUSD: existing?.totalCostUSD ?? 0,
        costUnknown: existing?.costUnknown,
        contextWindow: existing?.contextWindow ?? 0,
        model: existing?.model,
        codexEffort: existing?.codexEffort,
      });
    };

    // Handle context estimate from server (updates between assistant messages, e.g. after tool results)
    const handleContextEstimate = (data: { estimatedTokens: number; contextWindow: number }) => {
      debugLog.stream('context:estimate received', data);
      const existing = useChatStore.getState().contextUsage;
      // Only update if estimate is higher than current display (context only grows between compactions)
      const currentTotal = existing
        ? existing.inputTokens + existing.cacheCreationInputTokens + existing.cacheReadInputTokens
        : 0;
      if (data.estimatedTokens > currentTotal) {
        setContextUsage({
          // The estimate is a TOTAL — the split buckets are unknown from here on,
          // not zero. estimatedSplit makes the display say "estimating" for them
          // (the next exact usage report replaces this whole object and clears it).
          inputTokens: data.estimatedTokens,
          outputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          estimatedSplit: true,
          totalCostUSD: existing?.totalCostUSD ?? 0,
          costUnknown: existing?.costUnknown,
          // 0 is the server's "window not learned yet" sentinel (SDK mode learns it
          // only from the turn-end result) — never overwrite a known window with it,
          // or the ring vanishes mid-turn until the result restores it.
          contextWindow: data.contextWindow || existing?.contextWindow || 0,
          model: existing?.model,
          codexEffort: existing?.codexEffort,
        });
      }
    };

    // Handle stream:status — server tells us if a background stream exists
    const handleStreamStatus = (data: { active: boolean; sessionId: string; permissionMode?: PermissionMode; historyLoadFailed?: boolean; historyPending?: boolean; provider?: 'claude' | 'codex'; codexSettings?: CodexSessionSettings; lastResultError?: ResultErrorData; claudeModel?: string; claudeEffort?: ThinkingEffort; runnerOwner?: { instanceId: string; displayName?: string } | null; runnerTurn?: boolean }) => {
      const chatState = useChatStore.getState();
      debugLog.stream('stream:status', {
        active: data.active,
        sessionId: data.sessionId,
        isStreaming: chatState.isStreaming,
        streamingSessionId: chatState.streamingSessionId,
        segmentCount: chatState.streamingSegments.length,
        hadTimeout: !!reconnectTimeoutId,
        msgCount: useMessageStore.getState().messages.length,
      });

      // Story 66.4 (SM decision 5): the join's status no longer ends loading — only
      // the conversation's history (stream:history, even an empty one), a turn end's
      // or a failure does. The old rule let a running turn's join, whose history comes
      // after the status, draw the new-session view over a conversation with history
      // (and a send from it skipped resume). historyPending = the history follows;
      // historyLoadFailed (an idle join could not read the transcript) = the
      // retryable error state, unless the screen already shows the conversation.
      // Only for the currently viewed session to avoid rapid-switch races.
      const msgStore = useMessageStore.getState();
      if (msgStore.currentSessionId && msgStore.currentSessionId !== data.sessionId) return;
      // The join's answer carries the conversation's runner owner (RU-03.2.1 v2 verify23 #29);
      // the other senders of stream:status leave it out, and the value stands.
      if (data.runnerOwner !== undefined) {
        useSessionStore.getState().setViewedRunnerOwner({ sessionId: data.sessionId, owner: data.runnerOwner });
      }
      if (data.provider) useChatStore.getState().resolveSessionProvider(data.provider);
      if (data.codexSettings) {
        restoreCodexRuntimeSettings(data.codexSettings);
      }
      restoreClaudeSelection(data);
      if (msgStore.currentSessionId === data.sessionId) {
        if (data.historyLoadFailed) {
          msgStore.setLoadError(data.sessionId, 'server');
        } else if (data.historyPending) {
          msgStore.markHistoryLoading(data.sessionId);
          if (data.active) historyAfterReplay = { sessionId: data.sessionId, turn: useChatStore.getState().streamCompleteCount };
        } else if (!isHistorySettled(msgStore.loadState)) {
          // A join answers with its history first or says it follows — a status
          // with neither is a turn-start signal (or a server breaking that rule):
          // loading stands, and the watchdog covers a history that never comes.
          debugLog.stream('stream:status before the history — still loading', { sessionId: data.sessionId, loadState: msgStore.loadState });
        }
      }

      // Clear reconnect timeout if set (Task 3)
      if (reconnectTimeoutId) {
        clearTimeout(reconnectTimeoutId);
        reconnectTimeoutId = null;
      }

      if (data.active) {
        // Auto-exit branch viewer when streaming starts (AC: 8)
        if (useChatStore.getState().isBranchViewerMode) {
          useChatStore.getState().exitBranchViewer({ skipEmit: true });
        }
        // Clear seen permissions so replayed permission:request events are processed
        seenPermissionIds.current.clear();
        // Clear any pending text chunks from a previous buffer replay to prevent
        // doubled text when multiple session:join → stream:status cycles occur
        // (e.g., React Strict Mode double-mount or rapid navigation)
        clearChunkQueue();
        debugLog.stream('DEDUP stream:status ACTIVE → before restoreStreaming', {
          sessionId: data.sessionId,
          msgCount: useMessageStore.getState().messages.length,
          msgTypes: useMessageStore.getState().messages.map(m => m.type),
          prevIsStreaming: chatState.isStreaming,
          prevSegCount: chatState.streamingSegments.length,
        });
        // If we were already streaming (reconnection during active chain),
        // fetch history to pick up intermediate turns completed while disconnected.
        // Without this, chain turns that completed in the background are never
        // loaded — only the active turn's buffer replay arrives via WebSocket.
        // Only on RECONNECTION: streamingSessionId is already set to the real
        // session ID from a prior restoreStreaming/startStreaming. On initial
        // stream start (sendMessage → session:join), streamingSessionId is null
        // or 'pending' — fetching now would get stale JSONL that doesn't yet
        // reflect the new branch (e.g., edit creates branch but SDK hasn't written it).
        // Story 27.1: stream:history already delivers buffer messages on session:join.
        // No intermediate fetch needed — session:join handler sends current buffer state.
        restoreStreaming(data.sessionId);
        // The open turn's owner, as the server knows it (RU-15.2 v2 verify24 신규-A).
        // The join names the live turn's own pick first (#58 — RU-01.2.1 v2 verify53).
        useChatStore.setState({ streamingRunnerTurn: data.runnerTurn, streamingTurnModelPicked: !!data.claudeModel });
        // Apply the stream's actual permission mode (overrides local preference)
        if (data.permissionMode) {
          const prevMode = useChatStore.getState().permissionMode;
          if (prevMode !== data.permissionMode) {
            debugLogger.info('PERM-TRACE stream-status apply (live engine)', { sessionId: data.sessionId, prev: prevMode, mode: data.permissionMode });
          }
          useChatStore.setState({ permissionMode: data.permissionMode, permissionTouched: true });
        }
        debugLog.stream('stream:status ACTIVE → restored', {
          msgCount: useMessageStore.getState().messages.length,
        });
        debugLog.stream('stream:status → restored', { sessionId: data.sessionId });
      } else {
        // Apply per-session permission mode if provided (always policy — restores saved mode)
        if (data.permissionMode) {
          const prevMode = useChatStore.getState().permissionMode;
          if (prevMode !== data.permissionMode) {
            debugLogger.info('PERM-TRACE stream-status apply (ledger restore)', { sessionId: data.sessionId, prev: prevMode, mode: data.permissionMode });
          }
          useChatStore.setState({ permissionMode: data.permissionMode, permissionTouched: true });
        }
        // Stream not active — if we were streaming, the stream completed during disconnect.
        // Clean up stale streaming state and fetch authoritative history.
        if (chatState.isStreaming) {
          const hadSegments = chatState.streamingSegments.length > 0;
          flushChunkQueue();
          debugLog.stream('stream:status → completing stale stream', {
            sessionId: data.sessionId,
            hadSegments,
          });
          completeStreaming();
        } else {
          debugLog.stream('stream:status → inactive, no-op (not streaming)');
        }
        // The server's word on whether the session's latest turn ended on an
        // error card — kept there until the next turn starts, so the card is
        // back after leaving the session, and a turn that ran while this tab
        // was away replaces a card it still shows.
        useChatStore.setState({ lastResultError: data.lastResultError ?? null });
      }
    };

    // Handle stream:detached — another browser took over or user aborted
    const handleStreamDetached = (data: { sessionId: string; reason: string }) => {
      const chatState = useChatStore.getState();
      const viewingSessionId = useMessageStore.getState().currentSessionId;
      debugLog.stream('stream:detached', {
        reason: data.reason,
        isStreaming: chatState.isStreaming,
        sessionId: data.sessionId,
        viewingSessionId,
      });
      // Ignore detach from a different session (stale event after session switch)
      if (viewingSessionId && data.sessionId !== viewingSessionId) return;

      if (data.reason === 'user-abort') {
        // Keep streaming segments visible until stream:complete-messages arrives
        // with confirmed JSONL data — avoids a flash where messages disappear
        // during the polling window then reappear.
        flushChunkQueue();
        // Story 47.5: capture the turn's identity at ARM time. This timer must only act on the turn
        // it was armed for. A stop followed immediately by a re-send starts a NEW turn, and 10s
        // later this callback would otherwise force-complete THAT turn. Without the salvage below
        // the damage was "the next turn's live view disappears"; WITH the salvage it would also
        // record the next turn's IN-PROGRESS output into history as a finished answer — a defect
        // this story would be introducing, so the guard ships in the same commit as the salvage.
        // (Server-side twin: Story 47.2 put the same identity guard on the stop deadline timer.)
        // No new state is invented: streamingStartedAt is a fresh Date object per turn (reference
        // identity) and streamCompleteCount ticks at every turn boundary (isArmedTurn). Coverage,
        // precisely: a LOCAL re-send ticks the counter (sending is locked while streaming, so the
        // only local path is stop → send), and a takeover while the old turn still RUNS lands here as
        // reason='another-client' → completeStreaming ticks the counter. A turn another
        // client/driver starts during the server's finalize window (ISSUE-122) — the old stream is
        // already 'completed' so the replacement send emits no detach, and finalize skips its
        // confirmed broadcast as stream-replaced — moves neither value by itself: its opening
        // user:message settles this stopped turn first (settleStoppedTurn), which ticks the counter.
        const armedTurn = armTurn();
        // Watchdog: if stream:complete-messages doesn't arrive within 10s
        // (polling timeout 5s + generous margin), force-complete to avoid
        // permanently stuck streaming state.
        const abortWatchdog = setTimeout(() => {
          if (armedStop?.watchdog === abortWatchdog) armedStop = null;
          if (!useChatStore.getState().isStreaming) return;
          if (!isArmedTurn(armedTurn)) {
            debugLog.stream('abort watchdog: turn replaced since arming — no-op');
            return;
          }
          // Story 47.5 (AC1): no confirmed copy arrived, so this turn exists ONLY as live segments.
          // completeStreaming would wipe them and the stop would read as "the button that erases
          // the answer so far". Flush the frame buffer FIRST — the arm-time flush above only covers
          // text up to the abort, and chunks keep arriving during the 10s window (the stop has not
          // reached the engine yet), so skipping this makes the salvage SHORTER than what the user
          // was looking at. Deliberately NOT clearChunkQueue(): the confirmed-copy path may discard
          // buffered text because an authoritative replacement is on its way — here it is not.
          // flushChunkQueue also cancels the pending rAF, so no delayed frame can revive a segment
          // after teardown (the orphaned-bubble shape).
          flushChunkQueue();
          const flushed = useChatStore.getState();
          if (flushed.streamingSegments.length > 0) {
            const salvaged = salvageSegmentsToMessages(flushed.streamingSegments, flushed.streamingMessageId, Date.now());
            if (salvaged.length > 0) {
              debugLog.stream('abort watchdog salvage: preserving un-confirmed turn before teardown', { count: salvaged.length });
              useMessageStore.getState().addMessages(salvaged);
            }
          }
          debugLog.stream('abort watchdog: force-completing after timeout');
          completeStreaming();
        }, 10_000);
        // Clear watchdog when stream:complete-messages arrives.
        // Listener accounting (Story 47.5 — verified, unchanged): one `once` listener is added per
        // stop. `once` self-removes when it fires, so a listener only lingers in a session where the
        // confirmed copy never arrives — including a watchdog that no-op'd on the identity guard —
        // and the very next confirmed copy consumes exactly one of them. Bounded by stop count, and
        // clearTimeout on an already-fired timer is a no-op, so no behavior change is needed here.
        armedStop = { turn: armedTurn, watchdog: abortWatchdog };
        socket.once('stream:complete-messages', () => {
          clearTimeout(abortWatchdog);
          if (armedStop?.watchdog === abortWatchdog) armedStop = null;
        });
      } else {
        // Another client took over — finalize immediately and lock
        if (chatState.isStreaming) {
          flushChunkQueue();
          completeStreaming();
        }
        useChatStore.setState({ isSessionLocked: true });
        toast.warning(i18n.t('notification:streaming.sessionInUseWarning'), {
          id: 'session-locked',
          duration: Infinity,
        });
      }
    };

    // Handle disconnection during streaming
    const handleDisconnect = () => {
      if (reconnectTimeoutId) {
        clearTimeout(reconnectTimeoutId);
        reconnectTimeoutId = null;
      }
      const state = useChatStore.getState();
      debugLog.reconnect('disconnect', {
        isStreaming: state.isStreaming,
        streamingSessionId: state.streamingSessionId,
        segmentCount: state.streamingSegments.length,
        msgCount: useMessageStore.getState().messages.length,
      });
      // Story 57.2: a reconnect is a new socket the server holds no edition for —
      // the next canonical arrives whole, so drop the diff base now.
      setCanonicalBaseline(null);
      // Story 57.3: an earlier-page request on the dead socket never gets answered.
      resetHistoryPrefixRequest();
      // Story 66.4: nor does a history its join said would follow the replay.
      historyAfterReplay = null;
      // Keep streaming state - wait for reconnect
    };

    // Handle successful reconnection mid-stream. The re-join itself is the chat screen's
    // connect handler, once per connection (Story 66.1 — this handler used to send a
    // second session:join); its stream:history / buffer replay carries the turn on. This
    // only arms the give-up watchdog, which that re-join's stream:status clears.
    const handleReconnect = () => {
      // A connection attempt owns one timer; network flaps must not orphan the previous one.
      if (reconnectTimeoutId) {
        clearTimeout(reconnectTimeoutId);
        reconnectTimeoutId = null;
      }
      const state = useChatStore.getState();
      debugLog.reconnect('connect (reconnect handler)', {
        isStreaming: state.isStreaming,
        streamingSessionId: state.streamingSessionId,
        segmentCount: state.streamingSegments.length,
        msgCount: useMessageStore.getState().messages.length,
      });
      if (!state.isStreaming) return;
      const sessionId = state.streamingSessionId
        || useMessageStore.getState().currentSessionId;
      if (sessionId && sessionId !== 'pending') {
        debugLog.reconnect('reconnect watchdog armed', { sessionId });
        // Set timeout — if no stream:status received, assume stream completed.
        // Like the stop watchdog, it acts only on the turn it was armed for — which may be a send
        // whose start stamp the 1s waiting UI has not filled yet (isArmedTurn).
        const armedTurn = armTurn();
        reconnectTimeoutId = setTimeout(() => {
          reconnectTimeoutId = null;
          debugLog.reconnect('timeout fired (10s)', {
            isStreaming: useChatStore.getState().isStreaming,
            sessionId,
          });
          if (!isArmedTurn(armedTurn)) {
            debugLog.reconnect('timeout: turn replaced since arming — no-op');
            return;
          }
          if (useChatStore.getState().isStreaming) {
            // Text a hidden tab buffered (rAF paused) is part of what the user saw — flush it
            // into the segments first, or the salvage below comes out shorter (stop watchdog's rule).
            flushChunkQueue();
            // Give-up path: 10s elapsed with no stream:status. The server emits stream:history and
            // stream:status back-to-back, so "no status received" means "no authoritative copy
            // arrived" either — the in-flight turn exists ONLY as live streamingSegments. Salvage it
            // into the message store BEFORE handleStreamStatus → completeStreaming tears it down,
            // otherwise the whole turn vanishes (the mobile sleep/wake disappearance). addMessages
            // dedups by id and a later authoritative reload (stream:history → setMessages) replaces
            // these, so re-salvage or a late server response can't leave a duplicate.
            const st = useChatStore.getState();
            if (st.streamingSegments.length > 0) {
              const salvaged = salvageSegmentsToMessages(st.streamingSegments, st.streamingMessageId, Date.now());
              if (salvaged.length > 0) {
                debugLog.reconnect('timeout salvage: preserving un-persisted turn before teardown', { count: salvaged.length });
                useMessageStore.getState().addMessages(salvaged);
              }
            }
            // Treat as inactive stream (stream completed or server unreachable)
            handleStreamStatus({ active: false, sessionId });
          }
        }, RECONNECT_TIMEOUT);
      }
    };

    // Handle reconnection failure
    const handleReconnectFailed = () => {
      debugLog.reconnect('reconnect_failed', {
        isStreaming: useChatStore.getState().isStreaming,
      });
      if (useChatStore.getState().isStreaming) {
        clearChunkQueue();
        abortStreaming();
      }
    };

    // Handle server errors — display error message to user instead of silently aborting
    const handleError = (data?: unknown) => {
      const currentIsStreaming = useChatStore.getState().isStreaming;
      debugLog.socket('error', { isStreaming: currentIsStreaming, data });

      // Story 59.2: a message that never reached the conversation — its text goes
      // back to this tab's input box, along with its attachments. The server sends the
      // text only to the tab that sent it: an interjection that could not be recorded,
      // and every send or queue add refused before its turn (RU-01.2.1 v2 verify2 #34).
      // How the error itself shows is decided below, as for any other.
      // The refusal is the key, not its text: a message of attachments alone comes back
      // with empty text and still gets its attachments back (RU-03.3 v2 #31).
      const refusal = data && typeof data === 'object' ? (data as { restoreContent?: string; restoreSource?: 'send' | 'chain' }) : undefined;
      if (typeof refusal?.restoreContent === 'string' && (refusal.restoreContent || refusal.restoreSource)) {
        useChatStore.getState().restoreInput(refusal.restoreContent, { refused: true });
      }

      // A refused send also retracts the pending turn; a refused chain item leaves a
      // running turn alone.
      if (data && typeof data === 'object' && (data as { code?: string }).code === ERROR_CODES.INTERJECTION_UNRECORDED) {
        const refused = data as { message: string; restoreSource?: 'send' | 'chain' };
        toast.error(joinServerSentence(refused.message, i18n.language));
        if (refused.restoreSource === 'send') {
          clearChunkQueue();
          abortStreaming();
        }
        return;
      }

      // A refusal of a request other than the turn (a chain item, a rewind, a branch
      // switch) or a non-fatal turn warning: the turn — running or not — is not this
      // error's to end. Its live view, input lock and pending cards stay as they are.
      if (data && typeof data === 'object' && (data as { turnUnaffected?: boolean }).turnUnaffected) {
        toast.error(joinServerSentence((data as { message: string }).message, i18n.language));
        return;
      }

      // Show error message to user if available. Its Korean bracket-particle joining happens
      // where the card is drawn (MessageArea), which also covers the replay and stream:status.
      const card = turnErrorCardOf(data);
      if (card) addResultError(card);

      clearChunkQueue();
      abortStreaming();
    };

    // Handle stream:buffer-replay — process entire buffer as a single batch
    // instead of receiving individual events one by one. This dramatically reduces
    // the number of React re-renders when joining an active streaming session.
    const handleBufferReplay = (data: { sessionId?: string; events: Array<{ event: string; data: unknown }>; turnOpen?: boolean; engineMode?: 'sdk' | 'cli'; provider?: 'claude' | 'codex'; codexSettings?: CodexSessionSettings }) => {
      // Drop replay from a different session (rapid session switch guard)
      if (data.sessionId) {
        const currentSessionId = useChatStore.getState().streamingSessionId
          || useMessageStore.getState().currentSessionId;
        if (currentSessionId && currentSessionId !== data.sessionId) {
          debugLog.stream('stream:buffer-replay dropped: session mismatch', {
            replay: data.sessionId, current: currentSessionId,
          });
          // Clear 'restoring' sentinel to prevent stuck spinner
          if (useChatStore.getState().streamingMessageId === 'restoring') {
            useChatStore.setState({ streamingMessageId: null });
          }
          return;
        }
      }

      // Story 41.4: provider from the replay payload is the refresh-safe engine
      // identity. Codex wins over any engineMode-driven CLI rendering — on a
      // codex stream the payload's engineMode still holds the Claude
      // transmission preference and MUST NOT route codex into CLI paths.
      if (data.provider) {
        useChatStore.getState().resolveSessionProvider(data.provider);
      }
      if (data.codexSettings) {
        restoreCodexRuntimeSettings(data.codexSettings);
      }

      if (!data.events || data.events.length === 0) {
        // Clear 'restoring' sentinel even for empty buffer so spinner disappears
        if (useChatStore.getState().streamingMessageId === 'restoring') {
          useChatStore.setState({ streamingMessageId: null });
        }
        return;
      }

      debugLog.stream('stream:buffer-replay received', { eventCount: data.events.length, sessionId: data.sessionId });

      // Local accumulators — avoid setState per event
      const segments: StreamingSegment[] = [];
      // Initialize sessionId from payload (fallback to store value for robustness)
      let sessionId: string | null = data.sessionId ?? useChatStore.getState().streamingSessionId ?? null;
      let messageId: string | null = null;
      const currentUsage = useChatStore.getState().contextUsage;
      // Token-only events cannot replace the effective runtime model or effort echo.
      const defaultUsage: ChatUsage = {
        inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, totalCostUSD: 0, contextWindow: 0,
        model: data.codexSettings?.model ?? currentUsage?.model,
        codexEffort: data.codexSettings?.effort ?? currentUsage?.codexEffort,
      };
      let contextUsage: ChatUsage | null = null;
      let activeModel: string | null = null;
      let replayEngineMode: 'sdk' | 'cli' | undefined = data.engineMode;
      let compactionPhase: CompactionPhase | null = null;
      let pendingTextBuffer = '';
      // Story 37.11 (AC4): carry the provisional flag through the buffered-text accumulator so a
      // reconnect mid-turn restores the dimmed + live-badged state (until the authoritative reload).
      let pendingTextProvisional: boolean | undefined;
      // Block-stable id of the chunks currently in pendingTextBuffer. Chunks of one text block share
      // one messageId (server contract), so an id change is a block boundary → flush first.
      let pendingTextMessageId: string | undefined;
      // Server ts of the FIRST chunk in pendingTextBuffer (each buffered entry carries `ts`).
      // Used as the segment's createdAt so a rejoin shows the block's real first-output time
      // instead of the replay-processing time.
      let pendingTextStartTs: number | undefined;
      const localSeenPermissionIds = new Set<string>();
      // Track completed turns — when message:complete arrives, convert segments to messages
      const completedMessages: HistoryMessage[] = [];
      let lastResultError: ResultErrorData | null = null;
      // Story BS-32: steer:dropped notices of the still-running turn, applied after the loop.
      let replayDropped: Array<{ id: string; content: string; kind?: 'answer' }> = [];
      // CLI progress restoration (Story 36.2 / 32.7). The server buffers cli:phase and
      // generation:progress like every other event, so re-entering a chat mid-turn can
      // restore the LAST value of each instead of resetting the indicator. Reset on every
      // message:complete so only the still-running turn's progress survives. currentTurnStartTs
      // = the first buffered event of that turn (each entry carries `ts`), used to realign the
      // elapsed clock so it continues instead of restarting at 0 on restore.
      let lastCliPhase: 'launching' | 'submitting' | 'waiting' | null = null;
      let lastBackgroundWaiting: { sessionId: string; waiting: boolean; pendingCount: number; waitingElapsedMs?: number; ts?: number } | null = null;
      let lastGenerationProgress: { tokens: number; elapsedSeconds: number } | null = null;
      let currentTurnStartTs: number | null = null;

      /** True when the authoritative history already holds this task's confirmed card.
       *  toolUseId is the shared identity (TaskNotificationData ↔ HistoryMessage.taskToolUseId).
       *  A ready history lands before buffer-replay on the same socket, so this reads the
       *  settled state for this join. Story 66.4: one still being read lands after it — cut
       *  at the running turn's start, so it holds none of the cards this replay carries. */
      const taskCardInHistory = (toolUseId?: string): boolean => {
        if (!toolUseId) return false;
        const store = useMessageStore.getState();
        // Story 57.3: a multi-turn stream's replay can name a card confirmed BEFORE
        // the history window — the prefix summary lists those.
        return store.messages.some((m) => m.type === 'task_notification' && m.taskToolUseId === toolUseId)
          || !!store.prefixSummary?.taskNotificationToolUseIds.includes(toolUseId);
      };

      /** Flush accumulated text into a text segment */
      const flushText = () => {
        if (pendingTextBuffer.length === 0) return;
        // Canonical flush REPLACES the oldest still-provisional text segment in place (mirrors
        // chatStore.appendStreamingContent). The buffer interleaves blocks, so the right target is the
        // OLDEST provisional — not the last segment (another block's provisional can sit after it).
        if (pendingTextProvisional === false) {
          const idx = segments.findIndex((s) => s.type === 'text' && (s as { provisional?: boolean }).provisional);
          if (idx >= 0) {
            const existingCreatedAt = (segments[idx] as { createdAt?: string }).createdAt;
            segments[idx] = { type: 'text', content: pendingTextBuffer, ...(existingCreatedAt ? { createdAt: existingCreatedAt } : {}) };
            pendingTextBuffer = '';
            pendingTextProvisional = undefined;
            pendingTextMessageId = undefined;
            pendingTextStartTs = undefined;
            return;
          }
        }
        // Block-id re-attach (mirrors chatStore.appendStreamingContent): chunks carrying a messageId
        // re-attach to THEIR block's segment wherever it sits, so a tool card interleaved mid-block
        // (e.g. background subagent activity) doesn't split the text on replay either.
        const matchIdx = pendingTextMessageId
          ? segments.findIndex((s) => s.type === 'text'
              && ((s as { provisional?: boolean }).provisional === true) === (pendingTextProvisional === true)
              && (s as { messageId?: string }).messageId === pendingTextMessageId)
          : -1;
        if (matchIdx >= 0) {
          (segments[matchIdx] as { type: 'text'; content: string }).content += pendingTextBuffer;
        } else {
          // Merge only into a SAME-state, id-compatible trailing text segment; otherwise start a new
          // one. Merging a canonical flush into a provisional segment (or vice-versa) is what left both
          // copies alive; merging across different block ids would glue two genuinely distinct blocks.
          const lastSeg = segments[segments.length - 1];
          const lastSegId = lastSeg ? (lastSeg as { messageId?: string }).messageId : undefined;
          if (lastSeg && lastSeg.type === 'text'
            && Boolean((lastSeg as { provisional?: boolean }).provisional) === Boolean(pendingTextProvisional)
            && (!pendingTextMessageId || !lastSegId || lastSegId === pendingTextMessageId)) {
            (lastSeg as { type: 'text'; content: string }).content += pendingTextBuffer;
            // Keep the block id on the segment so post-replay LIVE deltas of the same block re-attach.
            if (pendingTextMessageId) (lastSeg as { messageId?: string }).messageId = pendingTextMessageId;
          } else {
            segments.push({ type: 'text', content: pendingTextBuffer, ...(pendingTextProvisional ? { provisional: true } : {}), ...(pendingTextMessageId ? { messageId: pendingTextMessageId } : {}), createdAt: new Date(pendingTextStartTs ?? Date.now()).toISOString() });
          }
        }
        pendingTextBuffer = '';
        pendingTextProvisional = undefined;
        pendingTextMessageId = undefined;
        pendingTextStartTs = undefined;
      };

      /** Find a tool segment by toolCallId */
      const findToolSegment = (toolCallId: string) => {
        for (let i = segments.length - 1; i >= 0; i--) {
          const s = segments[i];
          if (s.type === 'tool' && s.toolCall.id === toolCallId) return { seg: s, idx: i };
        }
        return null;
      };

      /** Convert current segments to HistoryMessages (mirrors completeStreaming logic) */
      const convertSegmentsToMessages = () => {
        flushText();
        let pendingThinking: string | undefined;
        const baseTs = Date.now();
        let tsCounter = completedMessages.length;

        for (const seg of segments) {
          const ts = new Date(baseTs + tsCounter++).toISOString();
          if (seg.type === 'thinking') {
            if (pendingThinking && messageId) {
              completedMessages.push({
                id: `${messageId}-thinking-${completedMessages.length}`,
                type: 'assistant',
                content: '',
                timestamp: ts,
                thinking: pendingThinking,
              });
            }
            pendingThinking = seg.content;
          } else if (seg.type === 'user') {
            // A mid-turn steer the turn took (salvageSegmentsToMessages' rule).
            if (seg.dropped) continue;
            if (pendingThinking && messageId) {
              completedMessages.push({
                id: `${messageId}-thinking-${completedMessages.length}`,
                type: 'assistant',
                content: '',
                timestamp: ts,
                thinking: pendingThinking,
              });
            }
            pendingThinking = undefined;
            completedMessages.push({
              id: `${messageId}-user-${completedMessages.length}`,
              type: 'user',
              content: seg.content,
              timestamp: seg.timestamp ?? ts,
            });
          } else if (seg.type === 'text') {
            completedMessages.push({
              id: `${messageId}-text-${completedMessages.length}`,
              type: 'assistant',
              content: seg.content,
              timestamp: ts,
              thinking: pendingThinking,
            });
            pendingThinking = undefined;
          } else if (seg.type === 'tool') {
            completedMessages.push({
              id: `${messageId}-tool-${seg.toolCall.id}`,
              type: 'tool_use',
              content: `Calling ${seg.toolCall.name}`,
              timestamp: ts,
              toolName: seg.toolCall.name,
              toolInput: seg.toolCall.input,
              thinking: pendingThinking,
              ...(seg.status !== 'pending' && seg.toolCall.output !== undefined && {
                toolResult: {
                  success: seg.status === 'completed',
                  output: seg.status === 'completed' ? seg.toolCall.output : undefined,
                  error: seg.status === 'error' ? seg.toolCall.output : undefined,
                  ...(seg.toolCall.images?.length ? { images: seg.toolCall.images } : {}),
                },
              }),
            });
            pendingThinking = undefined;
          } else if (seg.type === 'interactive' && unansweredCodexQuestionAsHistory(seg, ts)) {
            // Still-open Codex question → the transcript's own (open, pinned) shape.
            completedMessages.push(unansweredCodexQuestionAsHistory(seg, ts)!);
            pendingThinking = undefined;
          } else if (seg.type === 'interactive') {
            const toolCallId = seg.toolCall?.id || seg.id;
            let responseStr: string | undefined;
            if (seg.status === 'responded' && seg.response) {
              if (typeof seg.response === 'string') {
                responseStr = seg.response;
              } else if (Array.isArray(seg.response)) {
                responseStr = seg.response.join(', ');
              } else if (typeof seg.response === 'object') {
                responseStr = Object.values(seg.response).flat().join(', ');
              }
            } else if (seg.status === 'responded' && seg.approved !== undefined) {
              // A permission card keeps its outcome as a flag, not as text (RU-03.2.3 v2 #2).
              responseStr = i18n.t(seg.approved ? 'chat:interactive.approved' : 'chat:interactive.rejected');
            }
            completedMessages.push({
              id: `${messageId}-tool-${toolCallId}`,
              type: 'tool_use',
              content: `Calling ${seg.toolCall?.name || 'AskUserQuestion'}`,
              timestamp: ts,
              toolName: seg.toolCall?.name || 'AskUserQuestion',
              toolInput: seg.toolCall?.input,
              thinking: pendingThinking,
              ...(responseStr && { toolResult: { success: true, output: responseStr } }),
            });
            pendingThinking = undefined;
          }
        }
        if (pendingThinking && messageId) {
          completedMessages.push({
            id: `${messageId}-thinking`,
            type: 'assistant',
            content: '',
            timestamp: new Date(baseTs + tsCounter++).toISOString(),
            thinking: pendingThinking,
          });
        }
        // Clear segments for next turn
        segments.length = 0;
      };

      // Process each event in the buffer
      for (const entry of data.events) {
        const { event, data: eventData } = entry;
        // Each buffered entry carries the server timestamp (createStreamEmit stamps `ts`).
        // The first event after the last message:complete marks the running turn's start —
        // used below to restore the elapsed clock without restarting it at 0.
        const entryTs = (entry as { ts?: number }).ts;
        if (currentTurnStartTs === null && typeof entryTs === 'number') {
          currentTurnStartTs = entryTs;
        }

        switch (event) {
          case 'user:message': {
            const d = eventData as { content: string; sessionId: string; timestamp?: string; images?: ImageRef[] };
            if (!d.content && !d.images?.length) break;
            // Skip if this user message already exists in history (delivered via stream:history)
            const existingMsgs = useMessageStore.getState().messages;
            const ownIndex = d.timestamp ? existingMsgs.findIndex(
              m => m.type === 'user' && m.timestamp === d.timestamp && m.content === d.content.trim()
            ) : -1;
            // Same judgment as the live echo (RU-03.1 v2 verify29 신규-A): a real compaction
            // command restores the compacting line, never a bubble. The conversation is what
            // came before this echo — a reconnect replays onto a list that keeps the echo's own
            // bubble, which is not an earlier conversation (RU-03.1 v2 verify30 잔여).
            const messagesBefore = ownIndex === -1 ? existingMsgs.length : ownIndex;
            const existingConversation = messagesBefore > 0 || completedMessages.length > 0;
            if (isCompactionCommand(d.content, useChatStore.getState().currentSessionProvider, existingConversation)) {
              compactionPhase = 'running';
              break;
            }
            if (ownIndex === -1) {
              useMessageStore.getState().addUserMessage(d.content, d.images, d.timestamp);
            }
            break;
          }
          case 'user:steered': {
            // Mid-turn steered message — restore at its buffered position
            // among the streaming segments (not into the history list).
            const d = eventData as { content: string; timestamp?: string; steerId?: string };
            if (!d.content) break;
            flushText();
            segments.push({
              type: 'user',
              content: d.content,
              ...(d.timestamp ? { timestamp: d.timestamp } : {}),
              ...(d.steerId ? { steerId: d.steerId } : {}),
            });
            break;
          }
          case 'steer:dropped': {
            // Story BS-32 — applied through the store after the loop, so a tab that
            // already restored this steer before reconnecting does not restore it twice.
            replayDropped.push(...(eventData as { steers: Array<{ id: string; content: string }> }).steers);
            break;
          }
          case 'answer:undelivered': {
            // RU-08 v2 #9 — same store path as steer:dropped (restore once per answer).
            replayDropped.push(...(eventData as { answers: Array<{ id: string; content: string }> }).answers
              .map((a) => ({ ...a, kind: 'answer' as const })));
            break;
          }
          case 'session:created':
          case 'session:resumed': {
            const d = eventData as { sessionId: string; model?: string; engineMode?: 'sdk' | 'cli' };
            sessionId = d.sessionId;
            if (d.model) activeModel = d.model;
            if (d.engineMode) replayEngineMode = d.engineMode;
            break;
          }
          case 'message:chunk': {
            const d = eventData as StreamChunk;
            if (!sessionId && d.sessionId) sessionId = d.sessionId;
            if (!messageId && d.messageId) messageId = d.messageId;
            compactionPhase = null;
            // Story 37.11 + reconnect parity: the buffer INTERLEAVES provisional (screen-scrape) and
            // canonical (file) text across blocks. Accumulate same-state chunks; when the provisional
            // flag flips, flush first so each flush is purely one or the other. flushText() then routes a
            // canonical flush to REPLACE the oldest still-provisional text in place (drop its badge) —
            // mirrors chatStore.appendStreamingContent. A plain "last segment" replace missed the right
            // block when another block's provisional was interleaved after it, leaving the provisional +
            // canonical copies BOTH alive ("sleep/wake 후 잠정+정본 둘 다 남는" 재연결 중복).
            const incomingProv = d.provisional === false ? false : (d.provisional ? true : undefined);
            // A provisional-state flip OR a block-id change is a boundary — flush so each flush is
            // purely one state and one block (the id routes it back to its own segment).
            if (pendingTextBuffer.length > 0 && (pendingTextProvisional !== incomingProv || pendingTextMessageId !== d.messageId)) {
              flushText();
            }
            // Remember the block's first-chunk server time before appending (flush resets it).
            if (pendingTextBuffer.length === 0 && typeof entryTs === 'number') {
              pendingTextStartTs = entryTs;
            }
            pendingTextProvisional = incomingProv;
            pendingTextMessageId = d.messageId;
            pendingTextBuffer += d.content;
            break;
          }
          case 'thinking:chunk': {
            const d = eventData as { content: string; provisional?: boolean; messageId?: string };
            flushText();
            compactionPhase = null;
            // reconnect parity (Story 37.11): a canonical thinking chunk FINALIZES the matching provisional
            // ∴-scrape preview IN PLACE (replace + drop badge). Because the buffer interleaves blocks, the
            // target is the OLDEST still-provisional thinking (findIndex) — not the last segment — mirroring
            // chatStore.addStreamingThinking. Same-state chunks merge into the trailing thinking; else a new
            // card. The old "last segment" check left the provisional + canonical thinking BOTH alive.
            if (d.provisional === false) {
              const idx = segments.findIndex((s) => s.type === 'thinking' && (s as { provisional?: boolean }).provisional);
              if (idx >= 0) {
                segments[idx] = { type: 'thinking', content: d.content };
              } else {
                const lastSeg = segments[segments.length - 1];
                if (lastSeg && lastSeg.type === 'thinking' && !(lastSeg as { provisional?: boolean }).provisional) {
                  (lastSeg as { type: 'thinking'; content: string }).content += d.content;
                } else {
                  segments.push({ type: 'thinking', content: d.content });
                }
              }
            } else {
              // Block-id re-attach (mirrors chatStore.addStreamingThinking): a chunk carrying a
              // messageId re-attaches to ITS block's segment wherever it sits — a tool card
              // interleaved mid-block doesn't split the thinking card on replay either. The segment
              // keeps the id so post-replay LIVE deltas of the same block re-attach seamlessly.
              const matchIdx = d.messageId
                ? segments.findIndex((s) => s.type === 'thinking'
                    && ((s as { provisional?: boolean }).provisional === true) === (d.provisional === true)
                    && (s as { messageId?: string }).messageId === d.messageId)
                : -1;
              if (matchIdx >= 0) {
                (segments[matchIdx] as { type: 'thinking'; content: string }).content += d.content;
              } else {
                const lastSeg = segments[segments.length - 1];
                const lastSegId = lastSeg ? (lastSeg as { messageId?: string }).messageId : undefined;
                if (lastSeg && lastSeg.type === 'thinking'
                  && Boolean((lastSeg as { provisional?: boolean }).provisional) === Boolean(d.provisional)
                  && (!d.messageId || !lastSegId || lastSegId === d.messageId)) {
                  (lastSeg as { type: 'thinking'; content: string }).content += d.content;
                  if (d.messageId) (lastSeg as { messageId?: string }).messageId = d.messageId;
                } else {
                  segments.push({ type: 'thinking', content: d.content, ...(d.provisional ? { provisional: true } : {}), ...(d.messageId ? { messageId: d.messageId } : {}) });
                }
              }
            }
            break;
          }
          case 'tool:call': {
            const d = eventData as { id: string; name: string; input?: Record<string, unknown>; startedAt?: number; provisional?: boolean };
            if (d.name === 'AskUserQuestion') break;
            flushText();
            // Live parity (chatStore.addStreamingToolCall): a tool call ends the compaction phase (SR-A v2 #17).
            compactionPhase = null;
            // Mirror chatStore.addStreamingToolCall (Story 37.11/37.21): a NON-provisional (canonical)
            // tool call FINALIZES the matching provisional card IN PLACE (prefer exact synthId, else the
            // oldest still-provisional tool), keeping its id + status. Without this, a reconnect mid-turn
            // rebuilt every CLI tool as TWO cards — friendly provisional + real canonical — and the
            // completion (tool:result, which binds by id) attached to only ONE, leaving the other stuck
            // spinning forever (the "Read 초록인데 카드 spinner" reconnect symptom).
            if (!d.provisional) {
              let idx = segments.findIndex((s) => s.type === 'tool' && (s as { provisional?: boolean }).provisional === true && s.toolCall.id === d.id);
              if (idx < 0) idx = segments.findIndex((s) => s.type === 'tool' && (s as { provisional?: boolean }).provisional === true);
              if (idx >= 0) {
                const seg = segments[idx];
                if (seg.type === 'tool') {
                  seg.toolCall.name = d.name;
                  seg.toolCall.input = d.input;
                  delete (seg as { provisional?: boolean }).provisional; // badge dropped, id + status kept
                }
                break;
              }
            }
            // Dedup: never create a second card for an id already present (defensive).
            if (segments.some((s) => s.type === 'tool' && s.toolCall.id === d.id)) break;
            segments.push({
              type: 'tool',
              toolCall: { id: d.id, name: d.name, input: d.input, startedAt: d.startedAt },
              status: 'pending',
              ...(d.provisional ? { provisional: true } : {}),
            });
            break;
          }
          case 'tool:input-update': {
            const d = eventData as { toolCallId: string; input: Record<string, unknown> };
            const found = findToolSegment(d.toolCallId);
            if (found) {
              found.seg.toolCall.input = { ...found.seg.toolCall.input, ...d.input };
            }
            break;
          }
          case 'tool:result': {
            const d = eventData as { toolCallId: string; result: ToolResult; provisional?: boolean };
            const found = findToolSegment(d.toolCallId);
            if (found) {
              const toolSeg = found.seg as { type: 'tool'; toolCall: StreamingToolCall; status: string; provisional?: boolean };
              toolSeg.toolCall.output = d.result.output ?? d.result.error ?? '';
              toolSeg.status = d.result.success ? 'completed' : 'error';
              // A later result without images must not erase pictures an earlier
              // one delivered — same guard as chatStore.updateStreamingToolCall.
              if (d.result.images?.length) toolSeg.toolCall.images = d.result.images;
              // Story 37.11 + 37.20 (reconnect parity): a provisional grid flip keeps the badge ONLY
              // while the card is STILL provisional. On evaluate-order reconnect the canonical tool:call
              // FINALIZES this card (badge dropped) BEFORE the flip arrives — re-stamping would wrongly
              // re-badge a completed tool. Gate on the card still being provisional, exactly like
              // chatStore.updateStreamingToolCall L769.
              if (d.provisional && toolSeg.provisional === true) toolSeg.provisional = true;
            }
            // Auto-resolve blocking cards only; queuing an async question is not an answer.
            for (const seg of segments) {
              if (seg.type === 'interactive' && seg.status === 'waiting' &&
                  seg.toolCall?.input?.codexAsync !== true && seg.toolCall?.id === d.toolCallId) {
                (seg as { status: string }).status = 'responded';
                (seg as { response?: string }).response = i18n.t('notification:streaming.respondedBeforeReconnect');
              }
            }
            break;
          }
          case 'permission:request': {
            const d = eventData as PermissionRequest;
            if (localSeenPermissionIds.has(d.id)) break;
            localSeenPermissionIds.add(d.id);
            flushText();
            // Live parity (handlePermissionRequest): a request ends the compaction phase (SR-A v2 #17).
            compactionPhase = null;

            // Question / independent approval card — the live handler's conversion.
            const card = toInteractiveCard(d);
            if (card) {
              segments.push({ type: 'interactive', ...card, status: 'waiting' });
              break;
            }
            // Default: attach permission to existing tool segment
            if (d.toolCall.input) {
              const found = findToolSegment(d.toolCall.id);
              if (found) {
                found.seg.toolCall.input = { ...found.seg.toolCall.input, ...d.toolCall.input };
              }
            }
            const toolFound = findToolSegment(d.toolCall.id);
            if (toolFound) {
              (toolFound.seg as { permissionId?: string; permissionStatus?: string }).permissionId = d.id;
              (toolFound.seg as { permissionId?: string; permissionStatus?: string }).permissionStatus = 'waiting';
            }
            break;
          }
          case 'permission:resolved': {
            const d = eventData as { requestId: string; approved: boolean; interactionType: string; response?: string | string[] | Record<string, string | string[]>; cancelled?: boolean };
            for (const seg of segments) {
              if (d.interactionType === 'question' && seg.type === 'interactive' && seg.id === d.requestId) {
                let displayResponse: string;
                if (typeof d.response === 'string') displayResponse = d.response;
                else if (Array.isArray(d.response)) displayResponse = d.response.join(', ');
                else if (d.response && typeof d.response === 'object') displayResponse = Object.values(d.response).flat().join(', ');
                else if (d.cancelled) displayResponse = i18n.t('notification:streaming.aborted');
                else displayResponse = i18n.t('notification:streaming.respondedInOtherBrowser');
                (seg as { status: string }).status = 'responded';
                (seg as { response?: string }).response = displayResponse;
              } else if (seg.type === 'tool' && seg.permissionId === d.requestId) {
                (seg as { permissionStatus?: string }).permissionStatus = d.approved ? 'approved' : 'denied';
              } else if (d.interactionType === 'permission' && seg.type === 'interactive' && seg.id === d.requestId) {
                // Standalone permission card (CLI engine / Codex): without this
                // branch a replayed, already-answered approval resurrects as a
                // clickable 'waiting' card after re-entering the session.
                (seg as { status: string }).status = 'responded';
                (seg as { approved?: boolean }).approved = d.approved;
              }
            }
            break;
          }
          case 'system:compact': {
            // The live handler's three cases (handleCompact), so a replay ends in the state the
            // live screen reached (SR-A v2 #16·#17): a manual boundary is the compaction done, an
            // auto boundary after a start is the same compaction (no second line).
            const d = eventData as CompactMetadata;
            flushText();
            if (d.phase === 'start') {
              compactionPhase = 'running';
              segments.push({ type: 'system', subtype: 'compact', message: compactionLine(d.trigger) });
            } else if (d.trigger === 'manual') {
              compactionPhase = null;
              // Live parity: a manual boundary zeroes the stale pre-compact counts (window,
              // cost, model kept) so the ring drops — a screen that missed the live boundary
              // otherwise keeps the pre-compact ring after the replay (RU-01.1.1 v2 #25).
              const baseUsage: ChatUsage | null = contextUsage ?? useChatStore.getState().contextUsage;
              if (baseUsage) {
                contextUsage = {
                  ...baseUsage,
                  inputTokens: 0,
                  outputTokens: 0,
                  cacheCreationInputTokens: 0,
                  cacheReadInputTokens: 0,
                };
              }
              segments.push({ type: 'system', subtype: 'compact', message: compactionLine('manual', true) });
            } else {
              if (compactionPhase !== 'running') segments.push({ type: 'system', subtype: 'compact', message: compactionLine(d.trigger) });
              compactionPhase = 'done';
            }
            break;
          }
          case 'tool:summary': {
            const d = eventData as { summary: string; precedingToolUseIds: string[] };
            flushText();
            segments.push({ type: 'tool_summary', summary: d.summary, precedingToolUseIds: d.precedingToolUseIds });
            break;
          }
          case 'system:notice': {
            flushText();
            segments.splice(0, segments.length, ...appendEngineNotice(segments, eventData as EngineNotice));
            break;
          }
          // system:task-notification — restore ONLY the cards the authoritative history
          // does not hold yet. A notification this client saw live was confirmed into
          // history by the turn's complete reload; re-adding those would show stale
          // duplicates at the top of the current turn on every reconnect (the reason
          // this used to be an unconditional skip). But a notification that fired while
          // THIS socket was dead (mobile sleep/wake) exists nowhere on this client
          // except this replay: its injected JSONL record lands only after the turn
          // ends, so stream:history cannot carry it yet — the unconditional skip left
          // the card invisible until a leave/re-join. Records without a toolUseId keep
          // the conservative skip (no identity to dedupe on).
          case 'system:task-notification': {
            const d = eventData as TaskNotificationData;
            if (d.toolUseId && !taskCardInHistory(d.toolUseId)) {
              flushText();
              segments.push({
                type: 'task_notification',
                taskId: d.taskId,
                status: d.status,
                outputFile: d.outputFile,
                summary: d.summary,
                toolUseId: d.toolUseId,
              });
            }
            break;
          }
          case 'result:error': {
            const d = eventData as ResultErrorData;
            flushText();
            lastResultError = d;
            segments.push({ type: 'result_error', ...d });
            break;
          }
          case 'error': {
            // RU-03.1 v2 #24: the same card the live handler draws — no toast on replay.
            const card = turnErrorCardOf(eventData);
            if (!card) break;
            flushText();
            lastResultError = card;
            segments.push({ type: 'result_error', ...card });
            break;
          }
          case 'message:complete': {
            const d = eventData as Message;
            if (d.sessionId) sessionId = d.sessionId;
            if (d.id) messageId = d.id;
            if (d.usage) {
              const prev: ChatUsage = contextUsage ?? defaultUsage;
              contextUsage = {
                ...prev,
                contextWindow: d.usage.contextWindow,
                ...mergedCost(prev, d.usage),
                model: d.usage.model ?? prev.model,
                codexEffort: d.usage.codexEffort ?? prev.codexEffort,
                inputTokens: d.usage.inputTokens ?? prev.inputTokens ?? 0,
                outputTokens: d.usage.outputTokens ?? prev.outputTokens ?? 0,
              };
              if (d.usage.model) activeModel = d.usage.model;
            }
            // SR-A v2 #6: the stream is still running past this completion — a background hold
            // expired and the turn went on waiting for its tasks. Nothing confirmed it into the
            // history yet (that happens at the stream's end), so this is not a boundary: like the
            // live handler, keep the answer and the waiting card on screen.
            if (data.turnOpen) break;
            // Reset per-turn identity so next turn doesn't inherit stale ID
            messageId = null;
            // Turn boundary: clear segments from the completed turn so system cards and
            // other transient segments don't carry over to the next turn — the
            // authoritative copies were already delivered via stream:complete-messages.
            // EXCEPT task-notification cards history does not hold yet: their confirmed
            // (injected JSONL) record lands only after the injection turn, and for a
            // socket that was dead at the live emit this replay copy is the only one —
            // clearing it here re-lost the card the case above just restored.
            const carriedTaskCards = segments.filter(
              (s) => s.type === 'task_notification' && !taskCardInHistory(s.toolUseId),
            );
            segments.length = 0;
            segments.push(...carriedTaskCards);
            // Text still accumulating belongs to the finished turn too — left here it would be
            // flushed into the NEXT turn's first segment (or revive the finished answer as live).
            pendingTextBuffer = '';
            pendingTextProvisional = undefined;
            pendingTextMessageId = undefined;
            pendingTextStartTs = undefined;
            replayDropped = [];
            // The just-finished turn's CLI progress is stale. Clear it (and
            // the turn-start marker) so only a still-running next turn restores an indicator.
            lastCliPhase = null;
            lastGenerationProgress = null;
            lastBackgroundWaiting = null;
            currentTurnStartTs = null;
            break;
          }
          case 'context:usage': {
            const d = eventData as ChatUsage;
            if (d.model) activeModel = d.model;
            const prevCtx: ChatUsage = contextUsage ?? defaultUsage;
            contextUsage = {
              ...prevCtx,
              ...mergedCost(prevCtx, d),
              model: d.model ?? prevCtx.model,
              codexEffort: d.codexEffort ?? prevCtx.codexEffort,
              rateLimit: d.rateLimit ?? prevCtx.rateLimit,
            };
            break;
          }
          case 'assistant:usage': {
            const d = eventData as { inputTokens: number; outputTokens: number; cacheCreationInputTokens: number; cacheReadInputTokens: number };
            const prevAu: ChatUsage = contextUsage ?? defaultUsage;
            contextUsage = {
              inputTokens: d.inputTokens,
              outputTokens: d.outputTokens,
              cacheCreationInputTokens: d.cacheCreationInputTokens,
              cacheReadInputTokens: d.cacheReadInputTokens,
              totalCostUSD: prevAu.totalCostUSD,
              costUnknown: prevAu.costUnknown,
              contextWindow: prevAu.contextWindow,
              model: prevAu.model,
              codexEffort: prevAu.codexEffort,
            };
            break;
          }
          case 'context:estimate': {
            const d = eventData as { estimatedTokens: number; contextWindow: number };
            const prevCe: ChatUsage = contextUsage ?? defaultUsage;
            const currentTotal = prevCe.inputTokens + prevCe.cacheCreationInputTokens + prevCe.cacheReadInputTokens;
            if (d.estimatedTokens > currentTotal) {
              contextUsage = {
                inputTokens: d.estimatedTokens,
                outputTokens: prevCe.outputTokens,
                cacheCreationInputTokens: 0,
                cacheReadInputTokens: 0,
                totalCostUSD: prevCe.totalCostUSD,
                costUnknown: prevCe.costUnknown,
                contextWindow: d.contextWindow,
                model: prevCe.model,
                codexEffort: prevCe.codexEffort,
              };
            }
            break;
          }
          case 'chain:update': {
            const d = eventData as { sessionId: string; items: PromptChainItem[]; halt?: PromptChainHalt };
            useChainStore.getState().applyUpdate(d.sessionId, d.items, d.halt);
            break;
          }
          // CLI progress indicators (Story 36.2 / 32.7). Unlike tool:progress these ARE
          // replayed — but only as the LAST value (tracked here, applied once after the loop),
          // so re-entering a chat mid-turn restores the live phase/counter instead of a reset
          // spinner. message:complete clears them so a finished turn leaves no indicator.
          case 'cli:phase': {
            lastCliPhase = (eventData as { phase: 'launching' | 'submitting' | 'waiting' | null }).phase;
            break;
          }
          case 'generation:progress': {
            lastGenerationProgress = eventData as { tokens: number; elapsedSeconds: number; thinking?: boolean };
            break;
          }
          case 'background:waiting': {
            const d = eventData as { sessionId: string; waiting: boolean; pendingCount: number; waitingElapsedMs?: number };
            lastBackgroundWaiting = { ...d, ts: entryTs };
            break;
          }
          // Skip tool:progress during replay (only elapsed times, final state is in tool:result)
          // Skip permission:already-resolved (no toast during replay)
          default:
            break;
        }
      }

      // Flush any remaining text
      flushText();

      // Apply accumulated state in a single batch
      const hasCompletedTurns = completedMessages.length > 0;
      const hasActiveSegments = segments.length > 0;

      // Add completed turn messages to message store
      if (hasCompletedTurns) {
        useMessageStore.getState().addMessages(completedMessages);
      }

      // Update chat store — single setState call
      const chatStateUpdate: Record<string, unknown> = {};
      if (hasActiveSegments && useChatStore.getState().isStreaming) {
        // Stream is actively running (server sent active: true) with in-progress segments
        chatStateUpdate.isStreaming = true;
        chatStateUpdate.streamingSessionId = sessionId;
        chatStateUpdate.streamingMessageId = messageId;
        chatStateUpdate.streamingSegments = segments;
        chatStateUpdate.streamingStartedAt = new Date();
        // Story 41.4: provider 'codex' wins — never apply the CLI render mode
        // to a codex stream (engineMode is the Claude transmission setting).
        if (replayEngineMode && data.provider !== 'codex') chatStateUpdate.streamingEngineMode = replayEngineMode;
      } else if (hasActiveSegments && !useChatStore.getState().isStreaming) {
        // Buffer has segments but server said active: false (e.g., abort, completed
        // stream without message:complete). Convert remaining segments to messages
        // instead of entering streaming mode.
        // Ensure messageId exists for ID generation (may be null if no chunks arrived).
        // Use event count as fingerprint so replays of the same buffer produce
        // identical IDs (prevents addMessages dedup failure on session rejoin).
        if (!messageId) {
          // Deterministic fallback: use event count + first/last event types
          // so replays of the same buffer produce identical IDs (dedup safe)
          // while different turns are unlikely to collide.
          const first = data.events[0]?.event ?? '';
          const last = data.events[data.events.length - 1]?.event ?? '';
          messageId = `replay-${sessionId ?? 'unknown'}-${data.events.length}-${first}-${last}`;
        }
        convertSegmentsToMessages();
        if (completedMessages.length > 0) {
          useMessageStore.getState().addMessages(completedMessages);
        }
        chatStateUpdate.streamingMessageId = null;
        chatStateUpdate.streamingSegments = [];
      } else if (hasCompletedTurns) {
        // Buffer only had completed turns (all converted to messages via addMessages).
        // Don't set isStreaming — the stream may have already completed (server sent
        // active: false). Completed turn messages are now in messageStore and should
        // be visible without displayMessages filtering them.
        chatStateUpdate.streamingMessageId = null;
        chatStateUpdate.streamingSegments = [];
      } else {
        // Empty/metadata-only buffer — clear 'restoring' sentinel so spinner disappears.
        chatStateUpdate.streamingMessageId = null;
      }
      if (contextUsage) chatStateUpdate.contextUsage = contextUsage;
      if (activeModel) chatStateUpdate.activeModel = activeModel;
      // The replay is the turn's whole story, so its verdict stands either way — a "compacting"
      // left from before the reconnect must not survive a replay that saw it end (SR-A v2 #17).
      chatStateUpdate.compactionPhase = compactionPhase;
      if (lastResultError) chatStateUpdate.lastResultError = lastResultError;

      // Restore the in-flight CLI progress indicator (Story 36.2 / 32.7). Only when the stream
      // is actually running (server said active:true → restoreStreaming already set isStreaming);
      // a completed/aborted stream leaves these null. Set unconditionally (even to null) so a
      // stale live value can't linger after restore. Realign streamingStartedAt to the running
      // turn's first buffered event so the elapsed clock continues from the real start instead of
      // restarting at 0 (overrides the `new Date()` set in the active-segments branch above).
      if (useChatStore.getState().isStreaming) {
        chatStateUpdate.cliPhase = lastCliPhase;
        chatStateUpdate.generationProgress = lastGenerationProgress;
        if (currentTurnStartTs !== null) {
          chatStateUpdate.streamingStartedAt = new Date(currentTurnStartTs);
        }
      }
      // Restore background-waiting state from the last buffered event (survives sleep/wake)
      if (lastBackgroundWaiting) {
        chatStateUpdate.backgroundWaiting = lastBackgroundWaiting.waiting;
        // RU-03.1 v2 #32: the last frame may be a keep-alive re-emit or a re-raise after a
        // follow-up, not the wait's first verdict; its recorded time minus the wait's
        // server-measured elapsed time is when the wait began. Older servers send no
        // measure: the frame's own time, as before.
        chatStateUpdate.backgroundWaitingSince = lastBackgroundWaiting.waiting
          ? (lastBackgroundWaiting.ts ?? Date.now()) - (lastBackgroundWaiting.waitingElapsedMs ?? 0)
          : null;
        // Stale-meter anchor: the recorded entry time of the LAST waiting emit
        // is the last server-observed sign of life at replay time.
        chatStateUpdate.backgroundLastActivityTs = lastBackgroundWaiting.waiting ? (lastBackgroundWaiting.ts ?? Date.now()) : null;
        chatStateUpdate.backgroundPendingCount = lastBackgroundWaiting.pendingCount;
      }

      // Update seen permission IDs for live event dedup
      for (const id of localSeenPermissionIds) {
        seenPermissionIds.current.add(id);
      }

      if (Object.keys(chatStateUpdate).length > 0) {
        useChatStore.setState(chatStateUpdate);
      }
      // Story BS-32: only for a turn still running — a finished one has no card left to show.
      if (replayDropped.length > 0 && useChatStore.getState().isStreaming) {
        useChatStore.getState().applyDroppedSteers(replayDropped);
      }

      debugLog.stream('stream:buffer-replay processed', {
        eventCount: data.events.length,
        completedTurns: completedMessages.length,
        activeSegments: segments.length,
        sessionId,
      });
    };

    // Register socket event listeners
    socket.on('user:message', handleUserMessage);
    socket.on('user:steered', handleUserSteered);
    socket.on('steer:dropped', handleSteerDropped);
    socket.on('answer:undelivered', handleAnswerUndelivered);
    // Story 25.11: Handle session:forked — set forkedSessionId for navigation
    const handleSessionForked = (data: { sessionId: string; originalSessionId: string; model?: string; codexSettings?: CodexSessionSettings }) => {
      debugLog.stream('session:forked', { sessionId: data.sessionId, originalSessionId: data.originalSessionId });
      // Only accept fork events matching the session we're currently viewing
      const viewingSessionId = useMessageStore.getState().currentSessionId;
      if (viewingSessionId && data.originalSessionId && data.originalSessionId !== viewingSessionId) {
        debugLog.stream('session:forked dropped: originalSessionId mismatch', {
          original: data.originalSessionId, viewing: viewingSessionId,
        });
        return;
      }
      if (data.codexSettings) {
        restoreCodexRuntimeSettings(data.codexSettings);
      }
      useChatStore.getState().setForkedSessionId(data.sessionId);
    };

    socket.on('session:created', handleSessionInit);
    socket.on('session:resumed', handleSessionInit);
    socket.on('session:forked', handleSessionForked);
    socket.on('message:chunk', handleChunk);
    socket.on('thinking:chunk', handleThinkingChunk);
    socket.on('message:complete', handleComplete);
    socket.on('tool:call', handleToolCall);
    socket.on('tool:input-update', handleToolInputUpdate);
    socket.on('tool:result', handleToolResult);
    socket.on('permission:request', handlePermissionRequest);
    socket.on('permission:resolved', handlePermissionResolved);
    socket.on('permission:already-resolved', handlePermissionAlreadyResolved);
    socket.on('context:usage', handleContextUsage);
    socket.on('assistant:usage', handleAssistantUsage);
    socket.on('context:estimate', handleContextEstimate);
    socket.on('system:compact', handleCompact);
    socket.on('tool:progress', handleToolProgress);
    socket.on('generation:progress', handleGenerationProgress);
    socket.on('cli:phase', handleCliPhase);
    socket.on('cli:screen-stall', handleScreenStall);
    socket.on('background:waiting', handleBackgroundWaiting);
    socket.on('system:task-notification', handleTaskNotification);
    socket.on('tool:summary', handleToolSummary);
    socket.on('system:notice', handleEngineNotice);
    socket.on('result:error', handleResultError);
    // Handle permission:mode-change broadcast from server (another viewer changed mode)
    // Set state directly without re-emitting to avoid infinite loop
    const handlePermissionModeChange = (data: { mode: string; sessionId?: string }) => {
      if (isOtherConversation(data.sessionId)) return;
      const store = useChatStore.getState();
      if (store.permissionMode !== data.mode) {
        debugLogger.info('PERM-TRACE broadcast apply (other viewer/engine)', { prev: store.permissionMode, mode: data.mode });
      }
      // The conversation's mode is now decided elsewhere — a late settings
      // arrival must not re-resolve it back to the default chain.
      useChatStore.setState({ permissionMode: data.mode as typeof store.permissionMode, permissionTouched: true });
    };

    // Handle rateLimit:update — subscription rate limit polling from server. (Also registered
    // globally via the App-mounted accountStore.subscribe(); this duplicate delivers the same
    // object so the second store write is a no-op. Logout clearing lives ONLY in that global
    // subscription — it must fire on every route, not just while the chat page is mounted.)
    const handleRateLimitUpdate = (data: SubscriptionRateLimit) => {
      useChatStore.getState().setSubscriptionRateLimit(data);
    };

    // Handle apiHealth:update — API reachability status from server polling
    const handleApiHealthUpdate = (data: ApiHealthStatus) => {
      useChatStore.getState().setApiHealth(data);
    };

    socket.on('permission:mode-change', handlePermissionModeChange);
    // RU-01.2.1 v2 verify39 #52: the writer-lock card (on this tab or any other) resent the
    // refused message — the input box takes back the copy of it it holds. verify40: also
    // when this screen opens the conversation while that resend is kept, and once more when
    // the resend was refused again (`back` — the box puts back what it took).
    const handleWriterLockResent = (data: CodexWriterLockResend) => {
      if (!data || typeof data.sessionId !== 'string' || typeof data.id !== 'string' || isOtherConversation(data.sessionId)) return;
      useChatStore.getState().noteRefusedInputResent({
        sessionId: data.sessionId,
        id: data.id,
        content: typeof data.content === 'string' ? data.content : '',
        ...(data.back ? { back: true as const } : {}),
      });
    };
    socket.on('codex:writer-lock:resent', handleWriterLockResent);
    socket.on('rateLimit:update', handleRateLimitUpdate);
    socket.on('apiHealth:update', handleApiHealthUpdate);
    // Story 27.1: Handle stream:history — session history delivered on session:join
    const handleStreamHistory = (data: StreamHistoryPayload) => {
      debugLog.stream('stream:history received', {
        sessionId: data.sessionId,
        messageCount: data.messages.length,
        provider: data.provider,
        edition: data.edition,
      });
      const viewingSessionId = useMessageStore.getState().currentSessionId;
      if (viewingSessionId && viewingSessionId !== data.sessionId) {
        debugLog.stream('stream:history dropped: session mismatch', {
          viewing: viewingSessionId, received: data.sessionId,
        });
        return;
      }
      // Story 41.4: the session record's engine identity rides the join payload —
      // the single refresh-safe source on a deep-link join (list cache may be cold).
      // Recorded for either provider: a claude payload is what lifts a claude
      // session off the reset default, which is otherwise indistinguishable
      // from "we have not heard yet".
      if (data.provider) useChatStore.getState().resolveSessionProvider(data.provider);
      if (data.codexSettings) {
        restoreCodexRuntimeSettings(data.codexSettings);
      } else if (data.provider === 'codex' && (data.codexModel || data.codexEffort || data.codexServiceTier)) {
        // Older servers carry explicit picks only. Missing fields stay unknown;
        // a user clear in this view still outranks any late legacy selection.
        useChatStore.getState().restoreCodexSessionSettings({
          ...(data.codexModel ? { model: data.codexModel } : {}),
          ...(data.codexEffort ? { effort: data.codexEffort } : {}),
          ...(data.codexServiceTier ? { serviceTier: data.codexServiceTier } : {}),
        });
      }
      restoreClaudeSelection(data);
      if (data.historyLoadFailed) {
        // Story 66.4: the read a running turn's join waited for failed — no history
        // came, so nothing here is a canonical (the error state, unless the screen
        // already shows the conversation).
        useMessageStore.getState().setLoadError(data.sessionId, 'server');
        return;
      }
      // Story 57.2: an edition marks the buffer's canonical → it becomes the diff
      // base, even when empty. No edition (older server) → no base.
      // Story 57.3: the payload may be only the window of that canonical — the base
      // remembers where it starts; no window start (older server, small session) = 0.
      const window: HistoryWindowState = { windowStart: data.windowStart ?? 0, prefix: data.prefix ?? null };
      setCanonicalBaseline(data.edition !== undefined
        ? { sessionId: data.sessionId, edition: data.edition, windowStart: window.windowStart, messages: data.messages }
        : null);
      if (pendingTurnEnd && pendingTurnEnd.sessionId === data.sessionId && data.edition !== undefined && !isArmedTurn(pendingTurnEnd.turn)) {
        // Another turn took the screen without a user:message reaching this client — same
        // settlement as settleHeldTurnEnd, minus the salvage (the segments are not the held turn's).
        clearPendingTurnEnd();
        orphanResync(data.sessionId);
      }
      if (pendingTurnEnd && pendingTurnEnd.sessionId === data.sessionId && data.edition !== undefined) {
        const held = pendingTurnEnd;
        debugLog.stream('turn-end diff resynced', { sessionId: data.sessionId, edition: data.edition });
        finishTurnEnd(data.sessionId, data.messages, held.usage, held.aborted, window);
        return;
      }
      if (orphanedResync === data.sessionId && data.edition !== undefined) {
        // The late reply for a settled turn end (SR-A v2 #9): kept as the diff base above, but
        // the screen stays on the turn now running — its own turn end brings the full list.
        orphanedResync = null;
        debugLog.stream('late resync reply after the next turn opened — baseline only', { sessionId: data.sessionId, edition: data.edition });
        return;
      }
      // Story 66.4: an empty history is the server's word that the conversation has
      // none (the new-session view) — no longer dropped as "nothing came". One that
      // comes while a replayed turn still runs keeps that turn's entries after it (QA
      // REL-001); the mark stays for that turn's next one (QA REL-003).
      const mark = historyAfterReplay;
      const afterReplay = !!mark && mark.sessionId === data.sessionId
        && mark.turn === useChatStore.getState().streamCompleteCount;
      if (!afterReplay) historyAfterReplay = null;
      useMessageStore.getState().receiveHistory(data.messages, window, afterReplay);
    };

    // Story 66.4: the read this conversation's join waits for moved forward — the
    // screen's history watchdog restarts its clocks (no notice = stuck, as before).
    const handleHistoryProgress = (data: { sessionId: string; bytesRead: number }) => {
      debugLog.stream('session:history-progress', data);
      useMessageStore.getState().noteHistoryProgress(data.sessionId);
    };

    // Story 27.1: stream:complete-messages — single completion signal after JSONL flush.
    // Replaces messages with confirmed data, processes usage, and ends streaming state.
    // Abort is treated the same as normal completion — messages are replaced with
    // confirmed data and a cancellation message card is appended.
    //
    // Story 57.2: the payload is either the full canonical or — on a socket that
    // declared diff support — a diff against the edition this client last received.
    // A diff is applied to the canonical BASELINE (never the rendered list) and the
    // result takes exactly the full-replace path below, so the end state is the same.
    const handleStreamCompleteMessages = (data: StreamCompleteMessagesPayload) => {
      debugLog.stream('stream:complete-messages received', {
        sessionId: data.sessionId,
        ...(data.diff !== undefined
          ? { diff: { from: data.diff.fromEdition, to: data.diff.toEdition, start: data.diff.start, deleteCount: data.diff.deleteCount, insert: data.diff.insert.length } }
          : { messageCount: data.messages.length, edition: data.edition }),
        hasUsage: !!data.usage,
        aborted: !!data.aborted,
      });
      const viewingSessionId = useMessageStore.getState().currentSessionId;
      const isCurrentSession = !viewingSessionId || viewingSessionId === data.sessionId;
      if (!isCurrentSession) return;

      if (data.diff !== undefined) {
        const base = getCanonicalBaseline();
        // Story 57.3: a diff that starts before the window touches messages this
        // client does not hold — and the prefix summary computed from them is stale
        // too. Same path as a base mismatch: the resync re-sends window + summary.
        if (
          !base || base.sessionId !== data.sessionId || base.edition !== data.diff.fromEdition
          || data.diff.start < base.windowStart
        ) {
          // No usable base: hold the side fields, ask for the canonical, and keep
          // the live view up until it arrives (see pendingTurnEnd).
          debugLog.stream('turn-end diff base mismatch — resync requested', {
            sessionId: data.sessionId,
            baseSession: base?.sessionId,
            baseEdition: base?.edition,
            baseWindowStart: base?.windowStart,
            fromEdition: data.diff.fromEdition,
            diffStart: data.diff.start,
          });
          holdTurnEndForResync(data.sessionId, data.usage, data.aborted);
          return;
        }
        // The diff is in whole-canonical coordinates; the base holds [windowStart, end).
        const messages = applyMessagesDiff(base.messages, { ...data.diff, start: data.diff.start - base.windowStart });
        setCanonicalBaseline({ sessionId: data.sessionId, edition: data.diff.toEdition, windowStart: base.windowStart, messages });
        finishTurnEnd(data.sessionId, messages, data.usage, data.aborted);
        return;
      }

      // The full form is never windowed (Story 57.3 SM Decision 4).
      setCanonicalBaseline(data.edition !== undefined
        ? { sessionId: data.sessionId, edition: data.edition, windowStart: 0, messages: data.messages }
        : null);
      finishTurnEnd(data.sessionId, data.messages, data.usage, data.aborted, WHOLE_HISTORY);
    };

    const holdTurnEndForResync = (sessionId: string, usage?: ChatUsage, aborted?: boolean) => {
      clearPendingTurnEnd();
      // Identity captured at hold time, the stop watchdog's guard (Story 47.5): the
      // timeout below must only act on the turn it was armed for.
      const armedTurn = armTurn();
      const timer = setTimeout(() => {
        pendingTurnEnd = null;
        orphanedResync = null;
        if (!useChatStore.getState().isStreaming || !isArmedTurn(armedTurn)) return;
        // No canonical came back: end the turn without getting stuck, salvaging the
        // live segments first exactly like the stop watchdog does.
        flushChunkQueue();
        const flushed = useChatStore.getState();
        if (flushed.streamingSegments.length > 0) {
          const salvaged = salvageSegmentsToMessages(flushed.streamingSegments, flushed.streamingMessageId, Date.now());
          if (salvaged.length > 0) {
            debugLog.stream('turn-end resync timeout salvage', { count: salvaged.length });
            useMessageStore.getState().addMessages(salvaged);
          }
        }
        debugLog.stream('turn-end resync timeout: force-completing');
        completeStreaming();
      }, TURN_END_RESYNC_TIMEOUT);
      orphanedResync = null;
      pendingTurnEnd = { sessionId, usage, aborted, timer, turn: armedTurn };
      socket.emit('stream:resync', sessionId);
    };

    // The single turn-end path every payload form converges on (order unchanged).
    // Story 57.3: `window` = where `canonical` starts when it replaced the base
    // (resync reply, full form); omitted after a diff (the window is unchanged).
    const finishTurnEnd = (sessionId: string, canonical: HistoryMessage[], usage?: ChatUsage, aborted?: boolean, window?: HistoryWindowState) => {
      clearPendingTurnEnd();
      // Process usage metadata (contextWindow, model, totalCostUSD)
      if (usage) {
        const existing = useChatStore.getState().contextUsage;
        if (existing) {
          setContextUsage({
            ...existing,
            contextWindow: usage.contextWindow,
            ...mergedCost(existing, usage),
            model: usage.model ?? existing.model,
            // BS-13: effective codex level (codex turns only) — the display
            // source for the selector's "current level" hint
            codexEffort: usage.codexEffort ?? existing.codexEffort,
          });
        } else {
          setContextUsage(usage as ChatUsage);
        }
        if (usage.model) {
          useChatStore.getState().setActiveModel(usage.model);
        }
      }
      // Cancellation card for aborted streams. RU-03.1 v2 #31: the record now
      // restores a stop card from the turn's stop marker; this tab knows a person
      // stopped the turn, so that card speaks as the live one ("canceled by user")
      // instead of a second card being added. RU-08 v2 #43 · #44 · #45: a stop the
      // record holds no marker for gets that card from the server's stopped-turn
      // store too, so a card is appended here only when the turn end could not
      // re-read the record (the server sent its buffer as-is). RU-08 v2 #46 · #47:
      // the next canonical list brings the store's card back, already speaking as a
      // person's stop (owner answer Q69 ⓑ) — and the server now sends the stopping
      // tab its list without the card, so this tab's own card is the one shown.
      const recordedAbort = aborted ? lastTurnAbortIndex(canonical) : -1;
      const messages: HistoryMessage[] = !aborted
        ? [...canonical]
        : recordedAbort >= 0
          ? canonical.map((m, i) => (i === recordedAbort ? { ...m, abortFromTranscript: undefined } : m))
          : [...canonical, {
              id: `abort-${sessionId}-${Date.now()}`,
              type: 'system' as const,
              subtype: 'abort',
              content: i18n.t('notification:streaming.aborted'),
              timestamp: new Date().toISOString(),
            }];
      // Story BS-32: steers the turn dropped unexecuted — the record does not hold
      // them, so this client-only card (right after the stop card, or at the turn
      // end on a non-stop exit) is what keeps their text visible.
      // RU-08 v2 #9: Codex question answers the turn ended without delivering get
      // the same card under their own wording.
      const allDropped = useChatStore.getState().droppedSteers;
      const droppedGroups = [
        { key: 'steer', dropped: allDropped.filter((d) => d.kind !== 'answer'), card: 'chat:steerDropped.card' },
        { key: 'answer', dropped: allDropped.filter((d) => d.kind === 'answer'), card: 'chat:answerUndelivered.card' },
      ];
      for (const { key, dropped, card } of droppedGroups) {
        if (dropped.length === 0) continue;
        const restored = dropped.some((d) => d.restored);
        messages.push({
          id: `steer-dropped-${key}-${sessionId}-${Date.now()}`,
          type: 'system',
          subtype: 'steer-dropped',
          content: [
            i18n.t(card, { count: dropped.length }),
            ...(restored ? [i18n.t('chat:steerDropped.restored')] : []),
          ].join(' '),
          droppedSteers: dropped.map((d) => d.content),
          timestamp: new Date().toISOString(),
        });
      }
      // Cancel any pending requestAnimationFrame chunk flush BEFORE clearing
      // streaming state. Without this, a paused rAF (window was minimized before
      // the next frame) fires after completeStreaming() and re-populates segments
      // via appendStreamingContent, creating an orphaned segment that renders as
      // a duplicate message bubble.
      clearChunkQueue();
      useMessageStore.getState().setMessages(messages, window);
      completeStreaming();
    };

    // Story 57.3: an earlier page of the history (reply to stream:load-prefix).
    const handleStreamHistoryPrefix = (data: StreamHistoryPrefixPayload) => {
      debugLog.stream('stream:history-prefix received', {
        sessionId: data.sessionId,
        ...(data.stale ? { stale: true } : { edition: data.edition, start: data.start, count: data.messages.length }),
      });
      useMessageStore.getState().receiveHistoryPrefix(data);
    };

    socket.on('stream:history', handleStreamHistory);
    socket.on('session:history-progress', handleHistoryProgress);
    socket.on('stream:history-prefix', handleStreamHistoryPrefix);
    socket.on('stream:complete-messages', handleStreamCompleteMessages);
    socket.on('stream:status', handleStreamStatus);
    socket.on('stream:buffer-replay', handleBufferReplay);
    socket.on('stream:detached', handleStreamDetached);
    socket.on('disconnect', handleDisconnect);
    socket.on('connect', handleReconnect);
    socket.on('error', handleError);

    // Handle chain:update — server-synced prompt chain state (Story 24.2).
    // Filter by chainStore's bound session so multi-tab updates are applied
    // even when messageStore.currentSessionId briefly goes null on remount.
    const handleChainUpdate = (data: { sessionId: string; items: PromptChainItem[]; halt?: PromptChainHalt }) => {
      useChainStore.getState().applyUpdate(data.sessionId, data.items, data.halt);
    };
    socket.on('chain:update', handleChainUpdate);

    // Story 25.8: Handle rewind result from server
    const handleRewindResult = (data: { success: boolean; dryRun: boolean; error?: string; filesChanged?: string[]; insertions?: number; deletions?: number; skippedLinks?: number; stillChanged?: string[] }) => {
      const { setIsRewinding, setLastDryRunResult } = useChatStore.getState();

      if (data.dryRun) {
        if (data.success && data.filesChanged && data.filesChanged.length > 0) {
          __dryRunFiles = data.filesChanged;
          // dryRun success with changes — show confirmation dialog via lastDryRunResult
          setLastDryRunResult({
            filesChanged: data.filesChanged,
            insertions: data.insertions,
            deletions: data.deletions,
          });
          // Keep isRewinding true — dialog is shown, user decides
        } else if (data.success && (!data.filesChanged || data.filesChanged.length === 0)) {
          // dryRun success but no changes
          toast.info(i18n.t('chat:rewind.noChanges'));
          setIsRewinding(false);
        } else {
          // dryRun failed
          toast.error(i18n.t('chat:rewind.error', { error: data.error || i18n.t('common:error.unknownError') }));
          setIsRewinding(false);
        }
      } else {
        if (data.success) {
          const previewed = __dryRunFiles;
          const count = previewed.length || data.filesChanged?.length || 0;
          // RU-01.2.1 v2 #37: tracked files the SDK left as they were for link safety — the
          // preview count does not reflect them, so say how many of those files were not put back.
          // RU-03.1 v2 verify9 신규-A: the skip count also takes in UNCHANGED tracked files with a
          // link at their path, so it cannot say what was put back. The server lists the paths
          // still differing right after (`stillChanged`): the previewed files among them were left.
          // RU-03.1 v2 #23: none of the previewed files put back is an error, not a partial success.
          let left = data.skippedLinks ?? 0;
          if (left > 0 && data.stillChanged) {
            const still = new Set(data.stillChanged);
            left = previewed.length > 0 ? previewed.filter((p) => still.has(p)).length : still.size;
          }
          if (left > 0 && data.stillChanged && previewed.length > 0 && left >= previewed.length) {
            toast.error(i18n.t('chat:rewind.nothingRestored', { count }));
          } else if (left > 0) {
            // No `stillChanged` (an older server, or the check failed): what was left is unknown —
            // warn with the skip count rather than claim nothing was put back.
            toast.warning(i18n.t('chat:rewind.partialSuccess', { count, skipped: left }));
          } else {
            toast.success(i18n.t('chat:rewind.success', { count }));
          }
        } else {
          toast.error(i18n.t('chat:rewind.error', { error: data.error || i18n.t('common:error.unknownError') }));
        }
        __dryRunFiles = [];
        setIsRewinding(false);
      }
    };
    socket.on('session:rewind-result', handleRewindResult);

    // Story 25.9: Handle summary result from server
    const handleSummaryResult = (data: { requestId?: string; messageUuid: string; summary?: string; error?: string }) => {
      const { isSummarizing, summarizingMessageUuid, setSummarizing, openSummaryEdit } = useChatStore.getState();

      // Ignore stale/cancelled responses — requestId race is handled server-side,
      // client matches by messageUuid only
      if (!isSummarizing || summarizingMessageUuid !== data.messageUuid) return;

      setSummarizing(false, null);

      if (data.error) {
        toast.error(i18n.t('chat:summarize.error') + ': ' + data.error);
        return;
      }

      if (data.summary) {
        // Story 57.4: open the target's edit form from here — the bubble itself may be
        // scrolled out of the virtualized list (unmounted) when the summary lands.
        const target = useMessageStore.getState().messages.find(
          (m) => m.type === 'user' && getBaseUuid(m.id) === data.messageUuid,
        );
        openSummaryEdit(target?.id ?? data.messageUuid, data.summary);
      }
    };
    socket.on('session:summary-result', handleSummaryResult);

    socket.io.on('reconnect_failed', handleReconnectFailed);

    // Register keyboard event listener (window — see handleKeyDown)
    window.addEventListener('keydown', handleKeyDown);

    // Cleanup
    return () => {
      // Clear chunk smoothing timer
      clearChunkQueue();
      unsubscribeStreamEnd();
      clearPendingTurnEnd();
      // Clear reconnect timeout if pending — prevents stale timeout from
      // firing after session switch or unmount, which would call
      // handleStreamStatus on a no-longer-active session
      if (reconnectTimeoutId) {
        clearTimeout(reconnectTimeoutId);
        reconnectTimeoutId = null;
      }
      socket.off('user:message', handleUserMessage);
      socket.off('user:steered', handleUserSteered);
      socket.off('steer:dropped', handleSteerDropped);
      socket.off('answer:undelivered', handleAnswerUndelivered);
      socket.off('session:created', handleSessionInit);
      socket.off('session:resumed', handleSessionInit);
      socket.off('session:forked', handleSessionForked);
      socket.off('message:chunk', handleChunk);
      socket.off('thinking:chunk', handleThinkingChunk);
      socket.off('message:complete', handleComplete);
      socket.off('tool:call', handleToolCall);
      socket.off('tool:input-update', handleToolInputUpdate);
      socket.off('tool:result', handleToolResult);
      socket.off('permission:request', handlePermissionRequest);
      socket.off('permission:resolved', handlePermissionResolved);
      socket.off('permission:already-resolved', handlePermissionAlreadyResolved);
      socket.off('context:usage', handleContextUsage);
      socket.off('assistant:usage', handleAssistantUsage);
      socket.off('context:estimate', handleContextEstimate);
      socket.off('system:compact', handleCompact);
      socket.off('tool:progress', handleToolProgress);
      socket.off('generation:progress', handleGenerationProgress);
      socket.off('cli:phase', handleCliPhase);
      socket.off('cli:screen-stall', handleScreenStall);
      socket.off('background:waiting', handleBackgroundWaiting);
      socket.off('system:task-notification', handleTaskNotification);
      socket.off('tool:summary', handleToolSummary);
      socket.off('system:notice', handleEngineNotice);
      socket.off('result:error', handleResultError);
      socket.off('permission:mode-change', handlePermissionModeChange);
      socket.off('codex:writer-lock:resent', handleWriterLockResent);
      socket.off('rateLimit:update', handleRateLimitUpdate);
      socket.off('apiHealth:update', handleApiHealthUpdate);
      socket.off('stream:history', handleStreamHistory);
      socket.off('session:history-progress', handleHistoryProgress);
      socket.off('stream:history-prefix', handleStreamHistoryPrefix);
      socket.off('stream:complete-messages', handleStreamCompleteMessages);
      socket.off('stream:status', handleStreamStatus);
      socket.off('stream:buffer-replay', handleBufferReplay);
      socket.off('stream:detached', handleStreamDetached);
      socket.off('disconnect', handleDisconnect);
      socket.off('connect', handleReconnect);
      socket.off('error', handleError);
      socket.off('chain:update', handleChainUpdate);
      socket.off('session:rewind-result', handleRewindResult);
      socket.off('session:summary-result', handleSummaryResult);
      socket.io.off('reconnect_failed', handleReconnectFailed);
      window.removeEventListener('keydown', handleKeyDown);
      setCLILogSocket(null);
    };
  }, [
    startStreaming,
    appendStreamingContent,
    addStreamingThinking,
    addStreamingToolCall,
    updateStreamingToolCallInput,
    updateStreamingToolCall,
    completeStreaming,
    abortStreaming,
    abortResponse,
    setContextUsage,
    updateStreamingSessionId,
    addInteractiveSegment,
    setToolPermission,
    addSystemSegment,
    updateToolProgress,
    addTaskNotification,
    addToolSummary,
    addResultError,
    restoreStreaming,
    handleKeyDown,
  ]);
}
