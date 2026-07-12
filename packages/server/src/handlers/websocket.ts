/**
 * WebSocket Handler for Socket.io
 * Story 1.4: WebSocket Server Setup
 * Story 1.5: Chat event handler with streaming
 * Story 4.6: Timeout handling and error management
 */

import { Server as HttpServer } from 'http';
import { Server as SocketIOServer, Socket } from 'socket.io';
import { existsSync, unlinkSync, readFileSync, readdirSync, statSync } from 'fs';
import { randomUUID } from 'crypto';
import type {
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData,
  PermissionMode,
  ImageAttachment,
  PermissionRequest,
  PromptChainItem,
  ThinkingEffort,
  ChatUsage,
  UserPreferences,
  ProjectSettingsApiResponse,
} from '@hammoc/shared';
import { ERROR_CODES, IMAGE_CONSTRAINTS, PDF_CONSTRAINTS, ATTACHMENT_TOTAL_MAX_SIZE_BYTES, parseQueueScript, TERMINAL_ERRORS, ROOT_BRANCH_KEY, effectiveModelIs1M, DEFAULT_PREFERENCES } from '@hammoc/shared';
import type { EngineMode } from '@hammoc/shared';
import type { TerminalCreateRequest, TerminalListRequest, TerminalInputEvent, TerminalResizeEvent, TerminalErrorEvent } from '@hammoc/shared';
import i18next from '../i18n.js';
import { SUPPORTED_LANGUAGES } from '@hammoc/shared';
import { isLocalIP, extractClientIP } from '../utils/networkUtils.js';
import type { CanUseTool, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { denyBackgroundBash } from '../utils/backgroundToolGuard.js';
import type { ChatEngine } from '../services/chatEngine.js';
import { createChatEngine } from '../services/chatEngineFactory.js';
import { EngineResidencyRegistry } from '../services/engineResidencyRegistry.js';
import { normalizeResidencyConfig, type ResidencyPolicyConfig } from '../utils/residencyPolicy.js';
import { shouldReuseResidentEngine, shouldRegisterOnCreate } from '../utils/residencyActivation.js';
import { SessionService, sessionService } from '../services/sessionService.js';
import { parseSDKError, AbortedError, SDKErrorCode } from '../utils/errors.js';
import { createSessionMiddleware } from '../middleware/session.js';
import { config } from '../config/index.js';
import { notificationService, formatAskQuestionPrompt } from '../services/notificationService.js';
import { preferencesService } from '../services/preferencesService.js';
import { getOrCreateQueueService, getQueueInstances } from '../controllers/queueController.js';
import { createLogger } from '../utils/logger.js';
import { clampEffortForModel, supportsAdaptiveThinking } from '../utils/effortUtils.js';
import { shouldForwardCliProgress, shouldForwardCliPtyMirror } from '../utils/cliEngineUtils.js';
import {
  resolveStopStrategy,
  shouldSuppressResultError,
  shouldNotifyComplete,
  shouldRetryResumeAfterError,
  shouldWaitForBackgroundTasks,
} from '../utils/stopStrategy.js';
import { getCliScreen, getCliScreenStall, setCliScreenStall, deleteCliScreen } from '../services/cliScreenCache.js';
import { createScreenStallWatchdog, type ScreenStallWatchdog } from '../services/cliScreenStallWatchdog.js';
import { modelMissingNative1MSupport } from '../utils/bundledBinaryModelSupport.js';
import { buildStreamCallbacks } from './streamCallbacks.js';
import { BackgroundTaskTracker } from '../utils/backgroundTaskTracker.js';
import { createMcpCallRecorder } from '../services/observabilityService.js';
import { rateLimitProbeService } from '../services/rateLimitProbeService.js';
import { ptyService } from '../services/ptyService.js';
import { projectService } from '../services/projectService.js';
import { dashboardService } from '../services/dashboardService.js';
import { fileWatcherService } from '../services/fileWatcherService.js';
import { summarize } from '../services/summarizeService.js';
import { parseJSONLFile, transformToHistoryMessages } from '../services/historyParser.js';
import { waitForBackgroundTasksAndFollowUp } from '../utils/backgroundTaskPoller.js';
import { buildRawMessageTree, getActiveRawBranch, getDefaultRawBranchSelections, findBranchSelectionsForUuid, repairPostCompactParenting } from '../utils/messageTree.js';
import { sessionBufferManager } from '../services/sessionBufferManager.js';
import { imageStorageService } from '../services/imageStorageService.js';
import { isSnippetRef, resolveSnippet, listSnippets, SnippetError } from '../utils/snippetResolver.js';
import { ClaudeLoginSession, deleteCredentials, type LoginMethod } from '../services/claudeLoginService.js';
import { accountInfoService } from '../services/accountInfoService.js';
import { accountStorageService } from '../services/accountStorageService.js';
import type { HistoryMessage, ImageRef } from '@hammoc/shared';
const log = createLogger('websocket');

// Alias for concise usage in guards
const queueInstances = getQueueInstances;

// Defense B: models already warned about a stale-binary 1M fallback (warn once per model per process)
const warnedMissing1M = new Set<string>();

// Socket-to-terminal mapping: socket.id → Set of terminalIds (Story 17.1)
const socketTerminals = new Map<string, Set<string>>();

// Story BS-7: one in-flight Claude Code login session per socket (disposable PTY).
const socketLoginSessions = new Map<string, ClaudeLoginSession>();

// Story 20.1: Session-to-project mapping for dashboard triggers
const sessionProjectMap = new Map<string, string>();

// Story 20.1: Per-project debounced dashboard status change broadcaster
const dashboardDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

function triggerDashboardStatusChange(projectSlug: string): void {
  const existing = dashboardDebounceTimers.get(projectSlug);
  if (existing) clearTimeout(existing);

  dashboardDebounceTimers.set(
    projectSlug,
    setTimeout(async () => {
      dashboardDebounceTimers.delete(projectSlug);
      try {
        const status = await dashboardService.getProjectStatus(projectSlug);
        io.to('dashboard').emit('dashboard:status-change', { projectSlug, status });
      } catch (err) {
        log.error(`Failed to broadcast dashboard status for ${projectSlug}:`, err);
      }
    }, 300)
  );
}

/**
 * Check terminal access for a socket connection.
 * Checks server config (TERMINAL_ENABLED env var) and local IP.
 * Story 17.5: Terminal Security
 */
function checkTerminalAccess(
  socket: Socket, lang: string
): { allowed: boolean; error?: TerminalErrorEvent } {
  const t = i18next.getFixedT(lang);
  if (!preferencesService.getTerminalEnabled()) {
    return {
      allowed: false,
      error: {
        code: TERMINAL_ERRORS.TERMINAL_DISABLED.code,
        message: t('ws.error.terminalDisabled'),
      },
    };
  }

  const clientIP = extractClientIP(socket);
  if (!isLocalIP(clientIP)) {
    return {
      allowed: false,
      error: {
        code: TERMINAL_ERRORS.TERMINAL_ACCESS_DENIED.code,
        message: t('ws.error.terminalAccessDenied'),
      },
    };
  }

  return { allowed: true };
}

let io: SocketIOServer<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;
let connectedClients = 0;

// --- ActiveStream: Background streaming with reconnect support ---

type SocketType = Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;

interface PendingPermission {
  resolve: (result: { approved: boolean; response?: string | string[] | Record<string, string | string[]> }) => void;
  interactionType: 'permission' | 'question';
}

interface ActiveStream {
  sessionId: string;
  sockets: Set<SocketType>;
  abortController: AbortController;
  buffer: Array<{ event: string; data: unknown; ts: number }>;
  pendingPermissions: Map<string, PendingPermission>;
  status: 'running' | 'completed' | 'error';
  startedAt: number;
  chatService?: ChatEngine;
  resumeSessionAt?: string;
  expectedBranchTotal?: number;
  isFork?: boolean;
  /** Deferred usage data — included in stream:complete-messages after JSONL flush */
  deferredUsage?: ChatUsage;
  /** Which conversation engine this stream is running on (resolved at chat:send time). */
  engineMode?: 'sdk' | 'cli';
  /** CLI decision log — per-turn file, server + client entries. */
  cliDebugLog?: import('../utils/cliDebugLog.js').CliDebugLog;
  /**
   * Project slug (encoded cwd) captured at chat:send time. Lets the session list
   * attribute a still-file-less stream to its project synchronously — sessionProjectMap
   * is only populated async (after findProjectByPath resolves), too late for a list
   * request that races the CLI boot window.
   */
  projectSlug?: string;
  /**
   * The first user prompt for this stream. A new CLI session's JSONL file does not
   * exist until claude's interactive TUI finishes booting (~3s) and writes its first
   * line, so the session list cannot read a label from disk during that window. This
   * carries the prompt so a "waiting" entry shows a meaningful preview, not a blank row.
   */
  firstPrompt?: string;
  backgroundTracker?: import('../utils/backgroundTaskTracker.js').BackgroundTaskTracker;
  /** Stream callbacks kept for the post-turn background wait — the poller
   *  re-broadcasts auto-resume follow-up records through them live. */
  streamCallbacks?: import('@hammoc/shared').StreamCallbacks;
  /**
   * Story 38.3: set when the user pressed Stop and this SDK turn was ended via a
   * turn-only `interrupt()` (not a hard abort). The interrupted turn surfaces as an
   * `error_during_execution` result; this flag tells handleChatSend to treat that as
   * an intended stop — suppress the error card, skip resume-retry, and don't wait on
   * background tasks — mirroring how a `user-abort` signal is suppressed today.
   */
  userInterrupted?: boolean;
  /**
   * Story 38.7: set when this turn was ended by the inactivity TIMEOUT via a
   * resident-engine `interrupt()` (the per-turn abortController no longer reaches a
   * reused turn-2+ live query, so a hard abort can't stop it — only interrupt can).
   * Like `userInterrupted` it suppresses the raw interrupt error result and skips the
   * resume-retry, but UNLIKE it the turn is treated as a FAILURE: a timeout error is
   * surfaced and the engine is evicted so the next send resumes fresh (a timed-out
   * process is not trusted to be reused). Distinct flag so the two outcomes don't
   * conflate.
   */
  timedOut?: boolean;
}

// Primary maps: sessionId → ActiveStream, socketId → sessionId
const activeStreams = new Map<string, ActiveStream>();
const socketToSession = new Map<string, string>();

// ── Story 38.7: engine residency ACTIVATION ──────────────────────────────────
// Turn-boundary process residency (Story 38.5 delivered the registry + resource
// policy as a "ready seam"; this story wires it into the turn flow). One SDK engine
// process is kept alive per active session so a follow-up turn REUSES it (no ~3s
// re-spawn) instead of re-creating one. It is ALWAYS activated together with the
// bounds (idle sweep + LRU cap) so idle sessions cannot accumulate processes
// ("무정책 상주 금지"); the CLI (PTY) lifecycle is untouched (SDK-engine only).
//
// The registry's getConfig must be SYNCHRONOUS (register/sweep call it inline), but
// preferences load async — so we hold a snapshot refreshed from the preferences
// `handleChatSend` already reads every send (+ once at bootstrap). A missing/absent
// pref falls back to the DEFAULT (never 0 → the sweep/cap can never be silently
// disabled by an old preferences file that predates these keys).
let residencyConfig: ResidencyPolicyConfig = normalizeResidencyConfig({
  idleTimeoutMs: DEFAULT_PREFERENCES.sdkIdleTimeoutMs,
  maxEngines: DEFAULT_PREFERENCES.sdkMaxResidentEngines,
});
function refreshResidencyConfig(prefs: UserPreferences): void {
  residencyConfig = normalizeResidencyConfig({
    idleTimeoutMs: prefs.sdkIdleTimeoutMs ?? DEFAULT_PREFERENCES.sdkIdleTimeoutMs,
    maxEngines: prefs.sdkMaxResidentEngines ?? DEFAULT_PREFERENCES.sdkMaxResidentEngines,
  });
}
// The third arg lets the idle sweep / LRU eviction see which sessions have a turn
// in progress (status === 'running') and skip them: a mid-flight turn is alive even
// when its activity clock is stale (the clock ticks only at turn start), so without
// this guard a turn outliving the idle timeout — a slow tool run, or an
// AskUserQuestion awaiting the user — would be evicted while streaming and killed.
const engineResidency = new EngineResidencyRegistry(
  () => residencyConfig,
  undefined,
  (sessionId) => activeStreams.get(sessionId)?.status === 'running',
);

/**
 * Server shutdown hook: stop the idle sweep and close every resident SDK engine
 * (clean control-channel teardown). Idempotent; safe if residency never started.
 */
export async function shutdownEngineResidency(): Promise<void> {
  await engineResidency.stop();
}

/**
 * Evict + close the resident SDK engine for `sessionId`, if any (idempotent,
 * no-op on a miss). For OUT-OF-BAND writers on a session's JSONL — the queue
 * executor resuming a session, or session deletion. A parked resident engine
 * keeps the conversation in PROCESS MEMORY; letting another engine append turns
 * to the same JSONL would fork the on-disk history from what the resident
 * engine believes, so the writer must evict first (the next chat send then
 * resumes fresh from JSONL and sees the appended turns).
 */
export async function evictResidentEngine(sessionId: string): Promise<void> {
  await engineResidency.remove(sessionId);
}

/**
 * Whether a session JSONL already holds real conversation turns (same heuristic
 * as the phantom-checkpoint cleanup in handleChatSend's finally). The resume-retry
 * branch DELETES the target file before retrying fresh (clears "Session ID already
 * in use") — that recovery is designed for the conversation-less stub an aborted
 * first send leaves behind. A file with real history must never be wiped by it
 * (e.g. a resident engine dying between turns fails the resume the same way).
 * Fail-safe: an unreadable file is treated as real history — never delete blind.
 */
function sessionFileHasConversation(filePath: string): boolean {
  try {
    if (!existsSync(filePath)) return false;
    const raw = readFileSync(filePath, 'utf8');
    return raw.includes('"type":"user"') || raw.includes('"type":"assistant"');
  } catch {
    return true;
  }
}
// Story 24.3: Track which session room each socket joined (for session:leave room management)
const socketSessionRoom = new Map<string, string>();
// Track which project room each socket joined (for leave on session switch)
const socketProjectRoom = new Map<string, string>();
// Story 28.0.5: Track harness rooms each socket has subscribed to, so we can
// release watcher ref counts on disconnect without leaking chokidar instances.
// Key: socket.id → Set of "harness:user" | "harness:project:<slug>" room strings.
const socketHarnessRooms = new Map<string, Set<string>>();

// Story 24.1: Per-session prompt chain state
// Internal chain item with per-item execution context (not sent to clients)
interface InternalChainItem extends PromptChainItem {
  workingDirectory: string;
  permissionMode?: PermissionMode;
  model?: string;
  effort?: ThinkingEffort;
}
const chainState = new Map<string, InternalChainItem[]>();
// Per-session drain generation counter for race guard
const chainDrainGeneration = new Map<string, number>();
// Sessions that have completed at least one handleChatSend — safe to resume
const chainResumableSessions = new Set<string>();
let chainItemCounter = 0;
const CHAIN_MAX_RETRIES = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Debug hook: synthetic failure injection for chain drain (G-02-02 retry test).
// Only consumed when ENABLE_TEST_ENDPOINTS=true; the POST /api/debug route
// validates the flag before writing to this map.
const chainDrainFailureInjection = new Map<string, number>();
export function setChainDrainFailureInjection(sessionId: string, count: number): void {
  if (count <= 0) {
    chainDrainFailureInjection.delete(sessionId);
  } else {
    chainDrainFailureInjection.set(sessionId, count);
  }
}
function consumeChainDrainFailureInjection(sessionId: string): boolean {
  const remaining = chainDrainFailureInjection.get(sessionId) ?? 0;
  if (remaining <= 0) return false;
  if (remaining === 1) {
    chainDrainFailureInjection.delete(sessionId);
  } else {
    chainDrainFailureInjection.set(sessionId, remaining - 1);
  }
  return true;
}

// Story 25.9: Per-socket summarizing state — requestId prevents race between cancel + new request
const socketSummarizing = new Map<string, { activeRequestId: string | null; abortController: AbortController | null }>();

/** Generate a unique chain item ID */
function generateChainItemId(): string {
  return `chain-${Date.now()}-${++chainItemCounter}`;
}

/** Map internal chain item to public PromptChainItem (allow-list of fields) */
function toPublicChainItem(item: InternalChainItem): PromptChainItem {
  const pub: PromptChainItem = { id: item.id, content: item.content, status: item.status, createdAt: item.createdAt };
  if (item.retryCount !== undefined) pub.retryCount = item.retryCount;
  return pub;
}

/** Broadcast current chain state to all sockets in the session room (strips internal fields) */
function broadcastChainUpdate(sessionId: string): void {
  if (!io) return;
  const internalItems = chainState.get(sessionId) || [];
  const items: PromptChainItem[] = internalItems.map(toPublicChainItem);
  io.to(`session:${sessionId}`).emit('chain:update', { sessionId, items });
}

/** Broadcast chain state including persisted failures from disk */
function broadcastChainUpdateWithFailures(sessionId: string): void {
  if (!io) return;
  withChainFailureLock(sessionId, () => projectService.readChainFailures(sessionId))
    .then(failures => {
      // Re-read in-memory state now (may have changed during async disk read)
      const freshItems = (chainState.get(sessionId) || []).map(toPublicChainItem);
      io!.to(`session:${sessionId}`).emit('chain:update', { sessionId, items: [...freshItems, ...failures] });
    })
    .catch((err) => {
      log.error(`Failed to read chain failures for broadcast (session ${sessionId}):`, err);
      const freshItems = (chainState.get(sessionId) || []).map(toPublicChainItem);
      io!.to(`session:${sessionId}`).emit('chain:update', { sessionId, items: freshItems });
    });
}

/** Clean up chain state when no active work remains */
function cleanupChainIfIdle(sessionId: string): void {
  if (activeStreams.has(sessionId)) return;
  const items = chainState.get(sessionId);
  // Preserve if pending/sending items remain (drain will handle them)
  // or failed items remain (disk persistence may have failed — keep in memory until dismissed)
  if (items && items.some(item => item.status === 'pending' || item.status === 'sending' || item.status === 'failed')) {
    return;
  }
  chainState.delete(sessionId);
  // NOTE: chainResumableSessions is intentionally NOT deleted here.
  // It tracks whether a session has ever completed a successful handleChatSend,
  // which is needed for future chain:add items to use resume mode. Deleting it
  // causes the next chain drain to attempt a fresh session with an existing
  // sessionId, resulting in "process exited with code 1".
  //
  // NOTE: chainDrainGeneration is intentionally NOT deleted here.
  // Deleting would reset the counter to 0, allowing stale timers from before
  // cleanup to match a new gen=1 value (ABA problem).
}

// Per-session mutex for failure file I/O to prevent read-modify-write races
const chainFailureLocks = new Map<string, Promise<void>>();

/** Execute a failure file operation under per-session lock */
function withChainFailureLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = chainFailureLocks.get(sessionId) || Promise.resolve();
  const next = prev.then(fn, fn); // run even if previous rejected
  chainFailureLocks.set(sessionId, next.then(() => {}, () => {}));
  return next;
}

/** Persist a failed chain item to disk so it survives server restarts */
async function persistChainFailure(sessionId: string, item: InternalChainItem): Promise<void> {
  return withChainFailureLock(sessionId, async () => {
    const existing = await projectService.readChainFailures(sessionId);
    existing.push(toPublicChainItem(item));
    await projectService.writeChainFailures(sessionId, existing);
  });
}

/** Remove a specific failure from disk */
async function removePersistedFailure(sessionId: string, itemId: string): Promise<void> {
  return withChainFailureLock(sessionId, async () => {
    const failures = await projectService.readChainFailures(sessionId);
    if (failures.length === 0) return;
    const remaining = failures.filter(f => f.id !== itemId);
    if (remaining.length !== failures.length) {
      await projectService.writeChainFailures(sessionId, remaining);
    }
  });
}

/** Clear all persisted failures for a session */
async function clearPersistedFailures(sessionId: string): Promise<void> {
  return withChainFailureLock(sessionId, async () => {
    await projectService.writeChainFailures(sessionId, []);
  });
}

/** Schedule chain drain after stream completion (1s delay) */
function scheduleChainDrain(sessionId: string, lang: string): void {
  // Increment generation counter to detect stale drains
  const gen = (chainDrainGeneration.get(sessionId) || 0) + 1;
  chainDrainGeneration.set(sessionId, gen);
  log.info(`[CHAIN-DRAIN] scheduleChainDrain called: sessionId=${sessionId}, gen=${gen}, chainItems=${chainState.get(sessionId)?.length ?? 0}, activeStream=${activeStreams.has(sessionId)}`);

  setTimeout(async () => {
    // Race guard: if generation changed (manual chat:send started/finished), abort
    if (chainDrainGeneration.get(sessionId) !== gen) {
      log.info(`[CHAIN-DRAIN] timer aborted (generation mismatch): sessionId=${sessionId}, expected=${gen}, actual=${chainDrainGeneration.get(sessionId)}`);
      return;
    }
    // Race guard: if another stream is currently active, abort drain
    if (activeStreams.has(sessionId)) {
      log.info(`[CHAIN-DRAIN] timer aborted (active stream exists): sessionId=${sessionId}, gen=${gen}`);
      return;
    }

    const items = chainState.get(sessionId);
    log.info(`[CHAIN-DRAIN] timer fired: sessionId=${sessionId}, gen=${gen}, items=${items?.length ?? 0}, statuses=${JSON.stringify(items?.map(i => ({ id: i.id.slice(0, 8), status: i.status })) ?? [])}`);
    if (!items || items.length === 0) { cleanupChainIfIdle(sessionId); return; }

    const nextItem = items.find(item => item.status === 'pending');
    if (!nextItem) { log.info(`[CHAIN-DRAIN] no pending item found, cleaning up: sessionId=${sessionId}`); cleanupChainIfIdle(sessionId); return; }

    // Use per-item execution context
    const { workingDirectory, permissionMode, model, effort } = nextItem;

    // Mark item as 'sending' and broadcast (must happen before any await to prevent duplicate execution)
    nextItem.status = 'sending';
    log.info(`[CHAIN-DRAIN] executing item: sessionId=${sessionId}, itemId=${nextItem.id.slice(0, 8)}, content="${nextItem.content.slice(0, 80)}"`);
    broadcastChainUpdate(sessionId);

    const abortController = new AbortController();
    let stream: ActiveStream | undefined;
    try {
      // Debug: synthetic failure injection for retry tests (G-02-02).
      // Throws before creating the stream so the retry path is exercised cleanly.
      if (consumeChainDrainFailureInjection(sessionId)) {
        throw new Error('Injected chain drain failure (debug)');
      }
      // Create headless stream inside try — if this throws, sending status is recovered below
      const headless = createHeadlessStream(sessionId, abortController);
      stream = headless.stream;
      log.info(`[CHAIN-DRAIN] headless stream created: sessionId=${sessionId}, socketsInRoom=${stream.sockets.size}`);

      // Resolve projectSlug async (fire-and-forget) — same pattern as chat:send
      projectService.findProjectByPath(workingDirectory).then((project) => {
        if (project && stream!.status === 'running' && activeStreams.get(stream!.sessionId) === stream) {
          sessionProjectMap.set(stream!.sessionId, project.projectSlug);
          triggerDashboardStatusChange(project.projectSlug);
        }
      }).catch((err) => {
        log.warn(`[CHAIN-DRAIN] failed to resolve projectSlug for dashboard: sessionId=${sessionId}, dir=${workingDirectory}`, err);
      });

      emitStreamChange(sessionId, true, sessionProjectMap.get(sessionId) ?? null);
      const drainSuccess = await handleChatSend(
        stream,
        { content: nextItem.content, workingDirectory, sessionId, resume: chainResumableSessions.has(sessionId) || undefined, permissionMode, model, effort },
        abortController,
        lang
      );
      if (!drainSuccess) throw new Error('handleChatSend returned false');
      // Background tasks pending at end_turn hold the chain too — advancing
      // now would start the next item while this one is still working.
      // (markMainEnded here for the same reason as the chat:send path: the
      // browser onComplete replacement swallows the streamCallbacks-level one.)
      stream.backgroundTracker?.markMainEnded();
      if (stream.backgroundTracker?.isWaiting) {
        const drainBgSlug = sessionProjectMap.get(sessionId) ?? null;
        await waitForBackgroundTasks(stream.backgroundTracker, sessionId, drainBgSlug, abortController.signal, stream.streamCallbacks);
      }
      // Success: mark as 'sent' and remove from chain
      nextItem.status = 'sent';
      chainResumableSessions.add(sessionId);
      log.info(`[CHAIN-DRAIN] item completed successfully: sessionId=${sessionId}, itemId=${nextItem.id.slice(0, 8)}`);
      const currentItems = chainState.get(sessionId);
      if (currentItems) {
        chainState.set(sessionId, currentItems.filter(item => item.id !== nextItem.id));
      }
      broadcastChainUpdate(sessionId);
    } catch (err) {
      // Check if this was an intentional abort (chain:remove or chain:clear)
      const isAborted = abortController.signal.aborted;
      const abortReason = abortController.signal.reason;
      const isChainCanceled = isAborted && (abortReason === 'chain-item-removed' || abortReason === 'chain-cleared' || abortReason === 'user-abort');

      if (isChainCanceled) {
        // User-initiated cancel — remove from chain, no disk record needed.
        // Mark as 'sent' so the finally safety-net doesn't reset it to 'pending'.
        nextItem.status = 'sent';
        const cancelItems = chainState.get(sessionId);
        if (cancelItems) {
          chainState.set(sessionId, cancelItems.filter(item => item.id !== nextItem.id));
        }
        log.info(`Chain item ${nextItem.id} canceled (${abortReason}) for session ${sessionId}`);
      } else {
        // On error: increment retry count and persist failure if max retries exceeded
        const retries = (nextItem.retryCount || 0) + 1;
        nextItem.retryCount = retries;
        if (retries >= CHAIN_MAX_RETRIES) {
          nextItem.status = 'failed';
          // Persist to disk, then remove from memory only on success
          try {
            await persistChainFailure(sessionId, nextItem);
            const failItems = chainState.get(sessionId);
            if (failItems) {
              chainState.set(sessionId, failItems.filter(item => item.id !== nextItem.id));
            }
          } catch (persistErr) {
            // Disk write failed — keep in memory so it's not lost
            log.error(`Failed to persist chain failure for session ${sessionId}:`, persistErr);
          }
          log.error(`Chain item ${nextItem.id} failed after ${CHAIN_MAX_RETRIES} retries for session ${sessionId}:`, err);
        } else if (nextItem.status === 'sending') {
          nextItem.status = 'pending';
        }
        log.error(`Chain drain error for session ${sessionId} (attempt ${retries}):`, err);
      }
      // Use disk-aware broadcast since failures may have been persisted above
      broadcastChainUpdateWithFailures(sessionId);
    } finally {
      // Safety net: ensure item is never left stuck in 'sending'
      if (nextItem.status === 'sending') {
        log.warn(`[CHAIN-DRAIN] finally: item still in 'sending', resetting to 'pending': sessionId=${sessionId}, itemId=${nextItem.id.slice(0, 8)}`);
        nextItem.status = 'pending';
        broadcastChainUpdate(sessionId);
      }

      if (stream) {
        stream.status = 'completed';
        const isCurrentStream = activeStreams.get(sessionId) === stream;
        log.info(`[CHAIN-DRAIN] finally: sessionId=${sessionId}, streamCompleted=true, isCurrentStream=${isCurrentStream}`);
        if (isCurrentStream) {
          const remaining = chainState.get(sessionId);
          const remainingPending = remaining?.filter(item => item.status === 'pending').length ?? 0;
          log.info(`[CHAIN-DRAIN] finally: cleaning up stream, remainingItems=${remaining?.length ?? 0}, remainingPending=${remainingPending}`);
          const chainEndSlug = sessionProjectMap.get(sessionId) ?? null;
          await completeBufferAndBroadcast(sessionId, chainEndSlug, stream);
          cleanupStream(sessionId);
          emitStreamChange(sessionId, false, chainEndSlug);
          // Persist per-session permission mode before cleanup
          const chainFinalMode = stream.chatService?.getPermissionMode();
          if (chainFinalMode) await persistSessionPermissionMode(sessionId, chainFinalMode);
          const endProjectSlug = sessionProjectMap.get(sessionId);
          if (endProjectSlug) {
            triggerDashboardStatusChange(endProjectSlug);
            sessionProjectMap.delete(sessionId);
          }

          // Continue draining or clean up — browser state is irrelevant
          if (remaining && remaining.some(item => item.status === 'pending')) {
            log.info(`[CHAIN-DRAIN] finally: scheduling next drain for sessionId=${sessionId}`);
            scheduleChainDrain(sessionId, lang);
          } else {
            log.info(`[CHAIN-DRAIN] finally: no more pending items, cleaning up chain for sessionId=${sessionId}`);
            cleanupChainIfIdle(sessionId);
          }
        } else {
          log.warn(`[CHAIN-DRAIN] finally: stream is NOT the current active stream (replaced?): sessionId=${sessionId}`);
        }
      } else {
        // Stream creation failed — schedule retry or cleanup
        log.warn(`[CHAIN-DRAIN] finally: no stream was created, scheduling retry: sessionId=${sessionId}`);
        const remaining = chainState.get(sessionId);
        if (remaining && remaining.some(item => item.status === 'pending')) {
          scheduleChainDrain(sessionId, lang);
        } else {
          cleanupChainIfIdle(sessionId);
        }
      }
    }
  }, 1000);
}

let permissionRequestCounter = 0;

/** Create a buffered emit function that buffers and broadcasts to all connected sockets */
function createStreamEmit(stream: ActiveStream) {
  return (event: string, data: unknown) => {
    stream.buffer.push({ event, data, ts: Date.now() });
    for (const sock of stream.sockets) {
      if (sock.connected) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (sock.emit as any)(event, data);
      }
    }
  };
}

/**
 * Session ids of all currently running streams mapped to their turn start time (ms).
 * The session list uses this to treat a streaming session's "last activity" as live —
 * the on-disk index timestamp is only refreshed at turn end and is stale mid-turn.
 */
export function getActiveStreamStartTimes(): Map<string, number> {
  const out = new Map<string, number>();
  for (const [key, stream] of activeStreams.entries()) {
    if (stream.status === 'running') out.set(key, stream.startedAt);
  }
  return out;
}

/**
 * Running streams for a project, with their captured first prompt. Used by the
 * session list to surface a session whose JSONL file does not exist yet (the CLI
 * boot window) and which the client may have already navigated away from — so it
 * is no longer in getJoinedSessionIdsByProject. Prefers the synchronously-captured
 * stream.projectSlug, falling back to the async-populated sessionProjectMap.
 */
export function getActiveStreamMetaByProject(
  projectSlug: string,
): Array<{ sessionId: string; firstPrompt: string }> {
  const out: Array<{ sessionId: string; firstPrompt: string }> = [];
  for (const [sessionId, stream] of activeStreams.entries()) {
    if (stream.status !== 'running') continue;
    const slug = stream.projectSlug ?? sessionProjectMap.get(sessionId);
    if (slug !== projectSlug) continue;
    out.push({ sessionId, firstPrompt: stream.firstPrompt ?? '' });
  }
  return out;
}

/** Get active (running) session counts grouped by project slug (in-memory, no I/O) */
export function getActiveSessionCountsByProject(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [sessionId, stream] of activeStreams.entries()) {
    if (stream.status !== 'running') continue;
    // Prefer the synchronously-captured stream.projectSlug — sessionProjectMap is
    // populated async and misses streams that just started (same as meta lookup).
    const slug = stream.projectSlug ?? sessionProjectMap.get(sessionId);
    if (slug) {
      counts.set(slug, (counts.get(slug) ?? 0) + 1);
    }
  }
  return counts;
}

/** Check if a specific session has a running active stream */
export function isSessionStreaming(sessionId: string): boolean {
  const stream = activeStreams.get(sessionId);
  return !!stream && stream.status === 'running';
}

/** Check if a session has any pending AskUserQuestion interactions */
export function sessionHasPendingQuestion(sessionId: string): boolean {
  const stream = activeStreams.get(sessionId);
  if (!stream) return false;
  for (const p of stream.pendingPermissions.values()) {
    if (p.interactionType === 'question') return true;
  }
  return false;
}

/** Get pending AskUserQuestion counts grouped by project slug (in-memory, no I/O) */
export function getPendingQuestionCountsByProject(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [sessionId, stream] of activeStreams.entries()) {
    if (stream.status !== 'running') continue;
    let hasQuestion = false;
    for (const p of stream.pendingPermissions.values()) {
      if (p.interactionType === 'question') { hasQuestion = true; break; }
    }
    if (hasQuestion) {
      const slug = sessionProjectMap.get(sessionId);
      if (slug) counts.set(slug, (counts.get(slug) ?? 0) + 1);
    }
  }
  return counts;
}

/** Get session IDs that have active socket connections for a given project */
export function getJoinedSessionIdsByProject(projectSlug: string): Set<string> {
  const sessionIds = new Set<string>();
  for (const [socketId, slug] of socketProjectRoom.entries()) {
    if (slug !== projectSlug) continue;
    const sessionId = socketSessionRoom.get(socketId);
    if (sessionId && UUID_RE.test(sessionId)) {
      sessionIds.add(sessionId);
    }
  }
  return sessionIds;
}


/**
 * Wait for JSONL to contain conversation data, then reload buffer and broadcast.
 * The SDK writes user/assistant messages asynchronously after returning from
 * sendMessageWithCallbacks, so we poll until the data appears.
 */


async function completeBufferAndBroadcast(sessionId: string, projectSlug: string | null | undefined, stream?: ActiveStream): Promise<void> {
  const aborted = stream?.abortController.signal.aborted ?? false;
  const usage = stream?.deferredUsage;

  // Guard: if a new stream has taken over during async polling, skip emit
  // to prevent overwriting the newer stream's client state with stale data.
  const isStreamReplaced = () => stream && activeStreams.has(sessionId) && activeStreams.get(sessionId) !== stream;

  if (projectSlug) {
    try {
      const messages = await pollFileStabilityThenReload(sessionId, projectSlug);
      if (isStreamReplaced()) {
        log.info(`completeBufferAndBroadcast: stream replaced during JSONL polling, skipping emit for ${sessionId}`);
        sessionBufferManager.setStreaming(sessionId, false);
        return;
      }
      sessionBufferManager.setStreaming(sessionId, false);
      io.to(`session:${sessionId}`).emit('stream:complete-messages', {
        sessionId, messages, usage, ...(aborted && { aborted: true }),
      });
    } catch (err) {
      log.error(`completeBufferAndBroadcast: failed for ${sessionId}:`, err);
      if (isStreamReplaced()) {
        log.info(`completeBufferAndBroadcast: stream replaced (error path), skipping emit for ${sessionId}`);
        sessionBufferManager.setStreaming(sessionId, false);
        return;
      }
      sessionBufferManager.setStreaming(sessionId, false);
      const fallback = sessionBufferManager.get(sessionId)?.messages ?? [];
      io.to(`session:${sessionId}`).emit('stream:complete-messages', {
        sessionId, messages: fallback, usage, ...(aborted && { aborted: true }),
      });
    }
  } else {
    sessionBufferManager.setStreaming(sessionId, false);
    const buf = sessionBufferManager.get(sessionId);
    io.to(`session:${sessionId}`).emit('stream:complete-messages', {
      sessionId, messages: buf?.messages ?? [], usage, ...(aborted && { aborted: true }),
    });
  }
}

/**
 * Poll until the JSONL file size stabilizes (3 consecutive checks unchanged),
 * then reload the buffer from the confirmed JSONL data.
 * Used for both normal completion and abort — SDK writes asynchronously
 * after returning from sendMessageWithCallbacks.
 */
const FILE_POLL_INTERVAL_MS = 100;
const FILE_POLL_TIMEOUT_MS = 5000;
const FILE_POLL_STABLE_COUNT = 3;

async function pollFileStabilityThenReload(sessionId: string, projectSlug: string): Promise<HistoryMessage[]> {
  const svc = new SessionService();
  const filePath = svc.getSessionFilePath(projectSlug, sessionId);

  const getFileSize = (): number => {
    try { return existsSync(filePath) ? statSync(filePath).size : -1; } catch { return -1; }
  };

  let lastSize = getFileSize();
  let stableCount = 0;
  const startedAt = Date.now();
  const deadline = startedAt + FILE_POLL_TIMEOUT_MS;

  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, FILE_POLL_INTERVAL_MS));
    const currentSize = getFileSize();
    // Don't count stability if file doesn't exist yet (-1)
    if (currentSize >= 0 && currentSize === lastSize) {
      stableCount++;
      if (stableCount >= FILE_POLL_STABLE_COUNT) break;
    } else {
      stableCount = 0;
      lastSize = currentSize;
    }
  }

  log.info(`pollFileStability: session=${sessionId}, elapsed=${Date.now() - startedAt}ms, stable=${stableCount >= FILE_POLL_STABLE_COUNT}`);
  return sessionBufferManager.reloadFromJSONL(sessionId, projectSlug);
}

/**
 * Wait for all background tasks to complete by watching the session JSONL.
 * The engine returns from `query()` at end_turn while background tasks
 * (Bash/Agent run_in_background, engine-initiated async agents) are still
 * running, then auto-resumes generation in the same session when they finish.
 * The shared poller resolves pendings, registers launches that happen inside
 * follow-up generations (e.g. SendMessage re-engaging an agent), and holds the
 * turn open until the follow-up reaches end_turn.
 *
 * @returns true when settled, false on abort/timeout
 */
async function waitForBackgroundTasks(
  tracker: import('../utils/backgroundTaskTracker.js').BackgroundTaskTracker,
  sessionId: string,
  projectSlug: string | null | undefined,
  abortSignal?: AbortSignal,
  callbacks?: import('@hammoc/shared').StreamCallbacks,
): Promise<boolean> {
  if (!tracker.isWaiting) return true;

  const slug = projectSlug ?? new SessionService().encodeProjectPath('');
  if (!slug) {
    log.warn(`[BG-WAIT] no projectSlug for session ${sessionId}, cannot poll JSONL — skipping wait`);
    return false;
  }

  const filePath = new SessionService().getSessionFilePath(slug, sessionId);
  return waitForBackgroundTasksAndFollowUp({
    filePath,
    tracker,
    abortSignal,
    callbacks,
    logPrefix: `[BG-WAIT ${sessionId.slice(0, 8)}]`,
  });
}

/** Clean up a stream from activeStreams immediately.
 *  Story 27.1: SessionBufferManager retains the messages; no completedBuffer needed. */
function cleanupStream(streamKey: string, expectedStream?: ActiveStream) {
  const current = activeStreams.get(streamKey);

  // Identity guard: if caller specifies the expected stream but a replacement has
  // taken over, don't delete activeStreams (would remove the new stream).
  const replaced = expectedStream && current !== expectedStream;

  // Only delete from activeStreams and clean up socket mappings if the stream
  // hasn't been replaced. When replaced, the new stream owns those resources.
  if (!replaced) {
    // Clear pending question state before removing the stream
    if (current) {
      for (const p of current.pendingPermissions.values()) {
        if (p.interactionType === 'question') {
          emitQuestionChange(streamKey, false);
          break;
        }
      }
    }
    activeStreams.delete(streamKey);
    for (const [sockId, sessId] of socketToSession.entries()) {
      if (sessId === streamKey) socketToSession.delete(sockId);
    }
  }
}

/**
 * Story 38.7: stop a running turn's generation on `stream`, routing to the primitive
 * that actually reaches the engine.
 *
 * On a RESIDENT SDK engine the per-turn abortController is not wired to the
 * (turn-1-created) live query, and `processStream` never polls the abort signal — so a
 * reused turn-2+ generation can ONLY be stopped by `interrupt()` (turn-only; the
 * session/generator survives so the next send continues). A hard abort is kept for the
 * CLI engine (PTY Ctrl+C rides the abortController) or an SDK engine whose query isn't
 * up yet (`resolveStopStrategy` decides). If interrupt() throws on a resident engine —
 * where abort cannot reach its live query — the engine is closed via the registry to
 * unstick the parked stream and force a fresh resume on the next send.
 *
 * The CALLER sets the outcome flag BEFORE calling: `userInterrupted` for a
 * keep-the-session stop (Stop button, chain cancel) or `timedOut` for a
 * treat-as-failure stop (inactivity timeout). This function only decides HOW
 * generation stops, not the turn's success / eviction outcome.
 */
function requestTurnStop(stream: ActiveStream, reason: string): void {
  const svc = stream.chatService;
  const strategy = resolveStopStrategy({ engineMode: stream.engineMode, canInterrupt: !!svc?.interrupt });
  if (strategy === 'interrupt') {
    Promise.resolve(svc!.interrupt!()).catch((err) => {
      log.warn(`interrupt() failed for session ${stream.sessionId} (${reason}), hard aborting + evicting: ${err instanceof Error ? err.message : String(err)}`);
      stream.abortController.abort(reason);
      // A resident live query is unreachable by abort — close it so the parked stream
      // unwinds and the next send resumes fresh from JSONL (crash-reconnect path).
      void engineResidency.remove(stream.sessionId);
    });
  } else {
    stream.abortController.abort(reason);
  }
}

/** Normalize legacy 'never' sync policy to 'streaming' */
function normalizeSyncPolicy(policy: string | undefined): 'streaming' | 'always' {
  return policy === 'streaming' ? 'streaming' : 'always';
}

/**
 * Persist the stream's final permission mode to .hammoc/session-permissions.json.
 * Returns a promise that resolves when persistence is complete (or fails silently).
 * Must be called before sessionProjectMap.delete() for the given sessionId.
 */
async function persistSessionPermissionMode(sessionId: string, mode: PermissionMode, fallbackSlug?: string): Promise<void> {
  const slug = sessionProjectMap.get(sessionId) || fallbackSlug;
  if (!slug) return;
  try {
    const projectPath = await projectService.resolveProjectPath(slug);
    if (projectPath) {
      await projectService.updateSessionPermission(projectPath, sessionId, mode);
    }
  } catch (err) {
    log.error('Failed to persist session permission mode:', err);
  }
}

/**
 * Create a headless ActiveStream (no attached socket) for queue execution.
 * Returns a buffered emit function and a broadcast function for project room delivery.
 * The stream is registered in activeStreams so session:join/reconnect works.
 */
export function createHeadlessStream(
  sessionId: string,
  abortController: AbortController,
  projectSlug?: string
): {
  stream: ActiveStream;
  emit: (event: string, data: unknown) => void;
} {
  // Collect sockets from session room (same as chat:send handler)
  const sockets = new Set<SocketType>();
  if (io) {
    const roomSockets = io.sockets.adapter.rooms.get(`session:${sessionId}`);
    if (roomSockets) {
      for (const socketId of roomSockets) {
        const sock = io.sockets.sockets.get(socketId) as SocketType | undefined;
        if (sock) sockets.add(sock);
      }
    }
  }

  const stream: ActiveStream = {
    sessionId,
    sockets,
    abortController,
    buffer: [],
    pendingPermissions: new Map(),
    status: 'running',
    startedAt: Date.now(),
  };
  activeStreams.set(sessionId, stream);
  // Story 27.1: Initialize SessionBufferManager for headless stream
  sessionBufferManager.create(sessionId, true);
  if (projectSlug) {
    sessionProjectMap.set(sessionId, projectSlug);
  }
  for (const sock of sockets) {
    socketToSession.set(sock.id, sessionId);
  }

  const emit = createStreamEmit(stream);

  return { stream, emit };
}

/**
 * Re-key a stream when SDK assigns a different sessionId than the initial key.
 * Updates activeStreams map and socketToSession references.
 */
export function rekeyStream(stream: ActiveStream, newSessionId: string): void {
  if (stream.sessionId === newSessionId) return;
  // For fork streams, reset startedAt to now. The SDK has finished copying
  // history (all with timestamps <= now) and is about to start generating
  // the response. This lets the streamStartedAt JSONL filter correctly
  // distinguish copied history from the streaming response.
  if (stream.isFork) {
    stream.startedAt = Date.now();
  }
  const oldSessionId = stream.sessionId;
  const projectSlug = sessionProjectMap.get(oldSessionId);
  activeStreams.delete(oldSessionId);
  stream.sessionId = newSessionId;
  activeStreams.set(newSessionId, stream);
  // Story 27.1: Re-key buffer alongside stream
  sessionBufferManager.rekey(oldSessionId, newSessionId);
  if (projectSlug) {
    sessionProjectMap.delete(oldSessionId);
    sessionProjectMap.set(newSessionId, projectSlug);
  }
  for (const sock of stream.sockets) {
    socketToSession.set(sock.id, newSessionId);
    sock.leave(`session:${oldSessionId}`);
    sock.join(`session:${newSessionId}`);
  }
  // Story 38.7: mirror the residency entry onto the SDK-assigned id.
  //  · fork — a fork is a NEW query for a NEW session; register it under the assigned
  //    id WITHOUT disturbing the ORIGINAL session's resident entry (rekey would move
  //    the original's engine, which must stay independent). Registering here (during
  //    the send, before the callback path's turn-end close) is also what makes the
  //    fork engine resident so it survives into the forked session's next turn.
  //  · non-fork — the SDK confirmed a (possibly different) id for the SAME session;
  //    move the resident entry from the old key to the new one.
  // No-op for a CLI engine (register is a feature-detect no-op; nothing registered
  // under the old key for rekey to move).
  if (stream.chatService && stream.engineMode === 'sdk') {
    if (stream.isFork) {
      void engineResidency.register(newSessionId, stream.chatService, stream.engineMode);
    } else {
      engineResidency.rekey(oldSessionId, newSessionId);
    }
  }
}

/**
 * Mark a stream as completed and broadcast stream-change.
 * Story 27.1: Re-parses JSONL → replaces buffer → broadcasts stream:complete-messages.
 */
export async function finalizeStream(sessionId: string): Promise<void> {
  const stream = activeStreams.get(sessionId);
  if (stream) {
    const finalMode = stream.chatService?.getPermissionMode();
    if (finalMode) await persistSessionPermissionMode(sessionId, finalMode);
    stream.status = 'completed';

    // Story 27.1: JSONL is fully written (appendFileSync). Reload buffer from disk
    // and broadcast confirmed messages to all session viewers.
    await completeBufferAndBroadcast(sessionId, sessionProjectMap.get(sessionId), stream);

    // Pass stream reference so cleanupStream won't accidentally clean up a
    // replacement stream that started during the async persistence above.
    cleanupStream(sessionId, stream);
  }
  // Only emit inactive status and clear project mapping if a replacement stream
  // hasn't taken over during the async persistence above. Without this guard,
  // a new running stream would be falsely reported as inactive.
  // Re-read slug at use time to avoid ABA race with stale capture.
  const currentStream = activeStreams.get(sessionId);
  if (!currentStream || currentStream.status !== 'running') {
    const freshSlug = sessionProjectMap.get(sessionId);
    emitStreamChange(sessionId, false, freshSlug ?? null);
    if (freshSlug) {
      sessionProjectMap.delete(sessionId);
      triggerDashboardStatusChange(freshSlug);
    }
  }
}

/**
 * Emit session:stream-change scoped to the project room when projectSlug is known,
 * falling back to global broadcast otherwise.
 */
function emitStreamChange(sessionId: string, active: boolean, projectSlug: string | null): void {
  const payload = { sessionId, active, projectSlug };
  if (projectSlug) {
    io.to(`project:${projectSlug}`).emit('session:stream-change', payload);
  } else {
    io.emit('session:stream-change', payload);
  }
  // When streaming ends, check if sockets are still connected to the session.
  // If so, transition from "streaming" to "waiting" for session list viewers.
  if (!active && projectSlug) {
    const room = io.sockets.adapter.rooms.get(`session:${sessionId}`);
    if (room && room.size > 0) {
      io.to(`project:${projectSlug}`).emit('session:waiting-change', { sessionId, waiting: true, projectSlug });
    }
  }
}

/**
 * Emit session:question-change when an AskUserQuestion becomes pending or is resolved.
 * Scoped to the project room so only relevant session list viewers receive it.
 */
function emitQuestionChange(sessionId: string, hasPendingQuestion: boolean): void {
  const projectSlug = sessionProjectMap.get(sessionId);
  if (projectSlug) {
    io.to(`project:${projectSlug}`).emit('session:question-change', { sessionId, hasPendingQuestion, projectSlug });
    triggerDashboardStatusChange(projectSlug);
  }
}

/**
 * Story 38.3: settle and clear every pending permission / AskUserQuestion for a
 * stream. On Stop (interrupt or abort) the `canUseTool` gate may be parked awaiting a
 * user response that will now never come — resolving each as "denied" unblocks that
 * awaited promise (so the SDK isn't left waiting on a permission), and clearing the
 * map prevents a leak. Also clears the question badge. No-op when nothing is pending.
 */
function settleStreamPermissions(stream: ActiveStream, sessionId: string): void {
  if (stream.pendingPermissions.size === 0) return;
  for (const pending of stream.pendingPermissions.values()) {
    try {
      pending.resolve({ approved: false });
    } catch {
      /* already settled */
    }
  }
  stream.pendingPermissions.clear();
  emitQuestionChange(sessionId, false);
}

/**
 * Broadcast session:stream-change to project room (or all clients as fallback).
 * Used by queue service to signal stream start/end.
 * Story 20.1: Also triggers dashboard status change when projectSlug is known.
 */
export function broadcastStreamChange(sessionId: string, active: boolean): void {
  const slug = sessionProjectMap.get(sessionId);
  emitStreamChange(sessionId, active, slug ?? null);
  if (slug) {
    triggerDashboardStatusChange(slug);
    if (!active) sessionProjectMap.delete(sessionId);
  }
}

/**
 * Match Accept-Language header against SUPPORTED_LANGUAGES.
 * Returns the first matching language code or null.
 */
function matchAcceptLanguage(header: string | undefined): string | null {
  if (!header) return null;
  const parts = header.split(',').map(part => {
    const [lang, qStr] = part.trim().split(';q=');
    return { lang: lang.trim().split('-')[0].toLowerCase(), q: qStr ? parseFloat(qStr) : 1.0 };
  }).sort((a, b) => b.q - a.q);
  for (const { lang } of parts) {
    if ((SUPPORTED_LANGUAGES as readonly string[]).includes(lang)) {
      return lang;
    }
  }
  return null;
}

/**
 * Initialize Socket.io server with the HTTP server
 * @param httpServer - HTTP server instance from Express
 * @returns Socket.io server instance
 * [Source: Story 2.5 - Task 4]
 */
export async function initializeWebSocket(
  httpServer: HttpServer
): Promise<SocketIOServer<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>> {
  io = new SocketIOServer(httpServer, {
    cors: config.cors,
    maxHttpBufferSize: 100 * 1024 * 1024, // 100MB for base64 image payloads
  });

  // Story 38.7: seed the residency config from disk and begin the periodic idle
  // sweep. Activation without the sweep would let resident engines accumulate
  // unbounded — starting it here is the mandatory other half of "무정책 상주 금지".
  // The sweep timer is unref'd (never keeps the process alive on its own).
  try {
    refreshResidencyConfig(await preferencesService.getEffectivePreferences());
  } catch {
    // Fall back to the DEFAULT-derived config already in `residencyConfig`.
  }
  engineResidency.start();

  // Mirror project-room membership into fileWatcherService so every code path
  // that calls socket.join/leave with a `project:<slug>` room transparently
  // starts or stops the chokidar watcher for that project. socket.io emits
  // join-room/leave-room exactly once per (socket, room) transition, so the
  // service's ref count aligns with the number of sockets currently in the room.
  const projectRoomAdapter = io.of('/').adapter;
  projectRoomAdapter.on('join-room', (room, _id) => {
    if (!room.startsWith('project:')) return;
    const slug = room.slice('project:'.length);
    projectService
      .resolveOriginalPath(slug)
      .then((projectRoot) => fileWatcherService.ensureWatcher(slug, projectRoot))
      .catch(() => {
        // Project not found — nothing to watch; silently skip.
      });
  });
  projectRoomAdapter.on('leave-room', (room, _id) => {
    if (!room.startsWith('project:')) return;
    const slug = room.slice('project:'.length);
    fileWatcherService.releaseWatcher(slug);
  });

  // Session middleware for WebSocket (Story 2.5 - Task 4)
  const sessionMiddleware = await createSessionMiddleware();

  // Parse session from cookie for Socket.io connections.
  // cookie-session + on-headers expect a response-like object; a real
  // ServerResponse would try to send headers over the upgraded WebSocket.
  io.use((socket, next) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = { getHeader() {}, setHeader() {}, writeHead() {} } as any;
    sessionMiddleware(socket.request as any, res, next as any);
  });

  // Authentication middleware (Story 2.5 - Task 4)
  io.use((socket, next) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const session = (socket.request as any).session;

    if (session?.authenticated) {
      return next();
    }

    return next(new Error('Unauthorized'));
  });

  io.on('connection', (socket) => {
    connectedClients++;
    log.info(`Client connected. Total: ${connectedClients}`);

    // Set default language synchronously; resolved asynchronously below.
    // Handlers read socket.data.language at invocation time (not capture time).
    socket.data.language = 'en';

    // Resolve language preference and send terminal:access asynchronously.
    // Event listeners are registered synchronously below to prevent race conditions
    // where early client emits could be dropped during async preference loading.
    (async () => {
      try {
        const prefs = await preferencesService.readPreferences();
        const prefLang = prefs.language && SUPPORTED_LANGUAGES.includes(prefs.language as typeof SUPPORTED_LANGUAGES[number])
          ? prefs.language : null;
        const headerLang = matchAcceptLanguage(socket.request?.headers?.['accept-language']);
        socket.data.language = prefLang || headerLang || 'en';
      } catch {
        // Keep default 'en'
      }

      // Story 17.5: Send terminal access info on connection (after language resolved)
      const lang = socket.data.language || 'en';
      const t = i18next.getFixedT(lang);
      try {
        const clientIP = extractClientIP(socket);
        const isLocal = isLocalIP(clientIP);
        const terminalEnabled = preferencesService.getTerminalEnabled();
        socket.emit('terminal:access', {
          allowed: terminalEnabled && isLocal,
          enabled: terminalEnabled,
          reason: !terminalEnabled
            ? t('ws.error.terminalDisabled')
            : !isLocal
            ? t('ws.error.terminalAccessDenied')
            : undefined,
        });
      } catch (err) {
        log.error('Failed to send terminal:access event:', err);
        // Fail-closed: report as disabled
        socket.emit('terminal:access', {
          allowed: false,
          enabled: false,
          reason: t('ws.error.terminalDisabled'),
        });
      }
    })();

    // Allow clients to re-request terminal access info (e.g., after late listener registration)
    socket.on('terminal:access:request', () => {
      try {
        const lang = socket.data.language || 'en';
        const t = i18next.getFixedT(lang);
        const clientIP = extractClientIP(socket);
        const isLocal = isLocalIP(clientIP);
        const terminalEnabled = preferencesService.getTerminalEnabled();
        socket.emit('terminal:access', {
          allowed: terminalEnabled && isLocal,
          enabled: terminalEnabled,
          reason: !terminalEnabled
            ? t('ws.error.terminalDisabled')
            : !isLocal
            ? t('ws.error.terminalAccessDenied')
            : undefined,
        });
      } catch {
        socket.emit('terminal:access', { allowed: false, enabled: false });
      }
    });

    // Start rate limit polling on first client connection
    if (connectedClients === 1) {
      rateLimitProbeService.startPolling(
        (data) => { io.emit('rateLimit:update', data); },
        (data) => { io.emit('apiHealth:update', data); },
        (throttledUntil) => { io.emit('rateLimit:throttled', { throttledUntil }); },
      );
    }

    // Send cached rate limit data immediately to newly connected client
    const cachedRateLimit = rateLimitProbeService.getCachedResult();
    if (cachedRateLimit) {
      socket.emit('rateLimit:update', cachedRateLimit);
    }

    // Inside a usage-API Retry-After window the cache is empty and no rateLimit:update can
    // arrive until the recovery poll — tell the connecting client honestly why the bars are
    // empty instead of leaving it on "checking…".
    const usageThrottledUntil = rateLimitProbeService.getThrottledUntil();
    if (usageThrottledUntil) {
      socket.emit('rateLimit:throttled', { throttledUntil: usageThrottledUntil });
    }

    // Send cached API health status to newly connected client
    const cachedHealth = rateLimitProbeService.getApiHealth();
    if (cachedHealth) {
      socket.emit('apiHealth:update', cachedHealth);
    }

    // Handle chat:send event — background streaming with reconnect support
    socket.on('chat:send', async (data) => {
      const lang = socket.data.language || 'en';
      const t = i18next.getFixedT(lang);
      // Reject if queue has locked this session (server-side enforcement)
      if (data.sessionId) {
        for (const [, qs] of queueInstances()) {
          if (qs.lockedSessionId === data.sessionId) {
            socket.emit('error', {
              code: ERROR_CODES.CHAT_ERROR,
              message: t('ws.error.queueSessionLocked'),
            });
            return;
          }
        }
      }
      const abortController = new AbortController();
      const streamKey = data.sessionId || `pending-${socket.id}`;

      // Abort existing active stream for same session — notify all watchers
      const existingStream = activeStreams.get(streamKey);
      if (existingStream && existingStream.status === 'running') {
        for (const sock of existingStream.sockets) {
          if (sock.id !== socket.id) {
            sock.emit('stream:detached', { sessionId: streamKey, reason: 'another-client' });
            socketToSession.delete(sock.id);
          }
        }
        existingStream.abortController.abort('another-client');
        // Story 38.7: a resident engine's live query is unreachable by the old turn's
        // abort (and this replacement send is about to build a new stream on the SAME
        // session key). Evict + close the old resident SYNCHRONOUSLY (the map delete is
        // synchronous) so the replacement's registry.get() misses and creates a fresh,
        // resuming engine — avoiding two turns racing one shared iterator. The close
        // also unwinds the old turn's parked stream.
        void engineResidency.remove(streamKey);
      }

      // Ensure this socket is in the session room so that chain:add events
      // emitted right after chat:send pass the room membership check.
      // Only join the room — do NOT update socketSessionRoom here, because
      // session:join uses it to find and leave the previous session room.
      // Overwriting it early would prevent proper cleanup of old rooms.
      if (data.sessionId && !socket.rooms.has(`session:${streamKey}`)) {
        socket.join(`session:${streamKey}`);
      }

      // Collect all sockets viewing this session (from persistent session room)
      const initialSockets = new Set<SocketType>([socket]);
      const roomSockets = io.sockets.adapter.rooms.get(`session:${streamKey}`);
      if (roomSockets) {
        for (const socketId of roomSockets) {
          const roomSocket = io.sockets.sockets.get(socketId) as SocketType | undefined;
          if (roomSocket && roomSocket.id !== socket.id) {
            initialSockets.add(roomSocket);
          }
        }
      }

      const stream: ActiveStream = {
        sessionId: streamKey,
        sockets: initialSockets,
        abortController,
        buffer: [],
        pendingPermissions: new Map(),
        status: 'running',
        startedAt: Date.now(),
        resumeSessionAt: data.resumeSessionAt,
        expectedBranchTotal: data.expectedBranchTotal,
        isFork: !!data.forkSession,
        // Captured up front so a file-less waiting session (esp. the CLI boot window)
        // can be listed for its project with a real preview even if the client has
        // already left the session view (joinedIds would no longer include it).
        projectSlug: data.workingDirectory
          ? sessionService.encodeProjectPath(data.workingDirectory)
          : undefined,
        firstPrompt: data.content || undefined,
      };
      activeStreams.set(streamKey, stream);
      // Bump drain generation so any pending scheduled drain is invalidated
      chainDrainGeneration.set(streamKey, (chainDrainGeneration.get(streamKey) || 0) + 1);
      for (const sock of initialSockets) {
        socketToSession.set(sock.id, streamKey);
      }

      // Story 27.1: Initialize SessionBufferManager for this stream
      sessionBufferManager.create(streamKey, true);

      // Story 20.1: Populate session→project mapping for dashboard triggers
      projectService.findProjectByPath(data.workingDirectory).then(async (project) => {
        if (project && stream.status === 'running') {
          sessionProjectMap.set(stream.sessionId, project.projectSlug);
          triggerDashboardStatusChange(project.projectSlug);
        }
      }).catch(() => {});

      try {
        const sendSuccess = await handleChatSend(stream, data, abortController, lang);
        if (sendSuccess) chainResumableSessions.add(stream.sessionId);

        // Hammoc invariant: end_turn = done. If background tasks are pending
        // when the stream ends (run_in_background OR the engine deciding to
        // background a subagent on its own), the SDK returns at end_turn while
        // those tasks keep running, then auto-resumes into the JSONL. Wait for
        // completion AND the auto-resume follow-up before declaring the turn
        // done — otherwise queue/chain advance prematurely, session status
        // flips to idle, and completion notifications fire early. The stream
        // stays in activeStreams during the wait, blocking chain drain or
        // replacement.
        //
        // markMainEnded must happen HERE: the browser path replaces
        // callbacks.onComplete (completion deferral), so the streamCallbacks-
        // level markMainEnded never fires on this path. Gated on sendSuccess —
        // after an error/abort the engine process is not trustworthy to ever
        // deliver a completion notification, so waiting would only hang.
        if (sendSuccess) stream.backgroundTracker?.markMainEnded();
        // Story 38.3: a user interrupt (Stop) means "stop now" — do NOT hold the turn
        // waiting on background tasks. The hard-abort path already short-circuits this
        // via its aborted signal; the interrupt path leaves the signal unset, so gate
        // on the flag explicitly.
        const bgTracker = stream.backgroundTracker;
        if (shouldWaitForBackgroundTasks(!!stream.userInterrupted, !!bgTracker?.isWaiting)) {
          const bgSlug = sessionProjectMap.get(stream.sessionId) ?? null;
          await waitForBackgroundTasks(bgTracker!, stream.sessionId, bgSlug, abortController.signal, stream.streamCallbacks);
        }
      } finally {
        stream.status = 'completed';
        const endedSessionId = stream.sessionId;
        const isCurrentStream = activeStreams.get(endedSessionId) === stream;
        log.info(`[CHAIN-DRAIN] chat:send finally: endedSessionId=${endedSessionId}, isCurrentStream=${isCurrentStream}, socketsOnStream=${stream.sockets.size}`);
        // Only cleanup if this stream is still the active one for this session.
        // A replacement stream (from another chat:send) may have already taken over
        // the same key — deleting it would be a race condition.
        if (isCurrentStream) {
          // Story 27.1: JSONL is fully written (appendFileSync). Reload buffer
          // from disk and broadcast confirmed messages to all session viewers.
          const sendEndSlug = sessionProjectMap.get(endedSessionId) ?? null;
          await completeBufferAndBroadcast(endedSessionId, sendEndSlug, stream);

          // Re-check after async operation — a new chat:send may have replaced
          // this stream during JSONL polling, taking over activeStreams/socketToSession.
          // Cleaning up or emitting inactive would corrupt the replacement stream.
          if (activeStreams.get(endedSessionId) !== stream && activeStreams.has(endedSessionId)) {
            log.info(`chat:send finally: stream replaced after completeBufferAndBroadcast for ${endedSessionId}, skipping cleanup`);
          } else {

          cleanupStream(endedSessionId, stream);
          emitStreamChange(endedSessionId, false, sendEndSlug);
          // Persist per-session permission mode before cleanup
          const sendFinalMode = stream.chatService?.getPermissionMode();
          if (sendFinalMode) await persistSessionPermissionMode(endedSessionId, sendFinalMode);

          // Story 20.1: Trigger dashboard status change on stream end
          const endProjectSlug = sessionProjectMap.get(endedSessionId);
          if (endProjectSlug) {
            // Update sessions-index.json so future list queries hit cache
            new SessionService().updateSessionIndex(endProjectSlug, endedSessionId).catch((err) => {
              log.warn(`Failed to update session index: project=${endProjectSlug} session=${endedSessionId}`, err);
            });
            triggerDashboardStatusChange(endProjectSlug);
            sessionProjectMap.delete(endedSessionId);
          }

          // Story 24.1: Schedule chain drain if pending items exist (browser-independent)
          const pendingChain = chainState.get(endedSessionId);
          const pendingCount = pendingChain?.filter(item => item.status === 'pending').length ?? 0;
          log.info(`[CHAIN-DRAIN] chat:send finally: chainItems=${pendingChain?.length ?? 0}, pendingCount=${pendingCount}, statuses=${JSON.stringify(pendingChain?.map(i => ({ id: i.id.slice(0, 8), status: i.status })) ?? [])}`);
          if (pendingChain && pendingChain.some(item => item.status === 'pending')) {
            scheduleChainDrain(endedSessionId, lang);
          } else {
            log.info(`[CHAIN-DRAIN] chat:send finally: no pending chain items, calling cleanupChainIfIdle for ${endedSessionId}`);
            cleanupChainIfIdle(endedSessionId);
          }

          } // end re-check else (stream not replaced after await)
        } else {
          log.warn(`[CHAIN-DRAIN] chat:send finally: stream is NOT current active stream (replaced?): endedSessionId=${endedSessionId}`);
        }
      }
    });

    // Handle permission:respond event — route to ActiveStream (covers both normal chat and queue)
    socket.on('permission:respond', (data) => {
      const sessionId = socketToSession.get(socket.id);
      if (!sessionId) return;
      const stream = activeStreams.get(sessionId);
      if (!stream) return;
      const pending = stream.pendingPermissions.get(data.requestId);
      if (pending) {
        const wasQuestion = pending.interactionType === 'question';
        pending.resolve({ approved: data.approved, response: data.response });
        stream.pendingPermissions.delete(data.requestId);
        if (wasQuestion) emitQuestionChange(sessionId, sessionHasPendingQuestion(sessionId));
        // Broadcast the actual resolution to all OTHER viewers so their
        // tool/interactive cards can show the correct approve/deny state.
        // Also buffer via createStreamEmit so reconnecting clients see the
        // resolved state instead of a stale 'waiting' permission card.
        const emit = createStreamEmit(stream);
        emit('permission:resolved', {
          requestId: data.requestId,
          approved: data.approved,
          interactionType: data.interactionType,
          response: data.response,
        });
      } else {
        // Permission already resolved by another viewer — notify sender
        socket.emit('permission:already-resolved', { requestId: data.requestId });
      }
    });

    // Handle chat:abort event — the Stop button. Story 38.3 splits the single
    // "abort the whole SDK stream" path into two:
    //   • SDK engine → INTERRUPT (turn-only): stop just this turn's generation via
    //     the persistent query's interrupt(), keeping the session/generator alive so
    //     the conversation can continue (the point of Epic 38). The interrupted turn
    //     ends with an error result, which handleChatSend suppresses (userInterrupted).
    //   • CLI engine → ABORT (unchanged): the PTY Ctrl+C path runs off the
    //     abortController signal, so CLI keeps aborting the controller as before.
    // The wire event is unchanged (no new field) — the split is server-internal, and
    // the observable outcome (streaming stops for every viewer) is preserved. Explicit
    // session teardown (close()) still flows through the existing teardown events
    // (another-client / chain-cleared / disconnect); higher-level session lifecycle is
    // Story 38.5.
    socket.on('chat:abort', () => {
      const sessionId = socketToSession.get(socket.id);
      if (!sessionId) return;
      const stream = activeStreams.get(sessionId);
      if (stream && stream.status === 'running') {
        // Emit stop notification to all connected viewers BEFORE triggering the stop.
        // This ensures passive viewers (who didn't initiate it) also receive a
        // completion signal, preventing them from being stuck in isStreaming=true.
        for (const sock of stream.sockets) {
          sock.emit('stream:detached', { sessionId, reason: 'user-abort' });
        }
        // Settle any parked permission/AskUserQuestion first so canUseTool unblocks
        // and nothing leaks — for both engines.
        settleStreamPermissions(stream, sessionId);

        // Story 38.3 AC1 / 38.7: mark the turn as a user stop (its interrupt error
        // result is suppressed) and route to interrupt (SDK, turn-only — the session
        // survives so it can continue) or a hard abort (CLI / boot window). On a
        // resident SDK engine this is the ONLY way to reach the reused live query.
        stream.userInterrupted = true;
        requestTurnStop(stream, 'user-abort');
      }

      // Also clear any pending prompt chain — user expects everything to stop.
      // Always bump generation to invalidate any in-flight drain timers,
      // even if chainState is already empty (stale timer edge case).
      const gen = (chainDrainGeneration.get(sessionId) || 0) + 1;
      chainDrainGeneration.set(sessionId, gen);
      const chainItems = chainState.get(sessionId);
      if (chainItems && chainItems.length > 0) {
        chainState.set(sessionId, []);
        broadcastChainUpdate(sessionId);
        // Do NOT call cleanupChainIfIdle here — the active stream still exists
        // and scheduleChainDrain's finally block will handle cleanup after it completes.
        clearPersistedFailures(sessionId)
          .then(() => {
            // Guard: only broadcast if no new chain was started since this abort
            if (chainDrainGeneration.get(sessionId) === gen) {
              broadcastChainUpdate(sessionId);
            }
          })
          .catch((err) => {
            log.error(`Failed to clear persisted failures for session ${sessionId}:`, err);
          });
      }
    });

    // Handle permission:mode-change — update SDK permission mode and broadcast to viewers
    socket.on('permission:mode-change', async (data) => {
      const sessionId = socketToSession.get(socket.id) || socketSessionRoom.get(socket.id);
      if (!sessionId) return;

      const { mode, projectSlug } = data;
      const stream = activeStreams.get(sessionId);

      // Story 37.5: the CLI engine's setPermissionMode runs a live Shift+Tab closed loop and may
      // LAND on a different mode than requested (fail-safe / off-cycle). setPermissionMode returns
      // void (signature unchanged), so we read the *verified* applied mode back via
      // getPermissionMode() and broadcast/persist THAT — not the inbound request value. Without the
      // read-back the requested mode would be broadcast even on a fail-safe (the live screen never
      // reached it), silently violating AC3 ("verified, not assumed"). SDK mode: getPermissionMode()
      // == requested, so the read-back is a harmless no-op there.
      let effectiveMode = mode as PermissionMode;
      let modeDiverged = false; // verified mode differed from the request (CLI fail-safe / off-cycle)

      // 1) Update the engine's permission mode — only when stream is actively running
      if (stream?.chatService && stream.status === 'running') {
        try {
          await stream.chatService.setPermissionMode(mode);
          effectiveMode = stream.chatService.getPermissionMode(); // verified (closed-loop) mode
          modeDiverged = effectiveMode !== mode;
          log.debug(
            `Permission mode requested "${mode}", applied "${effectiveMode}" for session ${sessionId}`,
          );
        } catch (err) {
          log.error('Failed to change permission mode:', err);
          return; // Don't persist or broadcast a mode that failed to apply
        }
      }

      // Update pending chain items so the next drain uses the new mode. Use the verified mode so a
      // CLI fail-safe also corrects the next-spawn posture (== request on every non-CLI/non-diverged
      // path). Outside the running-stream block because mode can change between turns
      // (e.g., during the 1s chain drain delay when no stream is active).
      const chainItems = chainState.get(sessionId);
      if (chainItems) {
        for (const item of chainItems) {
          if (item.status === 'pending' || item.status === 'sending') {
            item.permissionMode = effectiveMode;
          }
        }
      }

      // 2) Always persist per-session permission mode (read only when policy is 'always')
      // Use projectSlug from client as fallback when sessionProjectMap entry is gone (stream ended)
      await persistSessionPermissionMode(sessionId, effectiveMode, projectSlug);

      // 3) Broadcast to other viewers based on sync policy
      let syncPolicy: 'streaming' | 'always' = 'always';
      try {
        const prefs = await preferencesService.readPreferences();
        syncPolicy = normalizeSyncPolicy(prefs.permissionSyncPolicy);
      } catch (err) {
        log.error('Failed to read preferences for sync policy:', err);
      }
      if (syncPolicy === 'streaming' && stream?.status !== 'running') return;

      // 'always' or ('streaming' + running) → broadcast the VERIFIED mode via Socket.io room.
      socket.to(`session:${sessionId}`).emit('permission:mode-change', { mode: effectiveMode });
      // Story 37.5: originator convergence. The broadcast above excludes the sending socket
      // (socket.to), so on a fail-safe (verified ≠ requested) the SENDER's selector would stay on
      // the wrong requested value. Echo the verified mode back to the sender ONLY in that case; the
      // normal path (verified == requested) leaves the sender's optimistic value correct, so no
      // redundant self-echo is sent.
      if (modeDiverged) {
        socket.emit('permission:mode-change', { mode: effectiveMode });
      }
    });

    // Handle session:join event — attach socket to active running stream (broadcast)
    // Also joins a persistent Socket.io room so future streams auto-include this socket.
    socket.on('session:join', (sessionId: string, projectSlug?: string) => {
      // Dedup guard: if the same socket re-emits session:join for the same
      // session it's already in, skip the history / buffer-replay emissions
      // below. Room and stream.sockets membership are already correct, and
      // redundant replays on every reconnect (see ea66988 client-side change)
      // would cost extra bandwidth and trigger unnecessary client re-renders.
      const alreadyJoinedSame = socketSessionRoom.get(socket.id) === sessionId;

      // Detach this socket from any previously-attached stream to prevent
      // events from the old stream leaking to a different session's listeners
      const prevSessionId = socketToSession.get(socket.id);
      if (prevSessionId && prevSessionId !== sessionId) {
        const prevStream = activeStreams.get(prevSessionId);
        if (prevStream) {
          prevStream.sockets.delete(socket);
        }
        socketToSession.delete(socket.id);
        socket.leave(`session:${prevSessionId}`);
      }
      // Also leave previous session room even when no active stream existed
      // (socketToSession is only set when a stream is running)
      const prevRoomSessionId = socketSessionRoom.get(socket.id);
      if (prevRoomSessionId && prevRoomSessionId !== sessionId && prevRoomSessionId !== prevSessionId) {
        socket.leave(`session:${prevRoomSessionId}`);
      }

      // Join persistent session room (survives beyond ActiveStream lifecycle).
      // socket.join() is idempotent — safe to call even if already joined.
      socket.join(`session:${sessionId}`);
      // Leave previous project room if switching projects (or if new join has no projectSlug)
      const prevProjectRoom = socketProjectRoom.get(socket.id);
      if (prevProjectRoom && prevProjectRoom !== projectSlug) {
        socket.leave(`project:${prevProjectRoom}`);
        socketProjectRoom.delete(socket.id);
      }
      // Join project room so scoped events (e.g., session:stream-change) are received
      if (projectSlug) {
        socket.join(`project:${projectSlug}`);
        socketProjectRoom.set(socket.id, projectSlug);
      }
      // Story 24.3: Track session room membership for session:leave room management
      socketSessionRoom.set(socket.id, sessionId);

      // Register sessionProjectMap on join so leave cleanup can find the slug.
      if (projectSlug && UUID_RE.test(sessionId)) {
        if (!sessionProjectMap.has(sessionId)) {
          sessionProjectMap.set(sessionId, projectSlug);
        }
      }

      // Notify session list viewers that this session is now connected (waiting).
      // Skip if the session is actively streaming — it's already shown as streaming.
      if (projectSlug && UUID_RE.test(sessionId) && !activeStreams.has(sessionId)) {
        socket.to(`project:${projectSlug}`).emit('session:waiting-change', { sessionId, waiting: true, projectSlug });
      }

      const stream = activeStreams.get(sessionId);

      // Story 24.1: Send current chain state on join (in-memory + persisted failures)
      // Only attempt disk read for valid UUID sessionIds to avoid unbounded lock map growth
      if (UUID_RE.test(sessionId)) {
        withChainFailureLock(sessionId, async () => {
          return projectService.readChainFailures(sessionId);
        }).then(failures => {
          // Re-read in-memory state now (may have changed during async disk read)
          const freshItems = (chainState.get(sessionId) || []).map(toPublicChainItem);
          const allItems = [...freshItems, ...failures];
          socket.emit('chain:update', { sessionId, items: allItems });
        }).catch((err) => {
          log.error(`Failed to read chain failures on join (session ${sessionId}):`, err);
          const freshItems = (chainState.get(sessionId) || []).map(toPublicChainItem);
          socket.emit('chain:update', { sessionId, items: freshItems });
        });
      } else {
        // Non-UUID session: only send in-memory chain state (no disk persistence)
        const freshItems = (chainState.get(sessionId) || []).map(toPublicChainItem);
        socket.emit('chain:update', { sessionId, items: freshItems });
      }

      // Dedup: a duplicate session:join from the already-present socket for
      // the same session doesn't need history / buffer-replay — the socket
      // already has them. Room membership and chain:update above are idempotent
      // and cheap, so we let those run.
      if (alreadyJoinedSame) {
        return;
      }

      // Story 37.8: CLI mirror late-join / refresh sync. If this session has a cached screen
      // frame (refreshed each ~100ms during a turn and at teardown), push it once to THIS
      // socket so a newly-connected or refreshed browser initializes to the CURRENT claude
      // screen (color intact), then follows live cli:screen-frame updates. Room-wide broadcast
      // is unnecessary (sockets already in the room are live-current). A browser refresh
      // reconnects with a NEW socket id, so it is past the alreadyJoinedSame dedup above and
      // receives the frame — only a same-socket re-join is deduped. Cache miss (e.g. SDK mode,
      // or before the first turn ends) → no emit, blank-screen fallback, unchanged from before.
      const cachedScreen = getCliScreen(sessionId);
      if (cachedScreen) {
        socket.emit('cli:screen-frame', { sessionId, frame: cachedScreen });
      }

      // Resync the soft screen-stall flag (CLI mode). cli:screen-stall is emitted only on a
      // stalled↔live transition, so a socket that joined / reconnected AFTER the stall began
      // (tab switch, mobile sleep/wake) never saw it and would otherwise show a stale card.
      // Re-send the current flag once so the stall notice matches reality. Only when stalled:
      // the client resets the flag to false on stream restore, so a false needs no wire traffic.
      if (getCliScreenStall(sessionId)) {
        socket.emit('cli:screen-stall', { sessionId, stalled: true });
      }

      if (!stream || stream.status !== 'running') {
        // Story 27.1: Deliver buffer messages via stream:history (no HTTP fetch needed).
        // Wrapped in a helper that re-checks activeStreams because the async
        // preference-read path can yield, and a new stream may start in between.
        const emitInactiveWithHistory = async (permissionMode?: PermissionMode) => {
          // Stale callback guard: if the socket has left this session (moved to
          // another session or disconnected), don't emit anything for the old session.
          if (socketSessionRoom.get(socket.id) !== sessionId || !socket.connected) {
            return;
          }

          // Re-check: if a running stream appeared during async wait, emit active
          // state instead of stale inactive. Without this, the client would miss
          // the initial stream:status/stream:history for the new stream.
          const freshStream = activeStreams.get(sessionId);
          if (freshStream && freshStream.status === 'running') {
            socketToSession.set(socket.id, sessionId);
            const freshMode = freshStream.chatService?.getPermissionMode();
            // Deliver buffer messages (history + streaming data so far)
            const buf = sessionBufferManager.get(sessionId);
            if (buf && buf.messages.length > 0) {
              socket.emit('stream:history', { sessionId, messages: buf.messages });
            }
            socket.emit('stream:status', { active: true, sessionId, permissionMode: freshMode });
            socket.emit('stream:buffer-replay', { sessionId, events: [...freshStream.buffer], engineMode: freshStream.engineMode });
            freshStream.sockets.add(socket);
            return;
          }

          // Completed stream still flushing (polling JSONL): deliver history +
          // raw buffer replay so the joining browser sees the full conversation
          // immediately, matching what already-connected browsers saw via live events.
          // stream:complete-messages will follow shortly with confirmed data.
          const completedStream = freshStream ?? activeStreams.get(sessionId);
          if (completedStream && completedStream.status === 'completed' && completedStream.buffer.length > 0) {
            socketToSession.set(socket.id, sessionId);
            const buf = sessionBufferManager.get(sessionId);
            if (buf && buf.messages.length > 0) {
              socket.emit('stream:history', { sessionId, messages: buf.messages });
            }
            socket.emit('stream:status', { active: true, sessionId, permissionMode });
            socket.emit('stream:buffer-replay', { sessionId, events: [...completedStream.buffer], engineMode: completedStream.engineMode });
            completedStream.sockets.add(socket);
            return;
          }

          // Inactive: deliver buffer messages or parse JSONL as fallback
          let buf = sessionBufferManager.get(sessionId);
          const resolvedSlug = projectSlug || sessionProjectMap.get(sessionId);
          if (!buf && resolvedSlug) {
            // Buffer missing (server restart or first visit) — parse JSONL and create buffer
            sessionBufferManager.create(sessionId);
            try {
              await sessionBufferManager.reloadFromJSONL(sessionId, resolvedSlug);
              buf = sessionBufferManager.get(sessionId);
            } catch (err) {
              log.warn(`session:join: failed to load JSONL for ${sessionId}:`, err);
            }
          }
          if (buf && buf.messages.length > 0) {
            socket.emit('stream:history', { sessionId, messages: buf.messages });
          }
          socket.emit('stream:status', { active: false, sessionId, permissionMode });
        };

        // For 'always' sync policy, restore per-session permission mode from disk
        const resolvedSlug = projectSlug || sessionProjectMap.get(sessionId);
        if (resolvedSlug && UUID_RE.test(sessionId)) {
          preferencesService.readPreferences().then(async (prefs) => {
            if (normalizeSyncPolicy(prefs.permissionSyncPolicy) === 'always') {
              const projectPath = await projectService.resolveProjectPath(resolvedSlug);
              if (projectPath) {
                const perms = await projectService.readSessionPermissions(projectPath);
                const savedMode = perms[sessionId] as PermissionMode | undefined;
                await emitInactiveWithHistory(savedMode);
                return;
              }
            }
            await emitInactiveWithHistory();
          }).catch(() => {
            emitInactiveWithHistory();
          });
        } else {
          emitInactiveWithHistory();
        }
        return;
      }

      socketToSession.set(socket.id, sessionId);

      const permissionMode = stream.chatService?.getPermissionMode();

      // Story 27.1: Deliver buffer messages (history + streaming data accumulated so far)
      // so a new browser joining mid-stream sees the full context immediately.
      const buf = sessionBufferManager.get(sessionId);
      // Buffer may have been destroyed if all sockets left briefly — recover from JSONL
      if (!buf) {
        const slug = sessionProjectMap.get(sessionId);
        if (slug) {
          sessionBufferManager.create(sessionId, true);
          sessionBufferManager.reloadFromJSONL(sessionId, slug)
            .then(() => {
              const recovered = sessionBufferManager.get(sessionId);
              if (recovered && recovered.messages.length > 0) {
                socket.emit('stream:history', { sessionId, messages: recovered.messages });
              }
            })
            .catch(() => { /* best effort */ });
        }
      }
      if (buf && buf.messages.length > 0) {
        socket.emit('stream:history', { sessionId, messages: buf.messages });
      }
      socket.emit('stream:status', { active: true, sessionId, permissionMode });
      // Replay raw event buffer so the client can build streaming segments
      socket.emit('stream:buffer-replay', { sessionId, events: [...stream.buffer], engineMode: stream.engineMode });

      // NOW add to broadcast set — live events flow from here
      stream.sockets.add(socket);
    });

    // Story 37.8: CLI mirror collapse/expand + remount restore. The mirror panel emits this
    // (no payload) whenever it (re)mounts; resolve the socket's current session and push a
    // one-time cli:screen-frame from the screen cache. A collapse/expand or panel remount does
    // NOT re-fire session:join, so this control channel is how the panel pulls the current
    // screen. Cache miss (SDK mode / before first turn / no session) → no-op.
    socket.on('cli:request-screen-frame', () => {
      const sid = socketToSession.get(socket.id) ?? socketSessionRoom.get(socket.id);
      if (!sid) return;
      const cachedFrame = getCliScreen(sid);
      if (cachedFrame) {
        socket.emit('cli:screen-frame', { sessionId: sid, frame: cachedFrame });
      }
    });

    // CLI debug log relay — client sends decision entries, server writes them to the
    // per-session CLI debug log file alongside server-side entries.
    socket.on('cli:debug-log', (data: { ts: string; ev: string; d?: Record<string, unknown> }) => {
      const sid = socketToSession.get(socket.id) ?? socketSessionRoom.get(socket.id);
      if (!sid) return;
      const stream = activeStreams.get(sid);
      const engine = stream?.chatService;
      if (engine && 'currentDebugLog' in engine) {
        (engine as { currentDebugLog?: { clientWithTs: (ts: string, ev: string, d?: Record<string, unknown>) => void } }).currentDebugLog?.clientWithTs(data.ts, data.ev, data.d);
      }
    });

    // Handle session:leave event — detach socket from current stream and session room
    // (client navigating away from a session while streaming continues in background)
    socket.on('session:leave', (sessionId: string) => {
      const prevSessionId = socketToSession.get(socket.id);
      if (prevSessionId) {
        const prevStream = activeStreams.get(prevSessionId);
        if (prevStream) {
          prevStream.sockets.delete(socket);
        }
        socketToSession.delete(socket.id);
      }
      // Use prevSessionId / socketSessionRoom as fallback — client may send empty
      // string when the sessionId is not available at unmount time (e.g., ChatPage cleanup)
      const roomSessionId = sessionId || prevSessionId || socketSessionRoom.get(socket.id);
      if (roomSessionId) {
        socket.leave(`session:${roomSessionId}`);

        // Story 27.1: Destroy buffer when no sockets remain AND no active stream.
        // Active stream needs the buffer for mid-stream joiners and completion.
        const remaining = io.sockets.adapter.rooms.get(`session:${roomSessionId}`);
        if ((!remaining || remaining.size === 0) && !activeStreams.has(roomSessionId)) {
          sessionBufferManager.destroy(roomSessionId);
        }

        // Notify session list viewers when no sockets remain for this session
        if (!remaining || remaining.size === 0) {
          const slug = socketProjectRoom.get(socket.id) || sessionProjectMap.get(roomSessionId);
          if (slug) {
            io.to(`project:${slug}`).emit('session:waiting-change', { sessionId: roomSessionId, waiting: false, projectSlug: slug });
          }
        }
      }
      // Story 25.9: Cancel in-progress summary on session leave
      const sumState = socketSummarizing.get(socket.id);
      if (sumState?.abortController) {
        sumState.abortController.abort();
        socketSummarizing.set(socket.id, { activeRequestId: null, abortController: null });
      }

      // Story 24.3: Clean up session room tracking on leave
      // Only clear project room if the leaving session matches current tracking.
      // Prevents race where a new session:join overwrites tracking before old leave arrives.
      const trackedSession = socketSessionRoom.get(socket.id);
      if (!trackedSession || trackedSession === roomSessionId) {
        socketSessionRoom.delete(socket.id);
        const prevProjectSlug = socketProjectRoom.get(socket.id);
        if (prevProjectSlug) {
          socket.leave(`project:${prevProjectSlug}`);
        }
        socketProjectRoom.delete(socket.id);
      }
    });

    // Story 24.1: Prompt chain event handlers
    socket.on('chain:add', async (data) => {
      if (!data || typeof data !== 'object') return;
      const { sessionId, content, workingDirectory, permissionMode, model, effort } = data;
      const lang = socket.data.language || 'en';
      const t = i18next.getFixedT(lang);

      // Input validation (UUID required for disk persistence compatibility)
      if (!sessionId || typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return;
      if (!content || typeof content !== 'string' || !content.trim()) return;
      if (!workingDirectory || typeof workingDirectory !== 'string') return;
      if (content.length > 100_000) {
        socket.emit('error', { code: ERROR_CODES.CHAT_ERROR, message: t('ws.error.chainContentTooLong') });
        return;
      }

      // Validate socket is a member of the session room
      if (!socket.rooms.has(`session:${sessionId}`)) return;

      const items = chainState.get(sessionId) || [];

      // BS-2: Snippet resolution
      if (isSnippetRef(content)) {
        let resolvedPrompts: string[];
        try {
          resolvedPrompts = await resolveSnippet(content, workingDirectory);
        } catch (error) {
          if (error instanceof SnippetError) {
            const errKey = error.code === 'NOT_FOUND' ? 'snippetNotFound'
              : error.code === 'SIZE_EXCEEDED' ? 'snippetSizeExceeded'
              : 'snippetParseError';
            socket.emit('error', {
              code: ERROR_CODES.CHAT_ERROR,
              message: t(`ws.error.${errKey}`, {
                name: error.snippetName || error.message,
                message: error.message,
                defaultValue: error.message,
              }),
            });
            return;
          }
          throw error;
        }
        if (items.length + resolvedPrompts.length > 10) {
          socket.emit('error', {
            code: ERROR_CODES.CHAIN_MAX_EXCEEDED,
            message: t('ws.error.chainMaxExceeded'),
          });
          return;
        }
        for (const prompt of resolvedPrompts) {
          items.push({
            id: generateChainItemId(),
            content: prompt,
            status: 'pending',
            createdAt: Date.now(),
            workingDirectory,
            permissionMode,
            model,
            effort,
          });
        }
        chainState.set(sessionId, items);
        broadcastChainUpdate(sessionId);
        if (!activeStreams.has(sessionId)) {
          scheduleChainDrain(sessionId, lang);
        }
        return;
      }

      if (items.length >= 10) {
        socket.emit('error', {
          code: ERROR_CODES.CHAIN_MAX_EXCEEDED,
          message: t('ws.error.chainMaxExceeded'),
        });
        return;
      }

      const item: InternalChainItem = {
        id: generateChainItemId(),
        content,
        status: 'pending',
        createdAt: Date.now(),
        workingDirectory,
        permissionMode,
        model,
        effort,
      };
      items.push(item);
      chainState.set(sessionId, items);
      broadcastChainUpdate(sessionId);

      // If no active stream, trigger drain so items don't stay pending indefinitely
      if (!activeStreams.has(sessionId)) {
        scheduleChainDrain(sessionId, lang);
      }
    });

    socket.on('chain:remove', (data) => {
      if (!data || typeof data !== 'object') return;
      const { sessionId, id } = data;
      if (!sessionId || typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return;
      if (!id || typeof id !== 'string') return;
      if (!socket.rooms.has(`session:${sessionId}`)) return;
      const items = chainState.get(sessionId);
      if (items) {
        // If the removed item is currently sending, abort its active stream
        const removedItem = items.find(item => item.id === id);
        if (removedItem?.status === 'sending') {
          const stream = activeStreams.get(sessionId);
          if (stream && stream.status === 'running') {
            // Story 38.7: on a resident SDK engine the abortController can't reach the
            // reused live query — route through interrupt() (turn-only, session kept),
            // marking it as an intended stop so no error card appears (matches Stop).
            stream.userInterrupted = true;
            requestTurnStop(stream, 'chain-item-removed');
          }
        }
        const filtered = items.filter(item => item.id !== id);
        chainState.set(sessionId, filtered);
        broadcastChainUpdate(sessionId);
        if (filtered.length === 0) {
          cleanupChainIfIdle(sessionId);
        }
      }
      // Also remove from persisted failures (dismiss)
      removePersistedFailure(sessionId, id).catch((err) => {
        log.error(`Failed to remove persisted failure ${id} for session ${sessionId}:`, err);
      });
    });

    socket.on('chain:reorder', (data) => {
      if (!data || typeof data !== 'object') return;
      const { sessionId, ids } = data;
      if (!sessionId || typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return;
      if (!Array.isArray(ids) || ids.length === 0) return;
      if (!ids.every(id => typeof id === 'string')) return;
      if (!socket.rooms.has(`session:${sessionId}`)) return;

      const currentItems = chainState.get(sessionId);
      if (!currentItems) return;

      // Only reorder pending items — sending/sent items are already processed.
      const nonPending = currentItems.filter(item => item.status !== 'pending');
      const pendingById = new Map(currentItems.filter(item => item.status === 'pending').map(item => [item.id, item]));

      const reordered: typeof currentItems = [];
      for (const id of ids) {
        const item = pendingById.get(id);
        if (item) { reordered.push(item); pendingById.delete(id); }
      }
      // Append any pending items not present in ids (safety: preserve unknowns)
      for (const item of pendingById.values()) {
        reordered.push(item);
      }

      chainState.set(sessionId, [...nonPending, ...reordered]);
      broadcastChainUpdate(sessionId);
    });

    socket.on('chain:clear', (data) => {
      if (!data || typeof data !== 'object') return;
      const { sessionId } = data;
      if (!sessionId || typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return;
      // Validate socket is a member of the session room
      if (!socket.rooms.has(`session:${sessionId}`)) return;
      // If any item is currently sending, abort its active stream
      const items = chainState.get(sessionId);
      if (items?.some(item => item.status === 'sending')) {
        const stream = activeStreams.get(sessionId);
        if (stream && stream.status === 'running') {
          // Story 38.7: interrupt (turn-only) on a resident SDK engine — abort can't
          // reach its reused live query. Marked as an intended stop (no error card).
          stream.userInterrupted = true;
          requestTurnStop(stream, 'chain-cleared');
        }
      }
      chainState.set(sessionId, []);
      // Bump generation instead of deleting — prevents stale timers from matching
      // a reset counter value after clear + re-add sequence
      chainDrainGeneration.set(sessionId, (chainDrainGeneration.get(sessionId) || 0) + 1);
      broadcastChainUpdate(sessionId);
      cleanupChainIfIdle(sessionId);
      // Clear persisted failures from disk, then broadcast final consistent state
      // (prevents stale failures from reappearing via concurrent broadcastChainUpdateWithFailures)
      clearPersistedFailures(sessionId)
        .then(() => broadcastChainUpdate(sessionId))
        .catch((err) => {
          log.error(`Failed to clear persisted failures for session ${sessionId}:`, err);
        });
    });

    // Story 25.8: Standalone file rewind
    socket.on('session:rewind-files', async (data) => {
      const lang = socket.data.language || 'en';
      const t = i18next.getFixedT(lang);

      if (!data || typeof data !== 'object') return;
      const { sessionId, workingDirectory, messageUuid, dryRun } = data;

      // Validation
      if (!sessionId || typeof sessionId !== 'string' || !UUID_RE.test(sessionId) ||
          !messageUuid || typeof messageUuid !== 'string') {
        socket.emit('error', { code: ERROR_CODES.VALIDATION_ERROR, message: t('ws.error.rewindMissingParams') });
        return;
      }

      if (!workingDirectory || typeof workingDirectory !== 'string') {
        socket.emit('error', { code: ERROR_CODES.VALIDATION_ERROR, message: t('ws.error.rewindMissingParams') });
        return;
      }

      // Validate socket is a member of the session room
      if (!socket.rooms.has(`session:${sessionId}`)) return;

      log.info(`session:rewind-files sessionId=${sessionId}, messageUuid=${messageUuid}, dryRun=${!!dryRun}`);

      try {
        // Standalone rewind is a ChatEngine operation (Story 32.3) — the SDK mechanism
        // (throwaway resume query + markRewindDirty + close) lives behind the seam in
        // ChatService.rewindFiles. The handler keeps only the transport concerns.
        //
        // A rewind restores project files — while a turn is streaming it would race
        // the in-flight generation's own file writes (and the standalone path would
        // spin a SECOND live query on the same session's JSONL). The UI already
        // disables the button during streaming; this is the server-side guard for
        // late tabs / raced clicks. Reject instead of proceeding with a throwaway.
        if (activeStreams.get(sessionId)?.status === 'running') {
          socket.emit('session:rewind-result', {
            success: false,
            dryRun: !!dryRun,
            error: t('ws.error.rewindWhileStreaming'),
          });
          return;
        }
        // Story 38.7: if a LIVE resident engine holds this session, rewind INLINE on
        // its persistent query (ChatService.rewindFiles reuses currentQuery) — no
        // second live query on the same session's JSONL. Otherwise use a fresh
        // throwaway engine (the standalone path).
        const resident = engineResidency.get(sessionId);
        const engine = resident ?? createChatEngine(await projectService.getEffectiveEngineMode(workingDirectory), { workingDirectory });
        const result = await engine.rewindFiles({ sessionId, messageUuid, dryRun: !!dryRun });

        if (result.canRewind) {
          socket.emit('session:rewind-result', {
            success: true,
            dryRun: !!dryRun,
            filesChanged: result.filesChanged,
            insertions: result.insertions,
            deletions: result.deletions,
          });
        } else {
          socket.emit('session:rewind-result', {
            success: false,
            dryRun: !!dryRun,
            error: result.error,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error(`session:rewind-files error: ${msg}`);
        socket.emit('session:rewind-result', {
          success: false,
          dryRun: !!dryRun,
          error: msg,
        });
      }
    });

    // Story 25.9: Generate conversation summary
    socket.on('session:generate-summary', async (data) => {
      const lang = socket.data.language || 'en';

      if (!data || typeof data !== 'object') return;
      const { sessionId, messageUuid } = data;

      // Validate sessionId
      if (!sessionId || typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) {
        socket.emit('session:summary-result', { messageUuid: messageUuid ?? '', error: 'Invalid sessionId' });
        return;
      }

      // Validate messageUuid format
      if (!messageUuid || typeof messageUuid !== 'string' || !UUID_RE.test(messageUuid)) {
        socket.emit('session:summary-result', { messageUuid: messageUuid ?? '', error: 'Invalid messageUuid format' });
        return;
      }

      // Validate socket is in the session room
      if (!socket.rooms.has(`session:${sessionId}`)) {
        socket.emit('session:summary-result', { messageUuid, error: 'Not joined to session' });
        return;
      }

      // Abort any in-progress summary before starting a new one
      const prevState = socketSummarizing.get(socket.id);
      if (prevState?.abortController) {
        prevState.abortController.abort();
      }

      const requestId = randomUUID();
      const abortController = new AbortController();
      socketSummarizing.set(socket.id, { activeRequestId: requestId, abortController });

      try {
        const sessionService = new SessionService();
        // Find projectSlug for this session — try sessionProjectMap first, then socketProjectRoom
        const projectSlug = sessionProjectMap.get(sessionId) || socketProjectRoom.get(socket.id);
        if (!projectSlug) {
          socket.emit('session:summary-result', { messageUuid, error: 'Session project not found' });
          return;
        }

        const filePath = sessionService.getSessionFilePath(projectSlug, sessionId);
        const rawMessages = await parseJSONLFile(filePath);

        // Find messageUuid index
        const targetIdx = rawMessages.findIndex((m) => m.uuid === messageUuid);
        if (targetIdx === -1) {
          socket.emit('session:summary-result', { messageUuid, error: 'Message not found' });
          return;
        }

        // Extract messages AFTER the target (not including it)
        const afterMessages = rawMessages
          .slice(targetIdx + 1)
          .filter((m) => (m.type === 'user' || m.type === 'assistant') && m.message)
          .map((m) => ({
            role: m.message!.role as 'user' | 'assistant',
            content: typeof m.message!.content === 'string'
              ? m.message!.content
              : (m.message!.content as Array<{ type: string; text?: string }>)
                  .filter((b) => b.type === 'text' && b.text)
                  .map((b) => b.text!)
                  .join('\n'),
          }))
          .filter((m) => m.content.length > 0);

        // Min message guard: need at least 2 pairs (4 messages)
        if (afterMessages.length < 4) {
          socket.emit('session:summary-result', { messageUuid, error: 'Too few messages to summarize' });
          return;
        }

        // Resolve project originalPath for Agent SDK cwd
        let cwd: string | undefined;
        try {
          cwd = await projectService.resolveOriginalPath(projectSlug);
        } catch (err) {
          log.warn(`Failed to resolve originalPath for ${projectSlug}, summarize will proceed without cwd:`, err);
        }

        log.info(`session:generate-summary sessionId=${sessionId}, messageUuid=${messageUuid}, targetMessages=${afterMessages.length}`);

        const summary = await summarize(afterMessages, {
          signal: abortController.signal,
          locale: lang !== 'en' ? lang : undefined,
          cwd,
          projectSlug,
        });

        socket.emit('session:summary-result', { requestId, messageUuid, summary });
      } catch (err) {
        if (abortController.signal.aborted) {
          // Cancelled — don't emit error
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        log.error(`session:generate-summary error: ${msg}`);
        socket.emit('session:summary-result', { requestId, messageUuid, error: msg });
      } finally {
        // Only clean up if this request is still the active one
        const current = socketSummarizing.get(socket.id);
        if (current?.activeRequestId === requestId) {
          socketSummarizing.set(socket.id, { activeRequestId: null, abortController: null });
        }
      }
    });

    // Story 25.9: Cancel ongoing summary
    socket.on('session:cancel-summary', (data) => {
      if (!data || typeof data !== 'object') return;
      const { sessionId } = data;
      if (!sessionId || typeof sessionId !== 'string') return;
      // Only cancel if socket is in the session room (prevents cross-session cancel)
      if (!socket.rooms.has(`session:${sessionId}`)) return;

      const state = socketSummarizing.get(socket.id);
      if (state?.abortController) {
        state.abortController.abort();
        socketSummarizing.set(socket.id, { activeRequestId: null, abortController: null });
      }
    });

    // Story 27.3: Branch viewer mode — switch branch via custom selections
    socket.on('messages:switch-branch', async (data) => {
      try {
        if (!data || typeof data !== 'object') return;
        const { sessionId, branchSelections } = data;

        if (!sessionId || typeof sessionId !== 'string') return;

        // Validate branchSelections shape: must be a plain object with non-negative integer values
        if (branchSelections != null) {
          if (typeof branchSelections !== 'object' || Array.isArray(branchSelections)) {
            socket.emit('error', { code: 'INVALID_DATA', message: 'Invalid branchSelections format' });
            return;
          }
          for (const val of Object.values(branchSelections as Record<string, unknown>)) {
            if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
              socket.emit('error', { code: 'INVALID_DATA', message: 'Invalid branch selection value' });
              return;
            }
          }
        }

        // Validate socket is in the session room
        if (!socket.rooms.has(`session:${sessionId}`)) {
          socket.emit('error', { code: 'NOT_IN_SESSION', message: 'Not joined to session' });
          return;
        }

        // Guard: reject during active streaming
        if (activeStreams.has(sessionId)) {
          socket.emit('error', { code: 'STREAMING_ACTIVE', message: 'Cannot switch branches during streaming' });
          return;
        }

        const projectSlug = sessionProjectMap.get(sessionId) || socketProjectRoom.get(socket.id);
        if (!projectSlug) {
          socket.emit('error', { code: 'PROJECT_NOT_FOUND', message: 'Session project not found' });
          return;
        }

        const historyMessages = await sessionBufferManager.reloadFromJSONL(
          sessionId,
          projectSlug,
          branchSelections,
        );
        socket.emit('stream:history', { sessionId, messages: historyMessages });
      } catch (err) {
        log.error('messages:switch-branch error:', err);
        socket.emit('error', { code: 'BRANCH_SWITCH_ERROR', message: 'Failed to switch branch' });
      }
    });

    // Story 20.1: Dashboard subscribe/unsubscribe
    socket.on('dashboard:subscribe', () => {
      socket.join('dashboard');
    });
    socket.on('dashboard:unsubscribe', () => {
      socket.leave('dashboard');
    });

    // ISSUE-54: Snippet autocomplete — list available snippets
    socket.on('snippets:list', async (data) => {
      try {
        const snippets = await listSnippets(data.workingDirectory);
        socket.emit('snippets:list', { snippets });
      } catch (err) {
        log.error('Failed to list snippets:', err);
        socket.emit('snippets:list', { snippets: [] });
      }
    });

    // Story 29.2: re-emit `snippets:list` after a snippet CRUD so the
    // originating client's autocomplete surfaces stay in sync without an
    // explicit refresh round-trip. This is the same channel the existing
    // listener above answers, so consumers don't need a new event handler.

    // Handle project:join/leave — room for queue event delivery (Story 15.2)
    socket.on('project:join', (projectSlug: string) => {
      socket.join(`project:${projectSlug}`);
      // Track project for disconnect cleanup (e.g. edit lock release)
      socketProjectRoom.set(socket.id, projectSlug);
    });
    socket.on('project:leave', (projectSlug: string) => {
      socket.leave(`project:${projectSlug}`);
      if (socketProjectRoom.get(socket.id) === projectSlug) {
        socketProjectRoom.delete(socket.id);
      }
    });

    // Story 28.0.5: Harness workbench subscription — one room per scope.
    socket.on('harness:subscribe', async ({ scope, projectSlug }) => {
      const room = scope === 'user' ? 'harness:user' : `harness:project:${projectSlug ?? ''}`;
      await socket.join(room);
      let rooms = socketHarnessRooms.get(socket.id);
      if (!rooms) {
        rooms = new Set<string>();
        socketHarnessRooms.set(socket.id, rooms);
      }
      // Idempotent subscribe: increment the watcher ref count only on the
      // first join so disconnect cleanup matches exactly.
      if (!rooms.has(room)) {
        rooms.add(room);
        try {
          await fileWatcherService.ensureHarnessWatcher({ scope, projectSlug });
        } catch (err) {
          log.warn(`harness:subscribe watcher failed for ${room}: ${String(err)}`);
        }
      }
    });
    socket.on('harness:unsubscribe', async ({ scope, projectSlug }) => {
      const room = scope === 'user' ? 'harness:user' : `harness:project:${projectSlug ?? ''}`;
      await socket.leave(room);
      const rooms = socketHarnessRooms.get(socket.id);
      if (rooms && rooms.delete(room)) {
        fileWatcherService.releaseHarnessWatcher({ scope, projectSlug });
        if (rooms.size === 0) socketHarnessRooms.delete(socket.id);
      }
    });

    // Handle queue events via WebSocket (Story 15.2)
    socket.on('queue:start', async (data) => {
      const { items, sessionId, projectSlug, permissionMode } = data;
      socket.join(`project:${projectSlug}`);
      const queueService = getOrCreateQueueService(projectSlug);
      if (queueService.isRunning) {
        const t = i18next.getFixedT(socket.data.language || 'en');
        socket.emit('error', { code: 'QUEUE_ALREADY_RUNNING', message: t('ws.error.queueAlreadyRunning') });
        return;
      }
      queueService.start(items, projectSlug, sessionId, permissionMode).catch((err) => {
        log.error('Queue execution error:', err);
      });
      triggerDashboardStatusChange(projectSlug);
    });
    socket.on('queue:pause', (data) => {
      const qs = getOrCreateQueueService(data.projectSlug);
      if (qs.isRunning) qs.pause();
      triggerDashboardStatusChange(data.projectSlug);
    });
    socket.on('queue:resume', (data) => {
      const qs = getOrCreateQueueService(data.projectSlug);
      if (qs.isRunning) qs.resume().catch(() => {});
      triggerDashboardStatusChange(data.projectSlug);
    });
    socket.on('queue:abort', (data) => {
      const qs = getOrCreateQueueService(data.projectSlug);
      if (qs.isRunning) qs.abort();
      triggerDashboardStatusChange(data.projectSlug);
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    socket.on('queue:cancelPause' as any, (data: any) => {
      const qs = getOrCreateQueueService(data.projectSlug);
      qs.cancelPause();
    });
    // queue:dismiss moved to HTTP POST — see queueController.dismissQueue
    socket.on('queue:removeItem', (data) => {
      const qs = getOrCreateQueueService(data.projectSlug);
      qs.removeItem(data.itemIndex);
    });
    socket.on('queue:addItem', (data) => {
      const qs = getOrCreateQueueService(data.projectSlug);
      const result = parseQueueScript(data.rawLine);
      if (result.items.length > 0) {
        const added = qs.addItem(result.items[0]);
        if (!added && result.items[0].loop) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          socket.emit('queue:addItemRejected' as any, {
            reason: 'Block directives (@loop/@end) cannot be added via addItem',
          });
        }
      }
    });
    socket.on('queue:reorderItems', (data) => {
      const qs = getOrCreateQueueService(data.projectSlug);
      qs.reorderItems(data.newOrder);
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    socket.on('queue:replaceItems' as any, (data: any) => {
      const qs = getOrCreateQueueService(data.projectSlug);
      qs.replaceItems(data.items, socket.id);
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    socket.on('queue:editStart' as any, (data: any) => {
      const qs = getOrCreateQueueService(data.projectSlug);
      qs.editStart(socket.id);
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    socket.on('queue:editEnd' as any, (data: any) => {
      const qs = getOrCreateQueueService(data.projectSlug);
      qs.editEnd(socket.id);
    });

    // --- Story 17.1: Terminal PTY events ---
    socketTerminals.set(socket.id, new Set());

    socket.on('terminal:create', async (data: TerminalCreateRequest) => {
      const lang = socket.data.language || 'en';
      const t = i18next.getFixedT(lang);
      // Story 17.5: Security guard
      const access = checkTerminalAccess(socket, lang);
      if (!access.allowed) {
        log.warn(`Terminal access denied for ${extractClientIP(socket)} on terminal:create`);
        socket.emit('terminal:error', access.error!);
        return;
      }

      try {
        // Reattach to existing session
        if (data.terminalId) {
          const tid = data.terminalId;
          const existing = ptyService.getSession(tid);
          if (!existing) {
            socket.emit('terminal:error', {
              terminalId: tid,
              code: TERMINAL_ERRORS.TERMINAL_NOT_FOUND.code,
              message: t('ws.error.terminalNotFound'),
            });
            return;
          }
          ptyService.cancelCleanup(tid);
          ptyService.onData(tid, (output: string) => {
            socket.emit('terminal:data', { terminalId: tid, data: output });
          });
          ptyService.onExit(tid, (exitCode: number) => {
            socket.emit('terminal:exit', { terminalId: tid, exitCode });
            socketTerminals.get(socket.id)?.delete(tid);
          });
          socketTerminals.get(socket.id)?.add(tid);
          socket.emit('terminal:created', { terminalId: tid, shell: existing.shell });
          return;
        }

        // Create new session
        const projectPath = await projectService.resolveProjectPath(data.projectSlug);
        if (!projectPath) {
          socket.emit('terminal:error', {
            code: TERMINAL_ERRORS.PTY_SPAWN_ERROR.code,
            message: t('ws.error.terminalProjectNotFound'),
          });
          return;
        }

        const { terminalId, shell } = ptyService.createSession(projectPath, data.projectSlug);

        ptyService.onData(terminalId, (output: string) => {
          socket.emit('terminal:data', { terminalId, data: output });
        });
        ptyService.onExit(terminalId, (exitCode: number) => {
          socket.emit('terminal:exit', { terminalId, exitCode });
          socketTerminals.get(socket.id)?.delete(terminalId);
          // Story 20.1: Trigger dashboard on natural PTY exit
          triggerDashboardStatusChange(data.projectSlug);
        });

        socketTerminals.get(socket.id)?.add(terminalId);
        socket.emit('terminal:created', { terminalId, shell });
        // Story 20.1: Trigger dashboard on terminal create
        triggerDashboardStatusChange(data.projectSlug);
      } catch (err) {
        const code = (err as Error & { code?: string }).code || TERMINAL_ERRORS.PTY_SPAWN_ERROR.code;
        const message = (err as Error).message || t('ws.error.ptySpawnError');
        socket.emit('terminal:error', { terminalId: data.terminalId, code, message });
      }
    });

    socket.on('terminal:input', async (data: TerminalInputEvent) => {
      // Story 17.5: Security guard
      const inputAccess = checkTerminalAccess(socket, socket.data.language || 'en');
      if (!inputAccess.allowed) {
        log.warn(`Terminal access denied for ${extractClientIP(socket)} on terminal:input`);
        socket.emit('terminal:error', { ...inputAccess.error!, terminalId: data.terminalId });
        return;
      }

      try {
        ptyService.writeInput(data.terminalId, data.data);
      } catch (err) {
        const code = (err as Error & { code?: string }).code || TERMINAL_ERRORS.TERMINAL_NOT_FOUND.code;
        socket.emit('terminal:error', { terminalId: data.terminalId, code, message: (err as Error).message });
      }
    });

    socket.on('terminal:resize', async (data: TerminalResizeEvent) => {
      // Story 17.5: Security guard
      const resizeAccess = checkTerminalAccess(socket, socket.data.language || 'en');
      if (!resizeAccess.allowed) {
        log.warn(`Terminal access denied for ${extractClientIP(socket)} on terminal:resize`);
        socket.emit('terminal:error', { ...resizeAccess.error!, terminalId: data.terminalId });
        return;
      }

      try {
        ptyService.resize(data.terminalId, data.cols, data.rows);
      } catch (err) {
        const code = (err as Error & { code?: string }).code || TERMINAL_ERRORS.INVALID_DIMENSIONS.code;
        socket.emit('terminal:error', { terminalId: data.terminalId, code, message: (err as Error).message });
      }
    });

    socket.on('terminal:list', async (data: TerminalListRequest) => {
      const lang = socket.data.language || 'en';
      const access = checkTerminalAccess(socket, lang);
      if (!access.allowed) {
        socket.emit('terminal:list', { projectSlug: data.projectSlug, terminals: [] });
        return;
      }

      try {
        const sessions = ptyService.getSessionsByProject(data.projectSlug);
        const socketTerminalSet = socketTerminals.get(socket.id);
        const terminals = sessions.map((s) => {
          ptyService.cancelCleanup(s.terminalId);
          // Only re-register callbacks if not already attached to this socket
          if (!socketTerminalSet?.has(s.terminalId)) {
            ptyService.onData(s.terminalId, (output: string) => {
              socket.emit('terminal:data', { terminalId: s.terminalId, data: output });
            });
            ptyService.onExit(s.terminalId, (exitCode: number) => {
              socket.emit('terminal:exit', { terminalId: s.terminalId, exitCode });
              socketTerminals.get(socket.id)?.delete(s.terminalId);
              triggerDashboardStatusChange(data.projectSlug);
            });
            socketTerminalSet?.add(s.terminalId);
          }
          return { terminalId: s.terminalId, shell: s.shell };
        });
        socket.emit('terminal:list', { projectSlug: data.projectSlug, terminals });
      } catch (err) {
        log.error('terminal:list error:', err);
        socket.emit('terminal:list', { projectSlug: data.projectSlug, terminals: [] });
      }
    });

    socket.on('terminal:close', async (data: { terminalId: string }) => {
      // Story 17.5: Security guard
      const closeAccess = checkTerminalAccess(socket, socket.data.language || 'en');
      if (!closeAccess.allowed) {
        log.warn(`Terminal access denied for ${extractClientIP(socket)} on terminal:close`);
        socket.emit('terminal:error', { ...closeAccess.error!, terminalId: data.terminalId });
        return;
      }

      try {
        // Story 20.1: Extract projectSlug BEFORE closeSession removes the session
        const closingSession = ptyService.getSession(data.terminalId);
        const closeProjectSlug = closingSession?.projectSlug;
        ptyService.closeSession(data.terminalId);
        socketTerminals.get(socket.id)?.delete(data.terminalId);
        if (closeProjectSlug) {
          triggerDashboardStatusChange(closeProjectSlug);
        }
      } catch {
        // Ignore close errors — session may already be gone
      }
    });

    // Story BS-7: Claude Code in-app login flow over a disposable PTY.
    // auth:start spawns the login session; the session drives boot → /login and reports each
    // phase back through these socket emits. One session per socket (a re-start disposes the prior).
    socket.on('auth:start', async () => {
      const prior = socketLoginSessions.get(socket.id);
      if (prior) {
        prior.dispose();
        socketLoginSessions.delete(socket.id);
      }
      // Snapshot the current active account's credential BEFORE the login PTY overwrites the
      // credentials file with the new account. The CLI continuously refreshes the active token
      // (new accessToken + possibly rotated refreshToken), but accounts.json still holds the
      // copy from original login. Without this, switching back would use a stale/revoked token.
      accountStorageService.resnapshotAndSave().catch(() => { /* best-effort */ });
      // The login PTY uses the same binary-path override as chat (global preference).
      let cliBinaryPath: string | undefined;
      try {
        cliBinaryPath = (await preferencesService.readPreferences()).cliBinaryPath;
      } catch {
        cliBinaryPath = undefined;
      }
      const session = new ClaudeLoginSession({
        onMethodPrompt: () => socket.emit('auth:method-prompt'),
        onUrl: (url) => socket.emit('auth:url', { url }),
        onCodePrompt: () => socket.emit('auth:code-prompt'),
        onComplete: async (account) => {
          socketLoginSessions.delete(socket.id);
          try {
            await accountStorageService.captureActiveCredential(account?.email ?? null);
          } catch (err) {
            log.warn(`BS-8: failed to capture credential after login: ${err instanceof Error ? err.message : String(err)}`);
          }
          socket.emit('auth:complete', { account });
        },
        onError: (message) => {
          socket.emit('auth:error', { message });
          socketLoginSessions.delete(socket.id);
        },
      });
      socketLoginSessions.set(socket.id, session);
      session.start(cliBinaryPath);
    });

    socket.on('auth:select-method', (data: { method: LoginMethod }) => {
      socketLoginSessions.get(socket.id)?.selectMethod(data.method);
    });

    socket.on('auth:submit-code', (data: { code: string }) => {
      socketLoginSessions.get(socket.id)?.submitCode(data.code);
    });

    socket.on('auth:logout', async () => {
      const ok = deleteCredentials();
      // Re-read usage credentials freshly (the deleted file → no token) so probing reflects logout.
      rateLimitProbeService.invalidateTokenCache();
      if (!ok) {
        socket.emit('auth:error', { message: 'Failed to delete credentials' });
        return;
      }
      // Also drop the CLI's identity cache (`oauthAccount` in `~/.claude.json`): it is written at
      // login and NOT tied to the credential file, so after deleting the credential it would keep
      // reporting the last login's identity (phantom logged-in account).
      await accountStorageService.clearCliIdentity().catch(() => { /* best-effort */ });
      // BS-8: the multi-account active marker pointed at the credential we just deleted — clear it
      // (but KEEP the stored accounts so the user can switch back). Then clear the in-memory account
      // cache DIRECTLY rather than re-running a bootstrap query: the SDK reports a logged-out user as
      // a non-null `{ tokenSource: 'none' }` stub, so a refresh would re-cache a phantom account and
      // the UI would show an empty card instead of the login flow.
      await accountStorageService.setActiveKey(null).catch(() => { /* file may be absent — fine */ });
      accountInfoService.clear();
      // Propagate logout to every tab/device so they drop to the login flow too.
      try {
        io.emit('account:logged-out');
      } catch {
        /* io not ready (e.g. tests) — the originating tab transitions optimistically anyway */
      }
    });

    // Disconnect: detach socket from stream, DON'T abort or deny permissions
    socket.on('disconnect', (reason) => {
      const sessionId = socketToSession.get(socket.id);
      if (sessionId) {
        const stream = activeStreams.get(sessionId);
        if (stream) {
          stream.sockets.delete(socket);
        }
        socketToSession.delete(socket.id);
      }

      // Story 27.1: Destroy buffer when no sockets remain in the session room
      const disconnectSessionId = sessionId || socketSessionRoom.get(socket.id);
      if (disconnectSessionId) {
        // Socket.io removes the socket from rooms before calling disconnect,
        // so rooms.get() already reflects the post-disconnect state.
        const remaining = io.sockets.adapter.rooms.get(`session:${disconnectSessionId}`);
        if (!remaining || remaining.size === 0) {
          // Only destroy if no active stream (streaming continues in background)
          if (!activeStreams.has(disconnectSessionId)) {
            sessionBufferManager.destroy(disconnectSessionId);
            // Story 37.7: drop the CLI mirror screen cache on the same room-empty seam
            // (no observer left to sync) so the session-lifetime Map does not leak.
            deleteCliScreen(disconnectSessionId);
          }
          // Notify session list viewers when no sockets remain for this session
          const slug = socketProjectRoom.get(socket.id) || sessionProjectMap.get(disconnectSessionId);
          if (slug) {
            io.to(`project:${slug}`).emit('session:waiting-change', { sessionId: disconnectSessionId, waiting: false, projectSlug: slug });
          }
        }
      }

      socketSessionRoom.delete(socket.id);
      // Release queue edit lock only if this socket owns it
      const disconnectProjectSlug = socketProjectRoom.get(socket.id);
      if (disconnectProjectSlug) {
        const qs = getQueueInstances().get(disconnectProjectSlug);
        if (qs) {
          qs.editEnd(socket.id);
        }
      }
      socketProjectRoom.delete(socket.id);

      // Story 28.0.5: Release any harness watcher refs held by this socket so
      // chokidar instances don't leak when a client drops without unsubscribing.
      const harnessRooms = socketHarnessRooms.get(socket.id);
      if (harnessRooms) {
        for (const room of harnessRooms) {
          if (room === 'harness:user') {
            fileWatcherService.releaseHarnessWatcher({ scope: 'user' });
          } else if (room.startsWith('harness:project:')) {
            const slug = room.slice('harness:project:'.length);
            fileWatcherService.releaseHarnessWatcher({ scope: 'project', projectSlug: slug });
          }
        }
        socketHarnessRooms.delete(socket.id);
      }

      // Story 25.9: Cleanup summarizing state on disconnect
      const sumState = socketSummarizing.get(socket.id);
      if (sumState?.abortController) {
        sumState.abortController.abort();
      }
      socketSummarizing.delete(socket.id);

      // PTY sessions are NOT cleaned up on socket disconnect.
      // They persist until explicitly closed by the user, the PTY process exits,
      // or the server shuts down. This prevents losing long-running terminal
      // work during browser refreshes or temporary network interruptions.
      const terminalIds = socketTerminals.get(socket.id);
      if (terminalIds) {
        socketTerminals.delete(socket.id);
      }

      // Story BS-7: dispose any in-flight login PTY for this socket (the disposable login session
      // must not outlive its only client — it has no background-completion semantics like chat).
      const loginSession = socketLoginSessions.get(socket.id);
      if (loginSession) {
        loginSession.dispose();
        socketLoginSessions.delete(socket.id);
      }

      connectedClients--;
      log.info(`Client disconnected (reason=${reason}). Total: ${connectedClients}`);

      // Stop polling when no clients connected
      if (connectedClients === 0) {
        rateLimitProbeService.stopPolling();
      }
    });
  });

  return io;
}

/**
 * Get the Socket.io server instance
 * @throws Error if Socket.io is not initialized
 * @returns Socket.io server instance
 */
export function getIO(): SocketIOServer<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
> {
  if (!io) {
    throw new Error('Socket.io not initialized');
  }
  return io;
}

/**
 * Story 29.2 (AC1.e Phase 1): emit a fresh `snippets:list` payload to the
 * single socket that triggered a mutation, so the originating client's
 * SnippetPalette / useSnippets cache picks up the new state without an
 * explicit refresh round-trip.
 *
 * Phase-1 limitation: only the origin socket is notified. Other tabs / browsers
 * connected to the same project see stale data until their next user action
 * (panel open, page reload). The Phase-2 `project:${slug}` room fan-out is
 * deferred until ≥ 3 user reports of multi-tab divergence.
 *
 * Failures are swallowed — broadcast is best-effort and must not affect the
 * REST mutation's success/failure semantics.
 */
export async function broadcastSnippetList(
  workingDirectory: string | undefined,
  originSocketId: string | undefined,
): Promise<void> {
  if (!workingDirectory || !originSocketId || !io) return;
  try {
    const snippets = await listSnippets(workingDirectory);
    io.to(originSocketId).emit('snippets:list', { snippets });
  } catch (err) {
    log.warn(`broadcastSnippetList failed for socket ${originSocketId}: ${String(err)}`);
  }
}

/**
 * Broadcast a global-preferences change to every OTHER connected browser
 * (multi-device settings sync). The originating socket is excluded so it never
 * receives its own echo — it already applied the change optimistically. With no
 * origin id (e.g. a non-browser caller) the change goes to everyone.
 */
export function broadcastPreferencesChange(
  preferences: UserPreferences,
  originSocketId: string | undefined,
): void {
  try {
    // Strip credential-bearing fields — telegram/webPush are managed via
    // dedicated (masked) endpoints and must not be broadcast in plaintext to
    // other browsers. Clients keep their existing values for these (merge).
    const safe: UserPreferences = { ...preferences };
    delete safe.telegram;
    delete safe.webPush;
    // theme & diffLayout are device-local (each browser's localStorage, not the server) —
    // broadcasting them would yank another device's theme / diff layout. Never sync them.
    delete safe.theme;
    delete safe.diffLayout;
    const target = originSocketId ? io.except(originSocketId) : io;
    target.emit('preferences:changed', { preferences: safe });
  } catch (err) {
    log.warn(`broadcastPreferencesChange failed: ${String(err)}`);
  }
}

/**
 * Broadcast a project-settings change to OTHER browsers (multi-device sync).
 * Sent to everyone except the origin socket; the payload is keyed by projectSlug
 * so each client applies it only while viewing that project's settings.
 */
export function broadcastProjectSettingsChange(
  projectSlug: string,
  settings: ProjectSettingsApiResponse,
  originSocketId: string | undefined,
): void {
  try {
    const target = originSocketId ? io.except(originSocketId) : io;
    target.emit('project:settings-changed', { projectSlug, settings });
  } catch (err) {
    log.warn(`broadcastProjectSettingsChange failed: ${String(err)}`);
  }
}

/**
 * Get the current number of connected clients
 * @returns Number of connected clients
 */
export function getConnectedClientsCount(): number {
  return connectedClients;
}

/**
 * Validate attachments (images + PDFs, distinguished by mimeType)
 * Story 5.5: Image Attachment / Story BS-11: PDF attachment
 *
 * PDFs are SDK-engine-only in Stage 1 (no on-disk file to hand to the CLI/PTY
 * engine), so a CLI-engine session rejects them explicitly instead of silently
 * dropping them (AC 15).
 */
function validateAttachments(images: ImageAttachment[], lang: string, engineMode: EngineMode): { valid: boolean; error?: string } {
  const t = i18next.getFixedT(lang);
  if (images.length > IMAGE_CONSTRAINTS.MAX_COUNT) {
    return { valid: false, error: t('ws.error.maxImages', { value: IMAGE_CONSTRAINTS.MAX_COUNT }) };
  }

  let totalSizeBytes = 0;
  for (const img of images) {
    const isPdf = (PDF_CONSTRAINTS.ACCEPTED_TYPES as readonly string[]).includes(img.mimeType);
    if (!isPdf && !(IMAGE_CONSTRAINTS.ACCEPTED_TYPES as readonly string[]).includes(img.mimeType)) {
      return { valid: false, error: t('ws.error.unsupportedImageFormat', { value: img.mimeType }) };
    }
    if (isPdf && engineMode === 'cli') {
      return { valid: false, error: t('ws.error.pdfRequiresSdkEngine') };
    }
    // base64 size approximation: base64 length * 0.75 ≈ original bytes
    const sizeBytes = Math.ceil(img.data.length * 0.75);
    if (isPdf && sizeBytes > PDF_CONSTRAINTS.MAX_SIZE_BYTES) {
      return { valid: false, error: t('ws.error.pdfSizeExceeded', { value: img.name }) };
    }
    if (!isPdf && sizeBytes > IMAGE_CONSTRAINTS.MAX_SIZE_BYTES) {
      return { valid: false, error: t('ws.error.imageSizeExceeded', { value: img.name }) };
    }
    totalSizeBytes += sizeBytes;
  }

  // Combined raw-size cap — the Claude API caps the whole request at 32MB (AC 14)
  if (totalSizeBytes > ATTACHMENT_TOTAL_MAX_SIZE_BYTES) {
    return { valid: false, error: t('ws.error.attachmentsSizeExceeded') };
  }

  return { valid: true };
}

/**
 * Handle chat:send event from client
 * Processes user message through ChatService and streams response back
 * All emit calls are buffered via createStreamEmit for reconnect support.
 */
async function handleChatSend(
  stream: ActiveStream,
  data: { content: string; workingDirectory: string; sessionId?: string; resume?: boolean; permissionMode?: PermissionMode; model?: string; images?: ImageAttachment[]; effort?: ThinkingEffort; resumeSessionAt?: string; forkSession?: boolean; rewindToMessageUuid?: string; expectedBranchTotal?: number },
  abortController: AbortController,
  lang: string
): Promise<boolean> {
  const emit = createStreamEmit(stream);
  const t = i18next.getFixedT(lang);
  const { content: rawContent, workingDirectory, sessionId, resume, permissionMode, model, images, effort, resumeSessionAt: rawResumeSessionAt, forkSession, rewindToMessageUuid } = data;

  // Story 33.3 / BS-11: resolve the effective engine mode (override > global > 'sdk'
  // default) BEFORE attachment validation — PDF attachments are SDK-engine-only and a
  // CLI-engine session must reject them here, before the user:message broadcast below.
  // Resolved ONCE into this local; all later engine-mode decisions in this turn reuse it.
  const engineMode = await projectService.getEffectiveEngineMode(workingDirectory);

  // Validate attachments if present (Story 5.5, PDF: Story BS-11)
  if (images && images.length > 0) {
    const validation = validateAttachments(images, lang, engineMode);
    if (!validation.valid) {
      emit('error', {
        code: ERROR_CODES.VALIDATION_ERROR,
        message: validation.error!,
      });
      return false;
    }
  }

  // Validate workingDirectory exists
  if (!workingDirectory || !existsSync(workingDirectory)) {
    emit('error', {
      code: ERROR_CODES.INVALID_WORKING_DIR,
      message: t('ws.error.projectPathNotFound'),
    });
    return false;
  }

  // BS-3: Resolve %snippet references in chat:send messages
  let content = rawContent;
  const firstLine = rawContent.split('\n')[0];
  if (isSnippetRef(firstLine)) {
    try {
      const resolvedPrompts = await resolveSnippet(rawContent, workingDirectory);
      content = resolvedPrompts[0];

      // Multi-prompt: add remaining prompts as chain items
      if (resolvedPrompts.length > 1 && stream.sessionId) {
        const items = chainState.get(stream.sessionId) || [];
        for (let i = 1; i < resolvedPrompts.length; i++) {
          items.push({
            id: generateChainItemId(),
            content: resolvedPrompts[i],
            status: 'pending',
            createdAt: Date.now(),
            workingDirectory,
            permissionMode,
            model,
            effort,
          });
        }
        chainState.set(stream.sessionId, items);
        io.to(`session:${stream.sessionId}`).emit('chain:update', {
          sessionId: stream.sessionId,
          items: items.map(toPublicChainItem),
        });
      }
    } catch (error) {
      if (error instanceof SnippetError) {
        const errKey = error.code === 'NOT_FOUND' ? 'snippetNotFound'
          : error.code === 'SIZE_EXCEEDED' ? 'snippetSizeExceeded'
          : 'snippetParseError';
        emit('error', {
          code: ERROR_CODES.CHAT_ERROR,
          message: t(`ws.error.${errKey}`, {
            name: error.snippetName || error.message,
            message: error.message,
            defaultValue: error.message,
          }),
        });
        return false;
      }
      throw error;
    }
  }

  // Buffer the user's message so reconnecting clients can display it
  // (SDK may not have written the JSONL file yet at reconnect time).
  // Skip for fork sessions — the fork prompt is delivered via SessionBufferManager
  // (stream:history event) instead, avoiding duplicate user messages on the client.
  // Shared instance — reused for image storage, root-branch resolution, and fork-history below.
  const sessionService = new SessionService();
  const projectSlug = sessionService.encodeProjectPath(workingDirectory);

  // Story 27.2: Store images as files, emit URL-based ImageRef[] instead of base64.
  // CLI engine (image support): also resolve the on-disk absolute paths so the CLI path
  // can reference attachments by --add-dir + prompt (it can't embed base64 over the PTY).
  let attachedImagePaths: string[] = [];
  if (!forkSession) {
    let imageRefs: ImageRef[] | undefined;
    if (images && images.length > 0) {
      imageRefs = await imageStorageService.storeImages(projectSlug, sessionId || '', images);
      attachedImagePaths = imageStorageService.resolveImagePaths(projectSlug, sessionId || '', images);
    }
    emit('user:message', {
      content,
      sessionId: sessionId || '',
      timestamp: new Date().toISOString(),
      ...(imageRefs && imageRefs.length > 0 ? { images: imageRefs } : {}),
    });
  }

  const isResuming = resume && sessionId;

  // Story 25.7: resumeSessionAt/rewindToMessageUuid require a valid resume flow
  // Story 25.11: forkSession also requires resume context (SDK needs original session to read)
  if ((rawResumeSessionAt || rewindToMessageUuid || forkSession) && !isResuming) {
    emit('error', {
      code: ERROR_CODES.VALIDATION_ERROR,
      message: t('ws.error.resumeSessionAtRequiresResume', { defaultValue: 'resumeSessionAt, rewindToMessageUuid, and forkSession require resume=true and a valid sessionId' }),
    });
    return false;
  }

  // Root-level edit branching is not supported — the SDK's --resume-session-at
  // only accepts assistant message UUIDs, and there is no assistant before the
  // first user message. The client should not send ROOT_BRANCH_KEY; reject if received.
  const resumeSessionAt = rawResumeSessionAt;
  if (resumeSessionAt === ROOT_BRANCH_KEY) {
    emit('error', {
      code: ERROR_CODES.VALIDATION_ERROR,
      message: 'Root-level edit branching is not supported',
    });
    return false;
  }

  // Story 25.11 + 27.1: Cache fork history from original session JSONL into
  // SessionBufferManager before SDK starts. The new session's JSONL may not
  // exist yet when the client navigates, so we store it in the buffer and
  // deliver via stream:history on session:join.
  if (forkSession && sessionId && resumeSessionAt) {
    try {
      const filePath = sessionService.getSessionFilePath(projectSlug, sessionId);
      if (existsSync(filePath)) {
        const rawMessages = await parseJSONLFile(filePath);
        const tree = buildRawMessageTree(rawMessages);
        repairPostCompactParenting(tree);
        // Find the branch path that contains the fork point message
        const selections = findBranchSelectionsForUuid(tree.roots, resumeSessionAt)
          ?? getDefaultRawBranchSelections(tree.roots);
        const { messages: activeBranchRaw } = getActiveRawBranch(tree.roots, selections);
        const transformed = transformToHistoryMessages(activeBranchRaw, projectSlug, sessionId);

        // Truncate at the resumeSessionAt message (the fork branch point).
        const forkIdx = transformed.findIndex(m => m.id === resumeSessionAt || m.id.startsWith(resumeSessionAt + '-'));
        const forkHistory = forkIdx >= 0
          ? transformed.slice(0, forkIdx + 1)
          : transformed;
        // Append the fork user prompt so the client sees it as part of the history.
        forkHistory.push({
          id: `fork-user-${Date.now()}`,
          type: 'user',
          content,
          timestamp: new Date().toISOString(),
        });
        // Store in SessionBufferManager (buffer was already created by chat:send handler)
        sessionBufferManager.setMessages(stream.sessionId, forkHistory);
        log.debug(`Fork history cached in buffer: ${forkHistory.length} messages from session ${sessionId}`);
      }
    } catch (err) {
      log.warn('Failed to cache fork history:', err);
    }
  }

  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  // CLI screen-stall watchdog — assigned once prefs/engineMode are known (below). Declared at the
  // function scope so the finally can dispose() it (a try-block `const` wouldn't be in scope there).
  let stallWatchdog: ScreenStallWatchdog | null = null;
  // Story 35.1: when true the inactivity timer is paused because we're awaiting
  // user input (permission approval / AskUserQuestion selection). resetTimeout()
  // short-circuits while this is set so no activity can re-arm the timer, and
  // canUseTool clears it + re-arms once the user responds.
  let permissionWaiting = false;
  // Same pause while engine-announced background tasks are pending. The engine
  // holds the stream open and stays SILENT while a background agent works
  // (실측 2026-07-02: 78s of zero stream messages, then the notification) — the
  // inactivity timer would read that healthy quiet as a stall and abort the
  // turn at exactly chatTimeoutMs into every longer background task. The
  // engine's own task lifecycle (task_started → task_notification) is the
  // authoritative liveness signal here; a genuinely dead engine ends the
  // stream itself, which ends the turn without the timer's help.
  let backgroundTasksPending = false;
  // Set once the turn's stream loop has ended — resetTimeout becomes a no-op so
  // late tracker transitions (JSONL-poller phase) can't re-arm an abort bomb
  // into a finished turn.
  let timerDisposed = false;

  // Snapshot JSONL files before SDK query to detect phantom checkpoint files.
  // The SDK's file checkpointing creates separate JSONL files (new UUIDs) with
  // only file-history-snapshot entries alongside the real session file. These
  // are redundant copies of checkpoint state already present in the session
  // file and are not needed for rewindFiles() to function.
  let preQueryFiles: Set<string> | null = null;
  try {
    const projectDir = sessionService.getProjectDir(projectSlug);
    if (existsSync(projectDir)) {
      preQueryFiles = new Set(readdirSync(projectDir).filter(f => f.endsWith('.jsonl')));
    }
  } catch {
    // Non-critical — cleanup will be skipped if snapshot fails
  }

  // Story 38.7: residency reconciliation flag — the finally keeps a resident engine
  // ONLY when the turn ended cleanly (success or a session-preserving user interrupt);
  // any failure / hard-abort / timeout leaves the engine untrustworthy, so it is evicted
  // there and the next send resumes fresh from JSONL.
  let turnSucceeded = false;

  try {
    // Load preferences early for advanced settings + timeout
    const effectivePrefs = await preferencesService.getEffectivePreferences();
    // engineMode was resolved once before attachment validation (BS-11 hoist) — the
    // progress-callback gating below reuses that same local (no second resolve, and
    // `engineMode === 'cli'` stays consistent).
    const isBmadProject = await projectService.checkBmadProject(workingDirectory);
    // Auto-compaction master switch (both engines). Default ON. Gates the engine-internal
    // auto-compact (forwarded into each engine's settings) AND Hammoc's overflow-triggered
    // /compact recovery below, so one toggle controls all auto-compaction.
    const autoCompactEnabled = effectivePrefs.autoCompactEnabled ?? true;

    // Story 38.7: keep the sync residency snapshot current from the prefs we just
    // read (so a settings change takes effect without re-instantiating the registry).
    refreshResidencyConfig(effectivePrefs);

    // Story 38.7 — reuse a live resident engine (skip the ~3s re-spawn) or create a
    // fresh one and register it as resident. `registry.get` returns a live engine
    // (and touches its activity) or drops a crashed one and returns undefined
    // (crash-reconnect → the create branch resumes from JSONL). Fork / branch
    // (resumeSessionAt) / rewind are query() CREATION options, so they never reuse.
    const isBranchOrRewind = !!resumeSessionAt || !!rewindToMessageUuid;
    const residentEngine = engineResidency.get(stream.sessionId);
    const reuseResident = shouldReuseResidentEngine({
      hasLiveResident: !!residentEngine,
      engineMode,
      isFork: !!forkSession,
      isBranchOrRewind,
    });

    let chatService: ChatEngine;
    if (reuseResident) {
      chatService = residentEngine!;
      // The reused live query keeps its CREATION-time parameters; apply this turn's
      // runtime-injectable params to it (Story 38.4 seam — first observable here).
      // model/permissionMode have live-query setters; other creation-time params
      // (effort, prompt/tool config) stay fixed for the resident engine's lifetime.
      try { await chatService.setModel?.(model); } catch (err) { log.warn(`setModel on reuse failed for ${stream.sessionId}: ${err instanceof Error ? err.message : String(err)}`); }
      if (permissionMode) { try { await chatService.setPermissionMode(permissionMode); } catch (err) { log.warn(`setPermissionMode on reuse failed for ${stream.sessionId}: ${err instanceof Error ? err.message : String(err)}`); } }
      log.info(`[RESIDENCY] reusing resident engine for session ${stream.sessionId} (no re-spawn)`);
    } else {
      chatService = createChatEngine(engineMode, { workingDirectory, permissionMode, cliBinaryPath: effectivePrefs.cliBinaryPath, cliShowThinkingSummaries: effectivePrefs.cliShowThinkingSummaries, cliResumeChoice: effectivePrefs.cliResumeChoice, autoCompactEnabled, planModeBypassBehavior: effectivePrefs.planModeBypassBehavior });
    }
    stream.chatService = chatService;
    stream.engineMode = engineMode;

    // Register a freshly-created SDK engine as resident NOW (before the send) so its
    // callback path skips the turn-end close() and the process survives into the next
    // turn. A fork's assigned id is unknown until re-key, so it is registered there
    // instead (see rekeyStream) — registering under the ORIGINAL key here would clobber
    // the original session's resident entry. A branch/rewind create REPLACES the prior
    // resident (register closes the old one). CLI engines are a feature-detect no-op.
    if (!reuseResident && shouldRegisterOnCreate({ engineMode, isFork: !!forkSession })) {
      await engineResidency.register(stream.sessionId, chatService, engineMode);
    }

    const effectiveEffort = clampEffortForModel(effort ?? effectivePrefs.defaultEffort, model);

    // Opus 4.7+ flipped `thinking.display` default to 'omitted' — ThinkingBlock UI stays blank
    // unless we explicitly opt in. For adaptive-thinking models, forward an explicit `thinking`
    // config based on the user's showThinkingBlocks preference (Hammoc default: true).
    // Legacy models (Sonnet 4.5, Opus 4.5, Haiku, Sonnet 4) keep the `maxThinkingTokens` path
    // since they don't accept `thinking.type: 'adaptive'`.
    const adaptiveCapable = supportsAdaptiveThinking(model);
    const showThinkingBlocks = effectivePrefs.showThinkingBlocks ?? true;
    const thinkingConfig = adaptiveCapable
      ? { type: 'adaptive' as const, display: (showThinkingBlocks ? 'summarized' : 'omitted') as 'summarized' | 'omitted' }
      : undefined;

    const chatOptions = {
      ...(isResuming ? { resume: sessionId } : { sessionId }),
      abortController,
      model,
      // SDK mode embeds base64 image blocks directly; CLI mode can't (the PTY is
      // text-only), so it instead receives the on-disk paths resolved above and
      // references them via --add-dir + an explicit prompt instruction. Each engine
      // ignores the other's field, so we only send the one that applies.
      ...(engineMode === 'cli'
        ? (attachedImagePaths.length > 0 ? { attachedImagePaths } : {})
        : { images }),
      // Advanced settings from preferences
      customSystemPrompt: effectivePrefs.customSystemPrompt,
      displayName: effectivePrefs.displayName,
      isBmadProject,
      // maxThinkingTokens: legacy path; SDK docs say it takes precedence for backward-compat,
      // which conflicts with adaptive mode on Opus 4.7+ (rejects enabled+budget). Skip on
      // adaptive-capable models so the explicit `thinking` field governs.
      ...(!adaptiveCapable && { maxThinkingTokens: effectivePrefs.maxThinkingTokens }),
      ...(thinkingConfig && { thinking: thinkingConfig }),
      maxTurns: effectivePrefs.maxTurns,
      maxBudgetUsd: effectivePrefs.maxBudgetUsd,
      effort: effectiveEffort,
      // Story 25.7: conversation branching via resumeSessionAt
      ...(resumeSessionAt ? { resumeSessionAt } : {}),
      // Story 25.11: fork session — create new session from branch point
      ...(forkSession ? { forkSession: true } : {}),
      enableFileCheckpointing: effectivePrefs.enableChatCheckpointing ?? true,
      ...(rewindToMessageUuid ? { rewindToMessageUuid } : {}),
    };

    // Create canUseTool callback for permission & AskUserQuestion handling
    // Promise stays pending if socket disconnected — SDK naturally waits
    const canUseTool: CanUseTool = async (toolName, input, options): Promise<PermissionResult> => {
      // Hammoc forbids tool-level background execution so `end_turn = done` stays true —
      // see backgroundToolGuard. Must run before the bypass auto-approve branches below,
      // otherwise a background Bash would slip through in Bypass mode.
      const bgDeny = denyBackgroundBash(toolName, input);
      if (bgDeny) {
        log.info(`[canUseTool] blocking ${toolName} run_in_background — steer to OS-level detach`);
        return bgDeny;
      }

      // Auto-approve ExitPlanMode when the current permission mode is Bypass.
      // Use chatService.getPermissionMode() instead of the closure-captured variable
      // so that mid-stream permission mode changes (e.g. Plan → Bypass) are reflected.
      if (toolName === 'ExitPlanMode' && chatService.getPermissionMode() === 'bypassPermissions') {
        log.debug('Auto-approving ExitPlanMode: current permissionMode is bypassPermissions');
        return { behavior: 'allow', updatedInput: input };
      }

      // Auto-approve CLI safety checks in Bypass mode when user preference is enabled.
      // The CLI sends safety check prompts even in bypass mode for certain tools (e.g. Write).
      // When autoApproveSafetyChecks is true, skip the permission UI for non-interactive tools.
      if (toolName !== 'AskUserQuestion' && chatService.getPermissionMode() === 'bypassPermissions') {
        try {
          const prefs = await preferencesService.readPreferences();
          if (prefs.autoApproveSafetyChecks ?? true) {
            log.debug(`Auto-approving safety check for ${toolName}: autoApproveSafetyChecks enabled`);
            return { behavior: 'allow', updatedInput: input };
          }
        } catch { /* fall through to normal permission flow */ }
      }

      const isAskUserQuestion = toolName === 'AskUserQuestion';

      const requestId = options.toolUseID || `perm-${++permissionRequestCounter}`;

      log.debug(`canUseTool called: tool=${toolName}, toolUseID=${options.toolUseID}, requestId=${requestId}`);

      // Emit permission:request (buffered + forwarded to connected socket)
      emit('permission:request', {
        id: requestId,
        sessionId: sessionIdRef.current || '',
        toolCall: { id: requestId, name: toolName, input },
        requiresApproval: true,
        // CLI engine emits no tool:call, so a normal-tool permission has no tool card to
        // attach to — tell the client to render it as an independent card. AskUserQuestion
        // already renders independently (client keys off the tool name), so exclude it.
        standalone: engineMode === 'cli' && !isAskUserQuestion,
      } as PermissionRequest);

      // Notify via Telegram if no socket connected (or alwaysNotify enabled)
      if (notificationService.shouldNotify(stream.sockets.size)) {
        const prompt = isAskUserQuestion
          ? formatAskQuestionPrompt(input as Record<string, unknown>)
          : `${toolName}`;
        notificationService.notifyInputRequired(stream.sessionId, toolName, prompt);
      }

      // Story 35.1: pause the inactivity timer for the input-wait. Waiting on a human
      // (permission approval / AskUserQuestion selection) is by-design indefinite —
      // "respond when you can" — so the activity-based timeout must not fire here. Stop
      // it on the way in; the finally below resumes it on EVERY exit path. Generation-hang
      // detection is unaffected: the timer still governs all activity outside this wait.
      permissionWaiting = true;
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      try {
        // Wait for user response — Promise stays pending if no socket connected
        const userResponse = await new Promise<{ approved: boolean; response?: string | string[] | Record<string, string | string[]> }>((resolve) => {
          stream.pendingPermissions.set(requestId, {
            resolve,
            interactionType: isAskUserQuestion ? 'question' : 'permission',
          });
          if (isAskUserQuestion) emitQuestionChange(sessionIdRef.current || '', true);
        });

        if (isAskUserQuestion) {
          const questions = (input as Record<string, unknown>).questions as Array<{ question: string }>;
          let answers: Record<string, string | string[]>;

          if (typeof userResponse.response === 'object' && !Array.isArray(userResponse.response) && userResponse.response !== null) {
            answers = userResponse.response as Record<string, string | string[]>;
          } else {
            const answer = typeof userResponse.response === 'string'
              ? userResponse.response
              : Array.isArray(userResponse.response) ? userResponse.response.join(', ') : '';
            answers = { [questions[0].question]: answer };
          }

          log.info(`[canUseTool] AskUserQuestion result: questionCount=${questions.length}, answerCount=${Object.keys(answers).length}, responseType=${typeof userResponse.response}, isArray=${Array.isArray(userResponse.response)}, answerKeys=${JSON.stringify(Object.keys(answers))}`);

          return {
            behavior: 'allow',
            updatedInput: {
              questions,
              answers,
            },
          };
        }

        if (userResponse.approved) {
          return { behavior: 'allow', updatedInput: input };
        } else {
          return { behavior: 'deny', message: 'User denied permission', interrupt: true };
        }
      } finally {
        // Story 35.1: resume on EVERY exit path (resolve / throw / early return). Clear
        // the pause FIRST so resetTimeout's guard lets this call re-arm the timer; later
        // SDK activity then resets it normally. Skipping this would leave hang-detection
        // disabled for the rest of the turn.
        permissionWaiting = false;
        resetTimeout('permission-resolved');
      }
    };

    // Activity-based timeout: resets on every SDK callback event
    // Prevents cancellation while SDK is actively working (e.g., large Write input streaming)
    // Timeout value from preferences (with env var override), clamped to 5s–30min range
    const rawTimeoutMs = effectivePrefs.chatTimeoutMs ?? config.chat.timeoutMs;
    const timeoutMs = (rawTimeoutMs >= 5000 && rawTimeoutMs <= 1800000) ? rawTimeoutMs : 300000;
    // CLI mode has NO inactivity timeout. The activity-based timeout is an SDK-mode safeguard
    // against a silently-stalled query; in CLI mode it does more harm than good — a turn can be
    // legitimately quiet (deep thinking, a long tool run) yet the spinner stops repainting, so the
    // timer would abort healthy work. The genuine stuck case it used to (slowly, confusingly) catch
    // is now handled directly: the usage-limit notice is detected on the PTY and fails the turn
    // immediately (cliChatEngine.detectUsageLimit), and a crashed REPL surfaces via pty.onExit.
    // Anything else ends via end_turn or the user's Stop button. So CLI never arms the timer.
    const isCliEngine = engineMode === 'cli';
    let lastResetSource = 'initial';
    const resetTimeout = (source?: string) => {
      if (isCliEngine) return; // CLI mode: no inactivity timeout (see above)
      if (timerDisposed) return; // turn already ended — never re-arm
      // Story 35.1: while awaiting user input (permission / AskUserQuestion) the timer
      // is paused — ignore every activity-driven reset (onActivity, raw PTY frames,
      // compact/retry) so the wait stays indefinite. canUseTool clears the pause and
      // calls this once to re-arm when the user responds.
      // Same for pending background tasks: the engine's silence is by-design there.
      if (permissionWaiting || backgroundTasksPending) return;
      if (source) lastResetSource = source;
      if (timeoutId) clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        log.warn(`TIMEOUT FIRED after ${timeoutMs}ms inactivity (last reset by: ${lastResetSource})`);
        // Story 38.7: on a resident SDK engine the per-turn abortController does not
        // reach the reused live query and processStream never polls it, so a hard abort
        // cannot stop a stuck turn-2+ generation — route the timeout through interrupt()
        // (the same primitive as Stop). Mark `timedOut` so the interrupt error result is
        // suppressed, a timeout error is surfaced, and the engine is evicted (fresh
        // resume next send). The CLI / not-yet-created path still hard-aborts (where the
        // abort IS wired and the catch below emits the timeout error).
        if (resolveStopStrategy({ engineMode, canInterrupt: !!stream.chatService?.interrupt }) === 'interrupt') {
          stream.timedOut = true;
        }
        requestTurnStop(stream, 'timeout');
      }, timeoutMs);
    };
    // Story 38.3 (AC4): dispose the inactivity timer at the TURN-ENDING result, not at
    // generator/finally teardown. Epic 38's persistent stream breaks the old
    // "generator lifetime = turn" assumption: after the turn-ending result the stream
    // stays open (background hold, follow-up), so dispose must key off the SAME result
    // boundary the engine's Stop hook decides. Called from the turn-ending onComplete
    // (below) — which fires only at the real end, never at an intermediate hold result —
    // so the timer is gone the instant the turn ends and the brief re-arm that
    // onBackgroundState(waiting=false) would otherwise trigger at that boundary is
    // cancelled. The finally still calls this as a crash/abort backstop. Idempotent.
    const disposeTimer = () => {
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      timerDisposed = true;
    };
    // Arm at turn start. (Per-turn arm across a resident process is Story 38.5; today
    // the engine is one turn per instance, so turn start == handleChatSend start.)
    resetTimeout('initial');

    // CLI screen-stall watchdog (soft, advisory — see cliScreenStallWatchdog). The reconstructed
    // screen changes ~1×/second while claude is healthy (spinner glyph + ticking clock), so a long
    // flat-line of NO change is a reliable "claude froze" signal — unlike the removed inactivity
    // timeout, which watched JSONL activity that legitimately pauses during thinking. We do NOT
    // auto-abort: emit a soft `cli:screen-stall` so the UI can offer a Stop. CLI mode only, driven by
    // the mirror frames (so it follows the mirror gate), clamped to 5s–10min (0 = off). Fires only on
    // a still-running, non-modal turn; disposed at turn end so a stale timer can't leak into the next.
    const rawStallMs = effectivePrefs.cliScreenStallMs ?? 20000;
    const screenStallMs = (engineMode !== 'cli' || rawStallMs <= 0)
      ? 0
      : Math.min(Math.max(rawStallMs, 5000), 600000);
    stallWatchdog = createScreenStallWatchdog({
      stallMs: screenStallMs,
      isActive: () => stream.status === 'running' && !permissionWaiting,
      onStallChange: (stalled) => {
        // Mirror onto the session screen cache so a late-join / reconnect can resync this
        // transition-only signal (see session:join above). sessionId is set by the time a turn
        // streams, but it's typed optional at this scope — guard so the cache key is never empty.
        if (sessionId) setCliScreenStall(sessionId, stalled);
        emit('cli:screen-stall', { sessionId, stalled });
      },
    });

    // Story 32.7: forward the CLI engine's transient generation-progress counter
    // ("↓ N tokens · Ns" parsed from the spinner) to the browser. Live-only — the
    // client skips it on buffer replay (mirrors tool:progress). The SDK engine never
    // calls this (real token streaming makes it unnecessary). Defined once and passed
    // as the 6th arg to every sendMessageWithCallbacks below; the queue path omits it
    // (no live progress UI there — the same asymmetry as onRawMessage).
    const onGenerationProgress = (progress: { tokens: number; elapsedSeconds: number; thinking?: boolean }) => {
      emit('generation:progress', progress);
    };
    // Story 36.2: CLI pre-generation phase (launching/submitting/waiting/null). Same
    // transient/live-only semantics and the SAME gating as the progress counter below.
    const onPhase = (phase: 'launching' | 'submitting' | 'waiting' | null) => {
      emit('cli:phase', { phase });
    };
    // Story 37.8: full-screen mirror frame. The CLI engine serializes the headless emulator's
    // CURRENT screen (color intact) and paces it to ~100ms; forward each frame to the room so
    // the read-only mirror renders the actual claude screen. Self-contained (a whole screen,
    // not a delta), so the same frame restores a late-join / refresh / collapse-expand. The
    // session:join + cli:request-screen-frame paths reuse this same event from the cache.
    const onScreenFrame = (frame: string) => {
      stallWatchdog?.noteFrame(frame); // soft screen-stall watchdog (CLI mode; no-op when disabled)
      emit('cli:screen-frame', { sessionId, frame });
    };
    // Story 33.3: gate the progress counter on CLI mode + the user's preference (default
    // ON, Story 33.2). In SDK mode the engine ignores the callback anyway; passing
    // `undefined` makes the gate explicit so the 'cli' + pref-OFF case emits nothing.
    const cliProgress = shouldForwardCliProgress(engineMode, effectivePrefs.cliShowGenerationProgress);
    const generationProgressCb = cliProgress ? onGenerationProgress : undefined;
    const cliPhaseCb = cliProgress ? onPhase : undefined;
    // Mirror gate — a SEPARATE preference (default ON, opt-out), independent of the progress
    // gate. Forwarded unless the user explicitly turned the mirror off.
    const screenFrameCb = shouldForwardCliPtyMirror(engineMode, effectivePrefs.cliPtyMirror) ? onScreenFrame : undefined;
    // Story 37.8: mirror refresh interval (ms) — the user's preference, applied as the engine's
    // trailing-throttle interval. undefined → engine default (200ms). Harmless when the mirror is off.
    const mirrorThrottleMs = effectivePrefs.cliMirrorThrottleMs;

    // The tracker is a thin pending-id set fed by SDK task events (task_started /
    // task-notification). Two consumers: (a) turn-boundary GATE 2 (2026-07-12 fix
    // — chatService passes it into streamHandler, which holds the turn while a
    // completed task's queued notification has not been injected yet; the Stop
    // ledger alone cannot see that window), (b) the crash-safety-net poller
    // (waitForBackgroundTasks below). The amber "waiting" card follows the same
    // combined verdict via callbacks.onBackgroundState.
    const backgroundTracker = new BackgroundTaskTracker();
    stream.backgroundTracker = backgroundTracker;

    // Build shared callbacks (common logic for browser & queue paths)
    const { callbacks, sessionIdRef } = buildStreamCallbacks(
      {
        emit,
        stream,
        isResuming: !!isResuming,
        isFork: !!forkSession,
        initialSessionId: sessionId,
        rekeyStream: (sid) => rekeyStream(stream, sid),
        broadcastStreamChange,
        notificationService,
        // Story 31.3 — browser path resolves projectSlug from the working dir
        // (async; memoized by the recorder). append is read-only so the lazy
        // slug resolution cannot disrupt the stream.
        mcpRecorder: createMcpCallRecorder(() =>
          projectService.findProjectByPath(workingDirectory).then((p) => p?.projectSlug),
        ),
        backgroundTracker,
        engineMode,
      },
      {
        onCallbackActivity: (source) => resetTimeout(source),
        onSessionIdResolved: (sid) => {
          sessionService.saveSessionId(workingDirectory, sid).catch(() => {});
        },
      },
    );
    // Same object survives the wrapper reassignments below — the post-turn
    // background wait re-broadcasts follow-up records through it.
    stream.streamCallbacks = callbacks;

    // Story 38.3: a turn-only interrupt (Stop on the SDK engine) ends the turn with an
    // `error_during_execution` result. That is the intended stop, not a failure — swallow
    // its error emission (viewers already got `stream:detached`) so no spurious error card
    // appears; onComplete still finalizes the partial turn. Innermost wrapper so it survives
    // the resume-gating reassignments below (they capture and restore THIS function).
    const _preInterruptOnResultError = callbacks.onResultError;
    callbacks.onResultError = (data) => {
      // Story 38.7: an inactivity TIMEOUT on a resident engine also ends the turn via
      // interrupt() (its raw error result is likewise an intended stop) — suppress it and
      // surface a proper timeout error below instead.
      if (shouldSuppressResultError(!!stream.userInterrupted || !!stream.timedOut)) {
        log.info(`[interrupt] suppressing result:error for ${stream.timedOut ? 'timed-out' : 'user-interrupted'} turn (subtype=${(data as { subtype?: string }).subtype})`);
        return;
      }
      _preInterruptOnResultError?.(data);
    };

    // Track whether SDK has started producing user-visible output.
    // Used to guard resume-retry: if output was already emitted, retrying
    // would cause duplicate content / tool side-effects.
    let hasEmittedOutput = false;
    const origOnSessionInit = callbacks.onSessionInit;
    callbacks.onSessionInit = (sid, metadata) => {
      hasEmittedOutput = true;
      origOnSessionInit?.(sid, metadata);
    };

    // Defer completion until JSONL is flushed — keeps client in streaming state.
    // Usage data is stored and included in stream:complete-messages.
    const _baseOnComplete = callbacks.onComplete;
    callbacks.onComplete = (response) => {
      // Story 38.3 (AC4): onComplete fires ONLY at the turn-ending result (an
      // intermediate background hold fires nothing) — so this is the exact turn
      // boundary at which to dispose the inactivity timer.
      disposeTimer();
      // Turn ended — restart the residency idle clock from NOW so the timeout is
      // measured from turn END, not turn start. The activity clock is otherwise only
      // set at turn start, so a turn longer than the idle timeout would leave the
      // engine instantly sweepable the moment it goes inactive. Pairs with the
      // in-progress guard above (which protects the turn WHILE running).
      engineResidency.touch(stream.sessionId);
      if (response.usage) {
        stream.deferredUsage = response.usage;
        emit('context:usage', response.usage);
      }
      // Story 38.3: a user-interrupted turn ends with a completion for finalization,
      // but it is a Stop, not a natural finish — skip the "완료" notification.
      if (shouldNotifyComplete(!!stream.userInterrupted, notificationService.shouldNotify(stream.sockets.size))) {
        notificationService.notifyComplete(stream.sessionId, response.content);
      }
    };

    // Browser-only callbacks
    callbacks.onActivity = (messageType: string) => {
      resetTimeout(`onActivity:${messageType}`);
    };

    // Story 38.2: background-work state, derived from the engine's Stop-hook
    // snapshot (fired by processStream at each result). Replaces the retired
    // ack-marker tracker's onChange — same two consumers, same wire payload:
    //  (a) inactivity-timer pause/resume (pending → stop the timer; back to 0 →
    //      re-arm so normal hang detection governs the rest of the turn),
    //  (b) the `background:waiting` emit (amber card).
    // Granularity note (AC6): the tracker onChange fired per tool_result; this
    // fires at the result/Stop boundary. The observable end-state is identical
    // (in-flight → card on, none → card off); mid-turn incremental granularity
    // is Story 38.3's concern, not restored here.
    callbacks.onBackgroundState = (state) => {
      const pending = state.pendingCount > 0;
      if (pending !== backgroundTasksPending) {
        backgroundTasksPending = pending;
        if (pending) {
          if (timeoutId) {
            clearTimeout(timeoutId);
            timeoutId = null;
          }
          log.info(`inactivity timer paused: ${state.pendingCount} background task(s) in flight`);
        } else {
          resetTimeout('background-tasks-resolved');
        }
      }
      emit('background:waiting', {
        sessionId: sessionIdRef.current ?? sessionId,
        waiting: state.waiting,
        pendingCount: state.pendingCount,
      });
    };

    callbacks.onError = (error) => {
      // Ignore abort errors from replaced streams (another-client or user-abort)
      if (abortController.signal.aborted) {
        const reason = abortController.signal.reason;
        if (reason === 'another-client' || reason === 'user-abort') {
          return;
        }
      }

      const sdkError = parseSDKError(error, lang);

      emit('error', {
        code: ERROR_CODES.CHAT_ERROR,
        message: sdkError.message,
      });

      // Notify via Telegram if no socket connected (or alwaysNotify enabled)
      if (notificationService.shouldNotify(stream.sockets.size)) {
        notificationService.notifyError(stream.sessionId, sdkError.message);
      }
    };

    // Attempt to send — if resume fails, retry without resume (create fresh session).
    // This handles cases where the first send was aborted before SDK created the session file,
    // leaving the client with messages (from partial response) but no actual SDK session on disk.
    //
    // When resuming, gate error-related emissions so the client never sees a flash of error
    // if the retry succeeds. The gate is released (flushed or discarded) after the decision.
    const isResumeAttempt = !!isResuming;
    const origOnResultError = callbacks.onResultError;
    const origOnComplete = callbacks.onComplete;
    const origOnError = callbacks.onError;
    let gatedResultError: unknown = null;
    let gatedComplete: unknown = null;

    /** Restore all callbacks to their original (ungated) versions */
    const ungateCallbacks = () => {
      callbacks.onResultError = origOnResultError;
      callbacks.onComplete = origOnComplete;
      callbacks.onError = origOnError;
    };

    if (isResumeAttempt) {
      callbacks.onResultError = (data) => {
        if (!hasEmittedOutput) {
          gatedResultError = data;
        } else {
          origOnResultError?.(data);
        }
      };
      callbacks.onComplete = (response) => {
        if (!hasEmittedOutput && gatedResultError) {
          gatedComplete = response;
        } else {
          origOnComplete?.(response);
        }
      };
      // Also gate onError (thrown errors call onError before re-throwing)
      callbacks.onError = (error) => {
        if (!hasEmittedOutput) {
          // Swallow — the catch block below handles retry or re-throws
          return;
        }
        origOnError?.(error);
      };
    }

    // Defense B: if the bundled engine doesn't recognize this native-1M model, its
    // 1M context silently falls back to ~200K (long sessions then compact early and
    // can break on resume). Warn once per model so the fallback isn't invisible.
    // Non-blocking: the binary scan must not delay the query.
    // Only warn when 1M is actually intended (Opus auto, or an explicit `[1m]`
    // opt-in). A bare Sonnet now runs at 200K by design — warning there would be
    // a false alarm about a window the user never asked for.
    const warnModel = model;
    if (warnModel && effectiveModelIs1M(warnModel) && !warnedMissing1M.has(warnModel)) {
      void modelMissingNative1MSupport(warnModel).then((missing) => {
        if (missing && !warnedMissing1M.has(warnModel)) {
          warnedMissing1M.add(warnModel);
          log.warn(`Bundled Claude Code engine does not recognize model "${warnModel}" — native 1M context will not apply (falls back to ~200K). Update @anthropic-ai/claude-agent-sdk.`);
          emit('system:info', { message: `⚠️ "${warnModel}" 1M context is not active — the bundled engine doesn't recognize this model yet, so it's limited to ~200K. Update @anthropic-ai/claude-agent-sdk to enable the full 1M window.` });
        }
      }).catch(() => {});
    }

    // Guard (mirrors the queue executor's `!response.done` check): the engine can
    // end the stream WITHOUT ever yielding a result — silent process death. No
    // throw, no error result, so without this the turn would read as a clean
    // success and a dead engine would stay RESIDENT: every following send reuses
    // it and ends as another silent empty turn, each reuse refreshing the idle
    // clock so the sweep never reclaims it. A result-less end is also the NORMAL
    // shape for a replaced/stopped turn (close() unwinds the parked stream), so
    // an intended teardown returns quietly instead of raising an error card.
    // Returns true when the turn must FAIL (caller returns false → the finally's
    // residency reconciliation evicts the engine; next send resumes from JSONL).
    const failIfEndedWithoutResult = (r: { done: boolean }): boolean => {
      if (r.done) return false;
      gatedResultError = null;
      gatedComplete = null;
      ungateCallbacks();
      if (!abortController.signal.aborted && !stream.userInterrupted) {
        log.error(`SDK stream ended without a result message: sessionId=${stream.sessionId}`);
        const msg = t('ws.error.engineTerminated');
        emit('error', { code: ERROR_CODES.CHAT_ERROR, message: msg });
        if (notificationService.shouldNotify(stream.sockets.size)) {
          notificationService.notifyError(stream.sessionId, msg);
        }
      }
      return true;
    };

    try {
      const sendResult = await chatService.sendMessageWithCallbacks(content, callbacks, chatOptions, canUseTool, (messageType: string) => {
        resetTimeout(`raw:${messageType}`);
      }, generationProgressCb, cliPhaseCb, screenFrameCb, mirrorThrottleMs, backgroundTracker, (mode) => {
        emit('permission:mode-change', { mode });
      });
      // Story 38.7: the inactivity timeout ended this resident turn via interrupt() (its
      // raw error result was suppressed above). Surface the timeout error and FAIL the
      // turn — before the resume-retry check, so it isn't mistaken for a resume failure —
      // so the queue retries and the reconciliation evicts the (timed-out) engine for a
      // fresh resume next send.
      if (stream.timedOut) {
        gatedResultError = null;
        gatedComplete = null;
        ungateCallbacks();
        emit('error', { code: ERROR_CODES.TIMEOUT_ERROR, message: t('ws.error.timeout') });
        return false;
      }
      // Silent termination — the stream ended with no result at all (see helper).
      if (failIfEndedWithoutResult(sendResult)) {
        return false;
      }
      // SDK may return "No conversation found" as an error result (not a thrown exception).
      // Convert to a thrown error so the retry logic below can handle it.
      // Story 38.3: a user interrupt also ends the turn with an error result — it must
      // NOT be mistaken for a resume failure and retried (the user asked to stop).
      if (shouldRetryResumeAfterError({ isError: !!sendResult.isError, isResumeAttempt, aborted: abortController.signal.aborted, userInterrupted: !!stream.userInterrupted, hasEmittedOutput })) {
        log.info(`[RESUME-RETRY] SDK returned error result while resuming, converting to thrown error for retry. result="${(sendResult.content || '').slice(0, 200)}"`);
        throw new Error(sendResult.content || 'Resume returned error result');
      }
      // Story 25.7: warn client if file rewind failed (non-fatal)
      if (chatService.rewindWarning) {
        emit('error', { code: 'REWIND_WARNING', message: chatService.rewindWarning });
      }
      // Resume succeeded or non-resume — flush any gated events
      ungateCallbacks();
      if (gatedResultError) origOnResultError?.(gatedResultError as never);
      if (gatedComplete) origOnComplete?.(gatedComplete as never);

    } catch (sendError) {
      const parsedError = parseSDKError(sendError, lang);

      // Context overflow during resume — auto-compact then retry the original message.
      // /compact is a CLI-level command processed before context evaluation,
      // so it works even when context is overflowing.
      if (
        isResumeAttempt
        && autoCompactEnabled
        && parsedError.code === SDKErrorCode.CONTEXT_OVERFLOW
        && !abortController.signal.aborted
        && !hasEmittedOutput
      ) {
        log.info(`[AUTO-COMPACT] context overflow on resume, running /compact: sessionId=${sessionId}`);
        emit('system:info', { message: 'Context limit reached — auto-compacting…' });
        gatedResultError = null;
        gatedComplete = null;
        ungateCallbacks();
        // Story 38.7: on a resident engine the failed send's persistent query is NOT
        // closed at turn end (resident), so the /compact + retry would reuse the dead
        // query. Close it so /compact rebuilds a fresh resuming query (pre-residency this
        // reset came free from the turn-end close). No-op for a fresh/CLI engine.
        await chatService.close?.();
        resetTimeout('auto-compact');
        // Run /compact to shrink context (preserves session file). The command is
        // a maintenance turn — don't re-attach this send's user payload (SDK base64
        // images / CLI image paths) or re-apply the inline rewind to it; those
        // belong to the retried original message, not to /compact (images would
        // otherwise enter the context twice).
        const compactOptions = { ...chatOptions, images: undefined, attachedImagePaths: undefined, rewindToMessageUuid: undefined };
        const compactResult = await chatService.sendMessageWithCallbacks('/compact', callbacks, compactOptions, canUseTool, (messageType: string) => {
          resetTimeout(`compact:${messageType}`);
        }, generationProgressCb, cliPhaseCb, screenFrameCb, mirrorThrottleMs, backgroundTracker, (mode) => {
          emit('permission:mode-change', { mode });
        });
        if (failIfEndedWithoutResult(compactResult)) {
          return false;
        }
        // Retry the original message after compaction
        log.info(`[AUTO-COMPACT] compaction done, retrying original message: sessionId=${sessionId}`);
        resetTimeout('auto-compact-retry');
        const compactRetryResult = await chatService.sendMessageWithCallbacks(content, callbacks, chatOptions, canUseTool, (messageType: string) => {
          resetTimeout(`retry:${messageType}`);
        }, generationProgressCb, cliPhaseCb, screenFrameCb, mirrorThrottleMs, backgroundTracker, (mode) => {
          emit('permission:mode-change', { mode });
        });
        if (failIfEndedWithoutResult(compactRetryResult)) {
          return false;
        }
      // Resume failed for other unknown reasons — retry without resume (fresh session).
      // Guards:
      //  1. Only when resuming (not a fresh session send)
      //  2. Skip if intentionally aborted (user-abort / another-client / timeout)
      //  3. Skip if SDK already emitted output (onSessionInit fired) — retrying would duplicate side-effects
      //  4. Skip for non-session errors (rate-limit / auth / network / service-unavailable)
      } else if (
        isResumeAttempt
        && !abortController.signal.aborted
        && !hasEmittedOutput
        && parsedError.code === SDKErrorCode.UNKNOWN
        && !chatOptions.resumeSessionAt
        // Data-loss guard: the retry below DELETES the session file. Only enter
        // for the conversation-less stub this recovery was built for — a file
        // with real history means a genuine resume failure (dead resident
        // engine, transient spawn error); surface that error instead of wiping
        // the user's conversation record.
        && !(sessionId && sessionFileHasConversation(sessionService.getSessionFilePath(projectSlug, sessionId)))
      ) {
        log.info(`[RESUME-RETRY] resume failed, retrying without resume: sessionId=${sessionId}, error=${parsedError.message.slice(0, 120)}`);
        // Discard gated events and restore original callbacks for the retry
        gatedResultError = null;
        gatedComplete = null;
        ungateCallbacks();
        // Story 38.7: reset a resident engine's dead persistent query (kept open because
        // resident) so the retry rebuilds a fresh query with retryOptions (resume removed)
        // instead of reusing the failed one. No-op for a fresh/CLI engine.
        await chatService.close?.();
        // Delete stale session file from the aborted first send so the SDK
        // can create a fresh session with the same ID (avoids "Session ID already in use").
        if (sessionId) {
          const staleFile = sessionService.getSessionFilePath(projectSlug, sessionId);
          try {
            if (existsSync(staleFile)) {
              unlinkSync(staleFile);
              log.info(`[RESUME-RETRY] deleted stale session file: ${staleFile}`);
            }
          } catch (e) {
            log.warn(`[RESUME-RETRY] failed to delete stale session file: ${staleFile}`, e);
          }
        }
        const retryOptions = { ...chatOptions, resume: undefined, resumeSessionAt: undefined, sessionId };
        delete retryOptions.resume;
        delete retryOptions.resumeSessionAt;
        resetTimeout('resume-retry');
        const retryResult = await chatService.sendMessageWithCallbacks(content, callbacks, retryOptions, canUseTool, (messageType: string) => {
          resetTimeout(`raw:${messageType}`);
        }, generationProgressCb, cliPhaseCb, screenFrameCb, mirrorThrottleMs, backgroundTracker, (mode) => {
          emit('permission:mode-change', { mode });
        });
        if (failIfEndedWithoutResult(retryResult)) {
          return false;
        }
      } else {
        // Not retrying — flush gated error events before re-throwing
        ungateCallbacks();
        if (gatedResultError) origOnResultError?.(gatedResultError as never);
        if (gatedComplete) origOnComplete?.(gatedComplete as never);
        throw sendError;
      }
    }
    turnSucceeded = true; // Story 38.7: clean end → keep the engine resident (see finally)
    return true;
  } catch (error) {
    const sdkError = parseSDKError(error, lang);
    log.info(`[CHAIN-DRAIN] handleChatSend catch: sessionId=${stream.sessionId}, aborted=${abortController.signal.aborted}, reason=${abortController.signal.reason}, error=${sdkError.message.slice(0, 120)}`);

    if (sdkError instanceof AbortedError || abortController.signal.aborted) {
      const abortReason = abortController.signal.reason;
      if (abortReason === 'user-abort' || abortReason === 'another-client') {
        return false;
      }
      // Only a genuine inactivity timeout (abortController.abort('timeout'), SDK mode) is a "timeout".
      // Any OTHER abort/interruption surfaces its real message instead of a misleading "응답 시간 초과"
      // — that catch-all previously masked e.g. a CLI boot-readiness failure across several debugging
      // cycles (the user saw "timeout" for what was actually a resume-classify abort).
      if (abortReason === 'timeout') {
        emit('error', { code: ERROR_CODES.TIMEOUT_ERROR, message: t('ws.error.timeout') });
      } else {
        emit('error', { code: ERROR_CODES.CHAT_ERROR, message: sdkError.message });
      }
      return false;
    }

    emit('error', {
      code: ERROR_CODES.CHAT_ERROR,
      message: sdkError.message,
    });
    return false;
  } finally {
    // Backstop dispose: the turn-ending onComplete already disposed the timer at the
    // result boundary (Story 38.3 AC4, via the block-scoped disposeTimer); this inline
    // copy — using the function-scoped locals visible here — covers the paths that never
    // reach a turn-ending result: a thrown abort/error, or the generator ending mid-hold.
    // Late background-tracker transitions (JSONL-poller phase after this return) must not
    // re-arm the timer into a finished turn.
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    timerDisposed = true;
    // Screen-stall watchdog teardown: clear the pending timer so a stale fire can't leak into the
    // NEXT turn (the stream object is reused and its status flips back to 'running'), and drop any
    // active stall so every viewer's "looks stuck?" affordance clears when the turn ends.
    stallWatchdog?.dispose();

    // Delete phantom checkpoint files created by SDK file checkpointing.
    // These are separate JSONL files (new UUIDs) containing only
    // file-history-snapshot entries. The same snapshot data already exists
    // in the actual session file, so these are redundant and not needed
    // for rewindFiles() to function.
    if (preQueryFiles) {
      try {
        const projectDir = sessionService.getProjectDir(projectSlug);
        const postQueryFiles = readdirSync(projectDir).filter(f => f.endsWith('.jsonl'));
        // Skip the active session's JSONL — for new sessions, the SDK creates
        // this file during the query so it's not in preQueryFiles, but it's
        // the real session file, not a phantom checkpoint.
        const activeSessionFile = `${stream.sessionId}.jsonl`;
        for (const file of postQueryFiles) {
          if (preQueryFiles.has(file) || file === activeSessionFile) continue;
          const filePath = `${projectDir}/${file}`;
          try {
            const raw = readFileSync(filePath, 'utf8');
            const hasConversation = raw.includes('"type":"user"') || raw.includes('"type":"assistant"');
            if (!hasConversation) {
              unlinkSync(filePath);
              log.info(`Deleted phantom checkpoint file: ${file}`);
            }
          } catch {
            // Skip unreadable files
          }
        }
      } catch (cleanupErr) {
        log.warn('Failed to clean up phantom checkpoint files:', cleanupErr);
      }
    }

    // Story 38.7: residency reconciliation. Keep the engine resident only on a clean end
    // (success or a session-preserving interrupt → turnSucceeded). Any failure / hard
    // abort / timeout leaves the persistent query in a state isLive() can't flag (it stays
    // non-null after an error/abort — only close() nulls it), so evict + close it here;
    // the next send then misses the registry and resumes fresh from JSONL. The peek
    // identity guard avoids evicting a REPLACEMENT engine that an another-client send
    // already registered under this same session key.
    // A tracker-hold grace EXPIRY also evicts even though the turn SUCCEEDED
    // client-side (2026-07-12 dual-gate fix): the expiry abandoned a read parked
    // on the shared session iterator — kept resident, that dead read would steal
    // the next turn's first message, and a late follow-up could generate
    // invisibly. Eviction closes the query (settling the parked read); the next
    // send resumes from JSONL, where the already-recorded notification surfaces.
    const holdExpired = !!stream.chatService?.lastTurnTrackerHoldExpired;
    if ((!turnSucceeded || holdExpired) && stream.chatService && stream.engineMode === 'sdk') {
      if (engineResidency.peek(stream.sessionId) === stream.chatService) {
        if (holdExpired && turnSucceeded) {
          log.info(`[RESIDENCY] evicting after tracker-hold grace expiry: sessionId=${stream.sessionId} (parked read on the shared iterator must not survive into the next turn)`);
        }
        void engineResidency.remove(stream.sessionId);
      }
    }
  }
}
