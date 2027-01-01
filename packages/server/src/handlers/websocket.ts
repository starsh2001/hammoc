/**
 * WebSocket Handler for Socket.io
 * Story 1.4: WebSocket Server Setup
 * Story 1.5: Chat event handler with streaming
 * Story 4.6: Timeout handling and error management
 */

import { Server as HttpServer } from 'http';
import { Server as SocketIOServer, Socket } from 'socket.io';
import type { Request as ExpressRequest, Response as ExpressResponse, NextFunction } from 'express';
import { existsSync, unlinkSync, readFileSync, readdirSync, statSync, mkdirSync, writeFileSync, openSync, readSync, closeSync, fstatSync } from 'fs';
import path from 'path';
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
  PromptChainHalt,
  ThinkingEffort,
  ChatUsage,
  ChatOptions,
  UserPreferences,
  ProjectSettingsApiResponse,
  CodexSessionSettings,
  PendingDecision,
  DecisionListEvent,
  DecisionRespondRequest,
  SessionMcpReloadResponse,
  SessionEngineRestartResponse,
} from '@hammoc/shared';
import { LogLevel, ERROR_CODES, resolveChainMaxItems, IMAGE_CONSTRAINTS, PDF_CONSTRAINTS, ATTACHMENT_TOTAL_MAX_SIZE_BYTES, buildTextAttachmentNote, TERMINAL_ERRORS, ROOT_BRANCH_KEY, effectiveModelIs1M, DEFAULT_PREFERENCES, DEFAULT_ENGINE_PROVIDER, CODEX_SANDBOX_POLICIES, CODEX_APPROVAL_POLICIES, isInterruptFillerText, resolveSessionPermissionMemory, isCodexInstallActive, parseCodexAnswer, sanitizeToolResultContent, CLI_ENGINE_MODE_BLOCKED } from '@hammoc/shared';
import type { CompactMetadata, EngineMode, EngineProvider, CodexSandboxPolicy,CodexApprovalPolicy, RunnerInterjectionSource, RunnerInterjectionVia } from '@hammoc/shared';
import type { TerminalCreateRequest, TerminalListRequest, TerminalInputEvent, TerminalResizeEvent, TerminalAckEvent, TerminalErrorEvent } from '@hammoc/shared';
import i18next from '../i18n.js';
import { SUPPORTED_LANGUAGES } from '@hammoc/shared';
import { resolveChatTimeoutMs } from '@hammoc/shared';
import { isLocalIP, extractClientIP } from '../utils/networkUtils.js';
import { ensureProjectHammocDir } from '../utils/projectHammocDir.js';
import type { CanUseTool, PermissionResult, RewindFilesResult } from '@anthropic-ai/claude-agent-sdk';
import { codexConversationPolicy, resolveCodexModelEffort, withConversationCodexPolicy } from '../services/codexConversationPolicy.js';
import { clampCodexPolicy, clampPermissionMode, codexCapForMode, codexPermissionCap, isRunLevel, mcpReadFreeGate, needsRunLevelChoice, type CodexPolicyCap } from '../utils/mcpToolPolicy.js';
import { UNKNOWN_CEILING, type McpCallCeiling } from '../utils/mcpGradePolicy.js';
import { grantRunLevel, runLevelGrantCall } from '../utils/runLevelGrants.js';
import type { ChatEngine } from '../services/chatEngine.js';
import { createChatEngine } from '../services/chatEngineFactory.js';
import { EngineResidencyRegistry } from '../services/engineResidencyRegistry.js';
import { normalizeResidencyConfig, type ResidencyPolicyConfig } from '../utils/residencyPolicy.js';
import { shouldReuseResidentEngine, shouldRegisterOnCreate, sameQueryCreationParams } from '../utils/residencyActivation.js';
import { readConfiguredMcpServers } from '../utils/configuredMcpServers.js';
import { mcpSessionRegistry } from '../utils/mcpSessionRegistry.js';
import { hammocMcpEndpointUrl } from '../services/hammocMcpService.js';
import { SessionService, sessionService } from '../services/sessionService.js';
import { codexCliService } from '../services/codexCliService.js';
import { cliService } from '../services/cliService.js';
import { parseSDKError, AbortedError, SDKError, SDKErrorCode } from '../utils/errors.js';
import { isCodexModelRejection, codexWriterLockThreadId } from '../utils/codexErrors.js';
import { codexWriterLockService } from '../services/codexWriterLockService.js';
import { createSessionMiddleware } from '../middleware/session.js';
import { allowSocketRequest } from '../middleware/originGuard.js';
import { onSecretVersionChange } from '../services/authConfigService.js';
import { config } from '../config/index.js';
import {
  notificationService,
  formatAskQuestionPrompt,
  type ConversationNoticeContext,
  type ScheduledTurnNotice,
} from '../services/notificationService.js';
// Story 49.4 (AC6c): the turn-start gate reads the runner's in-place-restore flag. This
// import is the reverse edge of backupRunService → getIO; both sides touch the other only
// inside function bodies, so the ESM cycle never dereferences a partial module at eval time.
import { backupRunService } from '../services/backupRunService.js';
import { diskSpaceMonitor, setDiskSpaceChangeEmitter } from '../services/diskSpaceMonitor.js';
import { relocationGate } from '../services/projectRelocationGate.js';
// Story 50.3: limit auto-resume trigger. Same cycle discipline as backupRunService
// above — the service dereferences this module (getSessionPermissionMode) only
// inside function bodies, never at eval time.
import { limitAutoResumeService, classifyLimitNotice } from '../services/limitAutoResumeService.js';
import { engineFallbackService, type EngineFailure, type FailedTurn } from '../services/engineFallbackService.js';
import { isFailureWorthRetrying } from '../services/turnFailureRetry.js';
import { sessionHandoffStore } from '../services/sessionHandoffStore.js';
import { stoppedTurnStore, type StoppedTurnRecord } from '../services/stoppedTurnStore.js';
import type { EngineFallbackEvent } from '@hammoc/shared';
import { preferencesService } from '../services/preferencesService.js';
import { matchAcceptLanguage, resolveHumanLanguage, buildHumanLanguageNote } from '../utils/humanLanguageNote.js';
import { createLogger, getEffectiveLogLevel } from '../utils/logger.js';
import { systemHealthMonitor } from '../utils/systemHealthMonitor.js';
import { markRequestStage, timeSocketEvents } from '../utils/requestTiming.js';
import { claudeTurnConfig, resolveClaudeModelEffort } from '../services/claudeTurnSettings.js';
import { shouldForwardCliProgress, shouldForwardCliPtyMirror } from '../utils/cliEngineUtils.js';
import {
  resolveStopStrategy,
  shouldNotifyComplete,
  shouldRetryResumeAfterError,
  shouldWaitForBackgroundTasks,
  shouldContinueBackgroundWait,
  STOP_REACH_DEADLINE_MS,
} from '../utils/stopStrategy.js';
import { getCliScreen, getCliScreenStall, setCliScreenStall, deleteCliScreen } from '../services/cliScreenCache.js';
import { createScreenStallWatchdog, type ScreenStallWatchdog } from '../services/cliScreenStallWatchdog.js';
import { modelMissingNative1MSupport } from '../utils/bundledBinaryModelSupport.js';
import { buildStreamCallbacks } from './streamCallbacks.js';
import { BackgroundTaskTracker } from '../utils/backgroundTaskTracker.js';
import { classifyTurnOutcome, recordTurnOutcome, getTurnOutcome, turnsEndedSince, type SessionTurnOutcome } from '../utils/sessionTurnLedger.js';
// Story 53.1: the contract-⑥ session-input judgment + shared ownership ledger.
// First product consumption of the runner's ownership module (contract ⑥ wiring
// deferred from Epic 52); Story 53.2 adds the observation seams (ledger
// subscription, checkpoint state notifier, registry-backed display names) —
// still surfaces only, never the runner itself (owner forwarding rides the
// ledger's hooks).
import { sharedSessionOwnershipLedger } from '../services/scriptRunner/sessionOwnership.js';
import { sharedScriptRunnerRegistry } from '../services/scriptRunner/scriptRunnerRegistry.js';
// Story 53.2: ownership-state surface — ledger subscription → project-room
// broadcast, display-name resolution ladder shared with the REST snapshot,
// and the checkpoint state-change notifier feeding the dashboard runner axis.
import { resolveOwnerSurface, sessionOwnerLabel, getSessionRunnerOwner, type RunnerOwnerSurface } from '../services/runnerOwnerSurface.js';
import { cutFlat } from '../services/scriptRunner/policy.js';
import { setCheckpointStateNotifier } from '../services/scriptRunner/checkpointStore.js';
import {
  scriptRunnerHub,
  setRunnerInstanceProgressEmitter,
  setRunnerInstancesChangeEmitter,
  setRunnerInterjectionReleaseListener,
  setRunnerSessionActivityReader,
  setRunnerSessionViewerCounter,
} from '../services/scriptRunnerHubService.js';
// Story 64.2: human confirmation cards — the decisions list gathers the open ones, and
// `decisions:respond` settles them (the only path that answers a card).
import { humanConfirmationLedger } from '../services/humanConfirmationService.js';
// Story 55.1: runner-instance watch machinery (hammoc_runner_wait) — evaluation
// and report assembly live in the service module; this layer only registers the
// chain-push primitive and rides the existing chokepoint/sweep seats.
import { runnerWatchService } from '../services/runnerWatchService.js';
// Story 55.4: runner-instance limit auto-resume rider — transition identification
// and classification live in the service module; this layer only adds its one
// chokepoint line (the runnerWatchService seat's precedent).
import { runnerLimitResumeObserver } from '../services/runnerLimitResumeObserver.js';
import { lastTurnErrorStore } from '../services/lastTurnErrorStore.js';
import { noteSessionSelection, peekSessionSelection, sessionSelectionClearCount, type SessionSelection } from '../utils/sessionSelectionLedger.js';
import { encodeClaudeProjectSlug, projectSlugKey } from '../utils/claudeProjectSlug.js';
import { currentProjectSlug, knownCurrentSlug } from '../utils/legacySlugAliases.js';
import { samePath } from '../utils/pathContainment.js';
import { isRepresentativeResidenceSlug } from '../utils/representativeResidence.js';
import { getRepresentativeSummary } from '../services/representativeSummaryService.js';
import { updateRunnerWatchRegistrantMode } from '../utils/runnerWatchRegistry.js';
import { createMcpCallRecorder } from '../services/observabilityService.js';
import { rateLimitProbeService } from '../services/rateLimitProbeService.js';
import { ptyService } from '../services/ptyService.js';
import { projectService, type UnreadDetail, type ChainFailureRecord, type ResentDraftChange } from '../services/projectService.js';
import { classifyTurnSource, cutErrorSummary } from '../services/representativeNewsService.js';
import { viewerPresence, isPresenceReport } from '../services/viewerPresenceService.js';
import { dashboardService } from '../services/dashboardService.js';
import { fileWatcherService, fileWatchRoom, FILE_WATCH_ROOM_PREFIX } from '../services/fileWatcherService.js';
import { validateProjectPath } from '../middleware/pathGuard.js';
import { summarize, type SummarizeMessage } from '../services/summarizeService.js';
import { parseJSONLFile, parseTaskNotification, transformToHistoryMessages, judgeModelSwitch1M } from '../services/historyParser.js';
import { waitForBackgroundTasksAndFollowUp } from '../utils/backgroundTaskPoller.js';
import { readSessionTailState, type SessionTailState } from '../utils/sessionTailState.js';
import { createCloseTimeKeeper } from '../utils/transcriptCloseTimes.js';
import { resolveLedgerHoldInactivityMs } from '../services/streamHandler.js';
import { buildRawMessageTree, getActiveRawBranch, getDefaultRawBranchSelections, findBranchSelectionsForUuid, repairPostCompactParenting } from '../utils/messageTree.js';
import { sessionBufferManager, sortHistoryMessagesByTimestamp, type FirstLoad, type ReloadTiming } from '../services/sessionBufferManager.js';
import { imageStorageService } from '../services/imageStorageService.js';
import { isSnippetRef, resolveSnippet, listSnippets, SnippetError } from '../utils/snippetResolver.js';
import { ClaudeLoginSession, deleteCredentials, type LoginMethod } from '../services/claudeLoginService.js';
import { CodexLoginSession, codexLogout } from '../services/codexLoginService.js';
import { accountInfoService } from '../services/accountInfoService.js';
import { accountStorageService } from '../services/accountStorageService.js';
import { storedAccountPlan } from '../services/accountPlan.js';
import type { HistoryMessage, RawJSONLMessage, ImageRef, AccountDriftEvent, StreamHistoryPayload, StreamCompleteMessagesPayload, ResultErrorCard, CodexWriterLockInfo, CodexWriterLockHolder, CodexWriterLockResend, ResumeOutcome } from '@hammoc/shared';
import { computeMessagesDiff, MESSAGES_DIFF_AUTH_KEY, HISTORY_WINDOW_AUTH_KEY, cutHistoryWindow, sliceHistoryPrefix } from '@hammoc/shared';
const log = createLogger('websocket');

// Story 66.1: the resume report's closed vocabularies (a Record keeps them in step with the
// shared types at compile time).
const RESUME_OUTCOMES: Record<ResumeOutcome, true> = {
  verified: true, 'verify-timeout': true, 'verify-dropped': true, 'already-down': true, 'login-held': true,
};
const RESUME_TRIGGERS = new Set(['visibilitychange', 'pageshow', 'online']);
const RESUME_TRANSPORTS = new Set(['websocket', 'polling']);
/** A count or a duration (whole milliseconds — a phone may stay hidden for days). */
const isResumeCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
/** A duration field, or null when the step did not happen. */
const isResumeDuration = (v: unknown): v is number | null => v === null || isResumeCount(v);

/**
 * Story 66.1: one INFO line for a screen resume — `resume: outcome=… trigger=… device=…
 * hidden=… verify=… connect=… resync=… attempts=… watchdog=… transport=…` (durations in ms,
 * `-` for a step that did not happen). The device kind is read off the socket's handshake
 * User-Agent, so the live server's lines can be split into phones and PCs. Null when the
 * report is malformed.
 */
function formatResumeReport(report: unknown, userAgent: string | string[] | undefined): string | null {
  if (!report || typeof report !== 'object') return null;
  const r = report as Record<string, unknown>;
  if (typeof r.outcome !== 'string' || !Object.hasOwn(RESUME_OUTCOMES, r.outcome)) return null;
  if (typeof r.trigger !== 'string' || !RESUME_TRIGGERS.has(r.trigger)) return null;
  for (const key of ['hiddenMs', 'verifyMs', 'connectMs', 'resyncMs'] as const) {
    if (!isResumeDuration(r[key])) return null;
  }
  if (!isResumeCount(r.attempts)) return null;
  if (typeof r.watchdog !== 'boolean') return null;
  if (r.transport !== null && (typeof r.transport !== 'string' || !RESUME_TRANSPORTS.has(r.transport))) return null;
  const ua = Array.isArray(userAgent) ? userAgent.join(' ') : userAgent ?? '';
  const device = /Mobi|Android|iPhone|iPad|iPod/i.test(ua) ? 'mobile' : 'pc';
  const ms = (v: unknown) => (v === null ? '-' : String(v));
  return `resume: outcome=${r.outcome} trigger=${r.trigger} device=${device} hidden=${ms(r.hiddenMs)}`
    + ` verify=${ms(r.verifyMs)} connect=${ms(r.connectMs)} resync=${ms(r.resyncMs)}`
    + ` attempts=${r.attempts} watchdog=${r.watchdog ? 'yes' : 'no'} transport=${r.transport ?? '-'}`;
}

// Defense B: models already warned about a stale-binary 1M fallback (warn once per model per process)
const warnedMissing1M = new Set<string>();

// Socket-to-terminal mapping: socket.id → Set of terminalIds (Story 17.1)
const socketTerminals = new Map<string, Set<string>>();

// RU-01.2.1 v2 #35 (owner answer ⓐ): socket.id → the project whose terminal list it last asked
// for. A terminal created or closed in that project re-sends the list to every such socket, so
// a second window showing the project's terminals sees the change at once.
const socketTerminalProjects = new Map<string, string>();

// Story BS-7: one in-flight Claude Code login session per socket (disposable PTY).
const socketLoginSessions = new Map<string, ClaudeLoginSession>();

// Story 41.6: one in-flight Codex device-auth login child per socket (separate from the
// Claude map — the two flows never mix).
const socketCodexLoginSessions = new Map<string, CodexLoginSession>();

// Story 20.1: Session-to-project mapping for dashboard triggers
const sessionProjectMap = new Map<string, string>();

// Story 53.2: one-shot guard for the ownership/checkpoint observation wiring
// (initializeWebSocket runs per test server; the shared ledger must not
// accumulate duplicate listeners).
let ownershipSurfaceWired = false;

// Story 20.1: Per-project debounced dashboard status change broadcaster
const dashboardDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

// Story 40.3: exported so out-of-handler callers (MCP tools, services) can fire the
// same debounced dashboard refresh the websocket handlers fire.
export function triggerDashboardStatusChange(projectSlug: string): void {
  // Story 60.5: before the residence return — the representative's own turn
  // changes the row's in-progress count too.
  notifyRepresentativeSummaryChanged();
  // Story 60.1: the residence is kept out of the dashboard aggregate; the client sums
  // every broadcast row into its totals, so a residence broadcast would leak back in.
  if (isRepresentativeResidenceSlug(projectSlug)) return;
  // RU-09.1.2 verify11 new-A: now, not after the debounce — a full status read in between
  // would otherwise get the counts from before this change.
  dashboardService.invalidate();
  const existing = dashboardDebounceTimers.get(projectSlug);
  if (existing) clearTimeout(existing);

  dashboardDebounceTimers.set(
    projectSlug,
    setTimeout(async () => {
      dashboardDebounceTimers.delete(projectSlug);
      try {
        // RU-09.1.2 v2 #39: what a 1.9.0 screen needs on every row — see dashboardController.
        const status = { ...(await dashboardService.getProjectStatus(projectSlug)), queueStatus: 'idle' as const };
        io.to('dashboard').emit('dashboard:status-change', { projectSlug, status });
      } catch (err) {
        // A project deleted after this broadcast was scheduled (a terminal the deletion
        // closed, a turn it stopped) has nothing to broadcast — the deletion's own
        // project-list broadcast already removed its row. Only real failures are errors.
        if ((err as NodeJS.ErrnoException)?.code === 'PROJECT_NOT_FOUND') {
          log.debug(`Skipped dashboard status broadcast for removed project ${projectSlug}`);
          return;
        }
        log.error(`Failed to broadcast dashboard status for ${projectSlug}:`, err);
      }
    }, 300)
  );
}

// Story 60.5: one global debounced representative-row summary broadcaster.
let representativeSummaryTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Story 60.5: something the representative row counts changed — after the
 * dashboard's 300ms debounce, send the summary to the `dashboard` room (the
 * project list already subscribes to it). Nobody subscribed ⇒ nothing is built.
 */
export function notifyRepresentativeSummaryChanged(): void {
  if (representativeSummaryTimer) clearTimeout(representativeSummaryTimer);
  representativeSummaryTimer = setTimeout(async () => {
    representativeSummaryTimer = null;
    if (!io?.sockets.adapter.rooms.get('dashboard')?.size) return;
    try {
      io.to('dashboard').emit('representative:summary', await getRepresentativeSummary());
    } catch (err) {
      log.error('Failed to broadcast the representative summary:', err);
    }
  }, 300);
}

/**
 * Send a socket the current screen of a PTY session so it can redraw.
 * Called when the session's output slot newly binds to this socket (reconnect
 * rebind via terminal:list) and on explicit reattach requests — the client
 * treats a `replay` payload as "reset, then draw this", so it never duplicates
 * what is already rendered. The socket's live output is held until the snapshot
 * is out (ptyService). No-op when the session has produced nothing yet.
 */
function emitTerminalReplay(socket: Socket, terminalId: string): void {
  ptyService.replayScreen(terminalId, socket.id, (snapshot) => {
    socket.emit('terminal:data', { terminalId, data: snapshot, replay: true });
  });
}

/**
 * Send a socket the project's terminal list, binding to it the output of every session it is not
 * yet subscribed to (and redrawing just those). This is both the answer to `terminal:list` and
 * the update other windows get when a terminal of the project is created or closed (#35).
 */
function sendTerminalList(socket: Socket, projectSlug: string): void {
  const access = checkTerminalAccess(socket, socket.data.language || 'en');
  if (!access.allowed) {
    socket.emit('terminal:list', { projectSlug, terminals: [] });
    return;
  }

  try {
    const sessions = ptyService.getSessionsByProject(projectSlug);
    const socketTerminalSet = socketTerminals.get(socket.id);
    const newlyBound: string[] = [];
    const terminals = sessions.map((s) => {
      ptyService.cancelCleanup(s.terminalId);
      // Only re-register callbacks if not already attached to this socket
      if (!socketTerminalSet?.has(s.terminalId)) {
        ptyService.onData(s.terminalId, socket.id, (output: string) => {
          socket.emit('terminal:data', { terminalId: s.terminalId, data: output });
        });
        ptyService.onExit(s.terminalId, socket.id, (exitCode: number) => {
          socket.emit('terminal:exit', { terminalId: s.terminalId, exitCode });
          socketTerminals.get(socket.id)?.delete(s.terminalId);
          triggerDashboardStatusChange(projectSlug);
        });
        socketTerminalSet?.add(s.terminalId);
        newlyBound.push(s.terminalId);
      }
      return { terminalId: s.terminalId, shell: s.shell };
    });
    socket.emit('terminal:list', { projectSlug, terminals });
    // Redraw only the sessions this response newly bound — their output was
    // flowing into a dead socket (this is the reconnect rebind step) or, for a
    // terminal another window just created, has not reached this socket yet, and
    // their renderers are stale. Sessions already bound to this socket have
    // been receiving output the whole time; re-sending their snapshot would
    // make the client reset live screens, costing scrollback beyond the
    // buffer and any selection. Renderers that need a redraw of an
    // already-bound session request one explicitly via reattach.
    for (const tid of newlyBound) {
      emitTerminalReplay(socket, tid);
    }
  } catch (err) {
    log.error('terminal:list error:', err);
    socket.emit('terminal:list', { projectSlug, terminals: [] });
  }
}

/**
 * A terminal of the project was created or closed by `originSocketId` — re-send the list to the
 * other sockets showing that project's terminals (#35). The origin already knows: it got
 * `terminal:created`, or dropped the closed terminal itself.
 */
function announceTerminalListChange(projectSlug: string, originSocketId: string): void {
  for (const [socketId, slug] of socketTerminalProjects) {
    if (slug !== projectSlug || socketId === originSocketId) continue;
    const other = io?.sockets.sockets.get(socketId);
    if (other) sendTerminalList(other, projectSlug);
  }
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
let unsubscribeSecretVersion: (() => void) | undefined;

// --- ActiveStream: Background streaming with reconnect support ---

type SocketType = Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;

interface PendingPermission {
  resolve: (result: { approved: boolean; response?: string | string[] | Record<string, string | string[]> }) => void;
  interactionType: 'permission' | 'question';
  /** Story 60.3: the tool the card is about (`AskUserQuestion` for a question). */
  toolName: string;
  /** Story 60.3: when the card started waiting (ms). */
  requestedAt: number;
  /** Story 60.4: the `permission:request` payload the card was raised with. */
  request: PermissionRequest;
  /**
   * The input-required notice this card still owes: set when someone was viewing the
   * conversation at the moment it parked (so nothing went out), sent and cleared the first
   * time a screen-report change leaves nobody viewing (SR-A v2 #18 — rejudgeParkedNotices).
   */
  owedNotice?: () => void;
  /**
   * SR-A v2 verify5 신규-A: a card raised on this stream from outside its own callback — an
   * ended turn's follow-up request (raiseOutOfTurnRequest). The card is the engine's, not this
   * turn's, so the turn's end hands it on instead of refusing it (settleStreamTurn).
   */
  outOfTurn?: OutOfTurnCard;
}

/** One out-of-turn card across the streams it is raised on (see raiseOutOfTurnRequest). */
interface OutOfTurnCard {
  /** The stream's turn ended around the card — it is raised again on the next live stream. */
  hostEnded: boolean;
  /** Its input-required notice went out — raising it again does not send a second one. */
  noticed: boolean;
}

interface ActiveStream {
  sessionId: string;
  sockets: Set<SocketType>;
  abortController: AbortController;
  buffer: Array<{ event: string; data: unknown; ts: number }>;
  /** toolCallId → buffer index of its open `tool:input-update` entry; later
   * updates merge into that entry (see createStreamEmit). */
  inputUpdateIndex?: Map<string, number>;
  pendingPermissions: Map<string, PendingPermission>;
  status: 'running' | 'completed' | 'error';
  startedAt: number;
  /** RU-01.2.1 v2 #53: the chain items already waiting when this stream's turn began — they
   * were not queued on its result, so its failure does not stop them (haltChainOnFailure). */
  chainWaitingAtStart?: ReadonlySet<object>;
  chatService?: ChatEngine;
  resumeSessionAt?: string;
  expectedBranchTotal?: number;
  isFork?: boolean;
  /**
   * A web fork's parent conversation id. The fork runs under a provisional key, while the
   * screens that started it keep reporting the parent id until they learn the fork's — the
   * rekey moves those reports to the fork (SR-A v2 #21).
   */
  forkParentId?: string;
  /**
   * The turn end could not re-read the transcript (no project, or the read failed — an
   * unreadable Codex rollout store), so the session buffer holds the only copy of this turn's
   * output. cleanupStream then keeps the buffer even with nobody viewing (SR-A v2 #7).
   */
  bufferUnconfirmed?: boolean;
  /** A script-runner turn: its permission mode is the runner's (clamped to
   * the instance ceiling at turn start), so a viewer's mode change never
   * reaches the live engine — it is kept for the user's next message. */
  runnerTurn?: boolean;
  /** RU-05.3 v2 #2: this turn runs at a mode nobody picked in this conversation — the
   * ceiling of the conversation whose tool call opened it (hammoc_session_send /
   * edit_branch into an existing conversation) or queued it (a machine chain item, which
   * carries that ceiling as its permissionCap). Its turn end never writes the mode into
   * this conversation's permission memory; a person's pick meanwhile is written by the
   * selector change itself. */
  foreignPermissionMode?: boolean;
  /** RU-01.2.1 v2 verify36 #51: a person's selector pick this turn's engine refused (an SDK
   * engine not launched for Bypass cannot switch to it). The pick is the conversation's mode —
   * synced, remembered, broadcast — and the next turn's fresh engine takes it; this turn keeps
   * running on the engine's mode. Surfaced and recorded at turn end in place of the engine's
   * mode (claudePermissionModeOf); the Hammoc-tool ceiling still reads the engine. */
  deferredPermissionMode?: PermissionMode;
  /** A drained runner-turn snippet tail (InternalChainItem.runnerSettings): no runner
   * turn, but its permission mode and Codex axes are the run's, so its turn end
   * writes neither into this conversation's settings (RU-01.2.1 v2 verify6). */
  runnerSettings?: boolean;
  /** BS-46: tool calls (and permission prompts) this turn made so far — reset at
   * each turn start. A failed turn that already used a tool is never resent to
   * the other engine (the message may already have acted). */
  turnToolCalls?: number;
  /** BS-46: this turn is an engine-fallback resend — its own failure goes nowhere
   * further (both engines failed). */
  fallbackResend?: boolean;
  /** RU-01.2.1 v2 verify45 신규-A: the messages a person steered into this turn that its
   * engine accepted, in the order sent (`id` = the id the engine planted) — reset at each
   * turn start. A failed turn hands them to the other engine after its own message: they
   * are the person's too and got no answer here. A Codex question's answer is not one —
   * it answered the failed engine's question. */
  turnPersonSteers?: Array<{ id?: string; content: string }>;
  /** BS-46: a person sent this turn's message — from a client (chat:send) or by
   * queueing it (a chain item marked `byPerson`). Only such a turn is handed to the
   * other engine when it fails: a turn a tool, a schedule, a runner or a report
   * started carries someone else's message under the permission they were given,
   * and the conversation that queued it waits for the answer here. */
  personTurn?: boolean;
  /** RU-08 v2 #19: the client's own chat:send payload — kept so a send a Codex
   * writer lock refused can go out again as it was (attachments included). Only
   * the chat:send path sets it; chain, runner and tool turns have their own retries. */
  resendPayload?: Parameters<ClientToServerEvents['chat:send']>[0];
  /** BS-46: the engine fallback's answer for this failed turn — true when its
   * message went to the other engine. The chain drain waits for it before retrying
   * the item: a message that went there must not run here again. */
  fallbackOutcome?: Promise<boolean>;
  /** The conversation the fallback moved this turn's message to — set before
   * fallbackOutcome resolves true. A spawn that failed before its id hands it to
   * its caller (SR-B v2 #12). */
  fallbackMovedTo?: string;
  /** What the engine fallback decided for this failed turn — the chain drain's one error
   * notice for its item carries it, as a person's turn notice does (RU-01.2.1 v2 #40). */
  fallbackDecision?: EngineFallbackEvent;
  /** The turn's final result was the engine's error RESULT (Claude SDK: a limit, a 529,
   * a billing error — no throw). The chain drain reads it: such an item failed like a
   * thrown one, it was not sent (SR-B v2 #3). A person's stop is not one: its interrupt
   * error result leaves this unset. The turn-end record reads it too: such a turn
   * failed, whichever path ran it (RU-01.2.1 verify26 신규-B). */
  endedInErrorResult?: boolean;
  /** That error result was the engine refusing to start (RU-01.2.1 v2 #45) — the
   * turn-end record names it, so a runner's first-turn leg fails with the engine's
   * words instead of polling a transcript the engine never wrote. */
  startupFailure?: { reason: string; message: string };
  /** How this turn failed, as its turn end classified it — recorded for every failed turn,
   * whether or not the engine fallback may move it. The chain drain reads it: a failure a
   * resend meets again is not retried (RU-01.2.1 v2 #49). */
  turnFailure?: EngineFailure;
  /** handleChatSend refused this turn before it started (nothing reached the conversation) —
   * the same checks refuse a resend right away, so the chain drain does not retry it (#49). */
  refusedBeforeTurn?: boolean;
  /** Story 59.2 (AC6): a person's steer reached this runner turn's engine —
   * from then until the turn ends the MCP turn-owner checks (spawn, runner
   * wait, project ask) read the turn as that person's. `runnerTurn` itself
   * is untouched: every other runner-turn rule stays. */
  interjectedTurn?: boolean;
  /** Deferred usage data — included in stream:complete-messages after JSONL flush */
  deferredUsage?: ChatUsage;
  /** Which conversation engine this stream is running on (resolved at chat:send time). */
  engineMode?: 'sdk' | 'cli';
  /**
   * Epic 41 (Story 41.3): which AI engine provider this stream runs on
   * (birth-fixed session identity axis). NEVER overload `engineMode` for this —
   * the two axes are orthogonal (provider = claude|codex identity, engineMode =
   * Claude-only transmission). Absent ⇒ 'claude'.
   */
  provider?: EngineProvider;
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
  /**
   * The newest user message of this turn, as the chat shows it: the turn's own message
   * (handleChatSend), replaced by each one handed in mid-turn — an accepted steer, a Codex
   * question's answer (createStreamEmit, `user:steered`). The completion notice quotes it
   * above the answer, so the notice says which message the answer is for.
   */
  lastUserMessage?: string;
  backgroundTracker?: import('../utils/backgroundTaskTracker.js').BackgroundTaskTracker;
  /**
   * Story 47.3 (AC3): this turn's RESOLVED ledger-hold watchdog in ms (the
   * `backgroundWatchdogMinutes` preference, clamped). Computed inside
   * handleChatSend, where the preferences are; the post-turn background wait
   * happens in the three callers OUTSIDE that function, so the value is carried
   * here rather than recomputed. Recomputing — or writing a second literal —
   * would rebuild the very drift AC3 removes. Absent ⇒ the poller's imported
   * default applies.
   */
  backgroundWatchdogMs?: number;
  /** Stream callbacks kept for the post-turn background wait — the poller
   *  re-broadcasts auto-resume follow-up records through them live. */
  streamCallbacks?: import('@hammoc/shared').StreamCallbacks;
  /** Executed Codex settings for live viewers and late joins. */
  codexSettings?: CodexSessionSettings;
  /**
   * This turn's EXPLICIT Claude model / effort pick, held from send acceptance. The
   * selection ledger only gets it at session init, so a join landing before that read the
   * older record pick back as the conversation's choice (RU-03.2.1 v2 verify6
   * 신규-진행중모델). Rides the stream object, so a rekey (new conversation, fork) carries it.
   */
  claudeSelection?: SessionSelection;
  /**
   * The socket whose chat:send opened this turn — the one input box a refusal before the
   * turn starts hands the text back to (RU-01.2.1 v2 verify2 #34). Absent on headless
   * turns (chain drain, MCP, runner, schedule): no input box sent them.
   */
  senderSocket?: SocketType;
  /**
   * Story 38.3: set when the user pressed Stop and this SDK turn was ended via a
   * turn-only `interrupt()` (not a hard abort). The interrupted turn surfaces as an
   * `error_during_execution` result; this flag tells handleChatSend to treat that as
   * an intended stop — suppress the error card, skip resume-retry, and don't wait on
   * background tasks — mirroring how a `user-abort` signal is suppressed today.
   */
  userInterrupted?: boolean;
  /** RU-08 v2 verify43: this stopped turn is already in the stopped-turn store (rememberStoppedTurn). */
  stoppedTurnRemembered?: boolean;
  /**
   * RU-08 v2 #47 (owner answer Q70 ⓑ): the socket whose request made this a person's stop
   * (Stop, a queued item's removal / clear, a refused approval) — the first one. Unset when
   * the stop came from no socket (MCP, runner, harness). The turn end sends that socket the
   * list without the turn's stop card (emitCompleteMessages).
   */
  stopRequestedBy?: string;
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
  /**
   * RU-02 v2 verify11 신규-A: the server is going down (a shutdown signal, the in-app restart
   * or update) and is closing every resident engine — this turn's included. Its result-less
   * end is that close, not an engine death: no error, no error notice, no engine fallback,
   * no queue retry. Set by shutdownEngineResidency before the close.
   */
  serverClosing?: boolean;
  /**
   * Story 47.2 (AC2): the one-shot reach deadline armed when this turn's stop was routed
   * to `interrupt()`. If the turn is STILL running when it expires, the stop is promoted
   * to a hard stop (abort + resident eviction). Cleared at turn end — and that clear is
   * itself the evidence that the interrupt reached in time (see
   * {@link settleStopReachTimer}). Per-turn by construction: a new send builds a new
   * ActiveStream object, per-turn hygiene.
   */
  stopReachTimer?: NodeJS.Timeout;
  /**
   * Story 40.5: the DETACHED MCP token minted for a FORK send (handleChatSend's
   * forkSession branch). Carried here so rekeyStream's isFork branch can rebind it to
   * the SDK-assigned fork id at init — making the fork's first turn resolve
   * session-scoped tools to the fork session, not the parent. Absent on non-forks.
   */
  hammocMcpToken?: string;
  /**
   * BS-38: the Codex approval × sandbox policies this turn was sent with (codex
   * streams only). Read by getSessionPermissionMode to derive the child-permission
   * cap — the Claude permission-mode value a codex engine stores is inert.
   */
  codexApprovalPolicy?: CodexApprovalPolicy;
  codexSandboxPolicy?: CodexSandboxPolicy;
  /**
   * Story 53.1: this stream's lifetime as an in-flight turn on the shared
   * session-ownership ledger (contract ⑥ turn observation). Created lazily by
   * {@link noteStreamTurn} once the stream is (or becomes) keyed by a REAL
   * session id; `notedIds` guards duplicate registration across rekeys, and
   * `resolve` settles every registration at the stream-cleanup choke points
   * (resolving twice is a harmless no-op).
   */
  turnObservation?: { promise: Promise<void>; resolve: () => void; notedIds: Set<string> };
  /**
   * 2026-10 unattended-mode change: a RUNNER-driven stream registers these
   * so a parked human-input wait (tool approval / AskUserQuestion / plan
   * approval) reaches the script runner's host — which registers the request
   * with the ownership hooks (contract ③'s approval-response exception) and
   * stops its turn-timeout clock while the wait is open. Set by the product
   * engine adapter (resume leg directly, spawn leg via spawnSessionTurn);
   * absent on ordinary chat streams — zero-cost no-op.
   */
  onPermissionPark?: (requestId: string) => void;
  onPermissionSettle?: (requestId: string) => void;
  /**
   * SR-A v2 verify5 신규-A: a chat turn's inactivity timer re-arm (handleChatSend). The turn's
   * own approval callback re-arms it when its card settles; a card raised here from outside
   * that callback (raiseOutOfTurnRequest) calls this instead — without it the timer it held
   * stayed off for the rest of the turn. Absent on streams with no such timer.
   */
  resumeInactivityTimer?: (source: string) => void;
  /**
   * Story 58.2: an UNATTENDED runner stream (a hammoc_project_ask instance).
   * Both approval callbacks end with an auto-deny exactly where they would
   * otherwise park — no permission:request, no notification, no pending
   * entry, no onPermissionPark. Absent on every other stream.
   */
  unattended?: boolean;
  /**
   * A turn of a script run that has a run level: the run never waits for a tool
   * approval, so an approval request is denied where it would park. Questions still
   * park — a decision is not an approval. Absent on every other stream.
   */
  denyApprovals?: boolean;
  /**
   * Story 64.2: the prompt schedule fired this turn (a booked prompt, or the usage-limit
   * auto-resume of a conversation) — nobody sent it from a screen, so a Hammoc tool call it
   * makes has no person to raise a confirmation card for. Absent on every other stream.
   */
  scheduledTurn?: boolean;
  /** The firing's prompt head and booked time, for this turn's complete / error notice
   * (RU-13.3 v2 #24 — notification matrix N-14). Set with scheduledTurn by a prompt
   * schedule's firing; absent for the limit auto-resume and every other stream. */
  scheduleNotice?: ScheduledTurnNotice;
  /** An error notice held until the engine fallback decides where this person's failed
   * turn goes, so it can say so (RU-13.3 v2 #25 — N-17). routeFailedTurn takes it; the
   * turn's end sends one nothing took. A chain drain attempt's is the drain's to settle
   * (RU-01.2.1 v2 #40 — see noticeChainItemFailed). */
  pendingErrorNotice?: { message: string; ctx: ConversationNoticeContext };
  /**
   * The chain item whose drain turn this stream is (set by scheduleChainDrain). A
   * queue-panel remove / clear stops only that item's own turn — an item marked
   * 'sending' can sit in the drain's interjection-record wait while a person's own
   * turn runs on the session, and that turn is not the item's. Absent elsewhere.
   */
  chainItemId?: string;
  /**
   * SR-A v2 #2 (owner decision 2026-11-02): a stream opened for the approval / question
   * requests a resident engine raised after its turn's stream was gone (see
   * raiseOutOfTurnRequest) — `inFlight` counts the requests routed to it, and the stream
   * ends once the last one is settled. Absent on every other stream.
   */
  followUpCards?: { inFlight: number };
  /**
   * RU-01.2.1 v2 #57 (owner answer Q76 ⓐ): this follow-up stream also shows a stopped turn's
   * detached follow-up (watchStoppedTurnFollowUp) — the watch, not its last card, ends it.
   */
  followUpWatch?: boolean;
}

/** Story 58.2: the deny an unattended stream answers instead of parking. */
export const UNATTENDED_DENY_MESSAGE =
  'This session is unattended (a cross-project query) — approval and question requests are denied automatically. Continue without it and answer from what you can read.';

/**
 * RU-14.3 v2 #10: the engine tools an unattended stream's engine is created without. The
 * query session's read-only promise used to rest on the engine's plan mode alone, and plan
 * lets a Bash command the user/project settings allow (`Bash(git commit:*)`, …) run with no
 * approval callback — in the session and in its sub-agents — where the unattended deny never
 * sees it (sdk-upstream-issues §39). Without the shell tools the model is never offered
 * them; a sub-agent's tool list loses them too, and Monitor leaves with Bash. PowerShell is
 * the same shell path on a server whose environment enables it. Read / Glob / Grep stay.
 * Both legs use this list: the chat turn function (a spawned first turn) and the runner's
 * resume leg.
 */
export const UNATTENDED_DISALLOWED_TOOLS: readonly string[] = ['Bash', 'PowerShell'];

/** The deny a run-level turn answers instead of waiting for an approval. */
export const RUN_LEVEL_DENY_MESSAGE =
  'This turn belongs to a script run that does not wait for approvals, and its permission level did not allow this action — it was denied automatically. Continue without it.';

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
// The snapshot also carries the SILENCE CAP the registry bounds an unsettled
// transcript tail with (Story BS-20). It is the background wait's own budget —
// `backgroundWatchdogMinutes`, through the same resolver every poller call site uses —
// so a user who raises the watchdog raises both. A literal here instead would recycle
// engines at 30 minutes while their poller waits four hours, killing exactly the live
// generations the tail axis exists to protect.
let residencyConfig: ResidencyPolicyConfig = normalizeResidencyConfig({
  idleTimeoutMs: DEFAULT_PREFERENCES.sdkIdleTimeoutMs,
  maxEngines: DEFAULT_PREFERENCES.sdkMaxResidentEngines,
  silenceCapMs: resolveLedgerHoldInactivityMs(DEFAULT_PREFERENCES.backgroundWatchdogMinutes),
});
function refreshResidencyConfig(prefs: UserPreferences): void {
  residencyConfig = normalizeResidencyConfig({
    idleTimeoutMs: prefs.sdkIdleTimeoutMs ?? DEFAULT_PREFERENCES.sdkIdleTimeoutMs,
    maxEngines: prefs.sdkMaxResidentEngines ?? DEFAULT_PREFERENCES.sdkMaxResidentEngines,
    silenceCapMs: resolveLedgerHoldInactivityMs(prefs.backgroundWatchdogMinutes),
  });
  refreshChainCap(prefs);
}

// Prompt-chain item cap snapshot (same pattern as residencyConfig above):
// `pushChainItems` must stay FULLY SYNCHRONOUS (its check-and-push atomicity
// invariant), so it cannot await a preferences read. The snapshot is refreshed
// at bootstrap, on every chat send (via refreshResidencyConfig), on every web
// `chain:add` (which reads preferences fresh anyway), and by the settings save
// itself (`applyPreferencesPatch` when the patch carries `chainMaxItems`) — so a
// settings change applies at once, even when the next chain interaction is an
// MCP push, a schedule fire or a runner report rather than a chat send.
let chainMaxItemsSnapshot = resolveChainMaxItems(DEFAULT_PREFERENCES);
export function refreshChainCap(prefs: Pick<UserPreferences, 'chainMaxItems'>): void {
  chainMaxItemsSnapshot = resolveChainMaxItems(prefs);
}
/**
 * Effective chain cap for the web `chain:add` path: fresh preferences when
 * readable (also refreshing the snapshot for the sync MCP path), last-known
 * snapshot otherwise — a transient preferences read failure must never make
 * the cap judgment throw.
 */
async function readChainMaxItems(): Promise<number> {
  try {
    refreshChainCap(await preferencesService.getEffectivePreferences());
  } catch {
    // keep the last-known snapshot
  }
  return chainMaxItemsSnapshot;
}

/**
 * Ground-truth "resident engine is still producing" probe for the switch guard / recycle
 * / idle sweep / LRU: what the RECORDS at the tail of the session transcript say, or null
 * when the file is absent or unreadable. A detached background-task follow-up (auto-resume
 * with no attached 'running' stream) is invisible to activeStreams but still writes JSONL,
 * so this is what tells a genuinely-settled engine from one mid-generation (production
 * 2026-07-13: a resident engine idle-swept 17s after its last tool result while a detached
 * follow-up kept generating). Null → no protection, so a settled or file-less session still
 * reaps on schedule.
 *
 * No try/catch of its own, and that rests on a property of the reader rather than on an
 * audit of it: every record it reads is guarded, so an unreadable file, an unreadable
 * window and an unreadable record shape all resolve to null or to a skipped line instead
 * of an exception. `getSessionFilePath` is a path join. The margin matters at this seam —
 * `liveCount` is reached from an async Express handler that forwards no rejection, so a
 * throw here would cost the account-switch request its response rather than merely
 * producing a wrong count.
 */
function residentSessionTailState(projectSlug: string, sessionId: string): Promise<SessionTailState | null> {
  return readSessionTailState(sessionService.getSessionFilePath(projectSlug, sessionId));
}
// The third arg lets the idle sweep / LRU eviction see which sessions have a turn
// in progress (status === 'running') and skip them: a mid-flight turn is alive even
// when its activity clock is stale (the clock ticks only at turn start), so without
// this guard a turn outliving the idle timeout — a slow tool run, or an
// AskUserQuestion awaiting the user — would be evicted while streaming and killed.
// A PARKED human-input wait (permission approval / plan approval / AskUserQuestion —
// stream.pendingPermissions) counts as alive on the same axis, independent of turn
// status: waiting on a human is by-design indefinite ("respond when you can"), it
// writes nothing to the transcript so the tail axis cannot see it, and evicting the
// engine aborts the SDK's parked canUseTool promise ("Tool permission request
// failed: AbortError" — how the 2026-08-27 idle sweep killed a plan approval).
// Defense-in-depth only: a park should always live inside a running turn (the
// status check already protects it) — the 2026-08-27 park did not because an
// early-turn-end bug closed the turn AND removed the stream first, which this
// lookup cannot see either; THAT is fixed at the root in streamHandler
// (emitTaskNotification: gate 2 resolves from the injected form only). This
// clause covers a park during turn-end teardown and any future non-running path.
// The fourth arg is the GROUND-TRUTH axis for the case the 'running' check misses: a
// background-task auto-resume follow-up generates on the resident engine with NO
// attached stream (the engine subprocess appends JSONL directly), so its transcript
// records are the only signal it is still working. Without it such a session looks idle
// (stale clock + no running stream) and gets reclaimed mid-generation (production
// 2026-07-13).
// The fifth arg is the VIEWER axis: a session some browser has open (a socket in its
// session room — joined on session:join, left on session:leave / disconnect) is never
// idle, so the idle timeout only starts counting once the last viewer has left. Read
// through the socket.io adapter lazily because `io` is assigned at setup time.
const engineResidency = new EngineResidencyRegistry(
  () => residencyConfig,
  undefined,
  (sessionId) => {
    const stream = activeStreams.get(sessionId);
    if (!stream) return false;
    return stream.status === 'running' || stream.pendingPermissions.size > 0;
  },
  residentSessionTailState,
  (sessionId) => (io?.sockets.adapter.rooms.get(`session:${sessionId}`)?.size ?? 0) > 0,
);
// RU-02 v2 verify9 #10: a resident engine's close keeps its transcript's times when all it wrote
// was its untimestamped exit housekeeping — the same records/housekeeping rule as the completion
// watch (lastTranscriptActivityMs), applied at the writer so every mtime reader agrees.
engineResidency.setCloseTimeKeeper(createCloseTimeKeeper({
  transcriptPath: (projectSlug, sessionId) => sessionService.getSessionFilePath(projectSlug, sessionId),
}));

/**
 * Server shutdown hook: stop the idle sweep and close every resident SDK engine
 * (clean control-channel teardown). Idempotent; safe if residency never started.
 */
export async function shutdownEngineResidency(): Promise<void> {
  // RU-02 v2 verify11 신규-A: the close ends a turn still generating without a result.
  // Marked first, so its turn end reads as the server's close, not as the engine dying.
  for (const stream of activeStreams.values()) stream.serverClosing = true;
  await engineResidency.stop();
}

/**
 * RU-09.1.1 v2 #54: what runs after every resident engine closes (the relocation service — an
 * engine bound to a folder a move took away writes its last lines to the old place).
 */
export function followResidentEngineCloses(follow: (projectSlug: string, sessionId: string) => Promise<void>): void {
  engineResidency.setCloseFollower(follow);
}

/**
 * Evict + close the resident SDK engine for `sessionId`, if any (idempotent,
 * no-op on a miss). For OUT-OF-BAND writers on a session's JSONL — a headless
 * executor (runner product engine) resuming a session, or session deletion. A parked resident engine
 * keeps the conversation in PROCESS MEMORY; letting another engine append turns
 * to the same JSONL would fork the on-disk history from what the resident
 * engine believes, so the writer must evict first (the next chat send then
 * resumes fresh from JSONL and sees the appended turns).
 */
export async function evictResidentEngine(sessionId: string, opts?: { afterGeneration?: AbortSignal }): Promise<void> {
  // A writer that has claimed the session's stream waits out a detached follow-up the engine
  // is still producing instead of killing it (SR-A v2 #3 — see removeWhenSettled). The signal
  // ends the wait; the caller checks it afterwards. A card that follow-up raised parks on the
  // claimed stream (raiseOutOfTurnRequest) and holds the wait until a person answers it.
  if (opts?.afterGeneration) {
    await engineResidency.removeWhenSettled(sessionId, opts.afterGeneration, undefined,
      () => (activeStreams.get(sessionId)?.pendingPermissions.size ?? 0) > 0);
    return;
  }
  await engineResidency.remove(sessionId);
}

/**
 * Story 49.4 (AC6b): tear down every IDLE resident engine before an in-place restore.
 *
 * An idle engine writes nothing, but its in-memory conversation context describes the
 * transcript as it was BEFORE the restore rewrote the disk — letting it live on would have
 * a later turn append to a file that no longer matches what the engine believes. Reuses the
 * credential-change recycle verbatim (enumerate + evict is the registry's job, not a new
 * mechanism): sessions that are actually mid-generation are skipped and reported, and the
 * restore runner treats a non-empty skip list as "active sessions" and refuses to start.
 */
export async function evictIdleResidentEnginesForRestore(): Promise<{ recycled: string[]; skipped: string[] }> {
  return engineResidency.recycleIdle('restore');
}

/**
 * The on-disk credential as it stood when a credential change was last applied to the resident
 * engines — `undefined` until the first look (SR-A v2 #11). The drift tick compares against it
 * to notice a change made OUTSIDE this server's switch / login / logout paths (a terminal
 * `claude /login`); those paths record it themselves through the recycle below, so the tick does
 * not apply the same change twice. `owner` is the ledger's verdict; `identity` / `fingerprint`
 * are the CLI's login identity cache and the live token — what still tells an outside login
 * apart when its new token is one no ledger slot holds and the ledger cannot name the owner.
 */
interface AppliedCredential { owner: string | null; identity: string | null; fingerprint: string | null }
let lastAppliedCredential: AppliedCredential | undefined;

/**
 * The account that owns the live credential, as far as the ledger can tell: the owner a drift
 * check identified but could not persist, else the active pointer (which the integrity check
 * re-points at the live credential's owner whenever it can name one).
 */
async function currentCredentialOwner(): Promise<string | null> {
  return accountStorageService.getLastDriftConclusion()?.actualKey ?? await accountStorageService.getActiveKey();
}

async function currentCredential(): Promise<AppliedCredential> {
  const [owner, live] = await Promise.all([currentCredentialOwner(), accountStorageService.getLiveCredentialSignature()]);
  return { owner, ...live };
}

/**
 * Recycle resident engines after the on-disk OAuth credential changed owner — an account switch,
 * an in-app login or logout, or an outside change the drift tick noticed (SR-A v2 #5·#11).
 * A resident engine authenticated as the previous account keeps that account's token in process
 * memory and only consults the credential file when the token needs renewing — so without this,
 * the change does not reach any already-open session, and hours later that engine renews against
 * whatever credential is on disk by then. Sessions mid-turn are left running and reported back:
 * killing a live turn to apply a credential change would lose work. They stay marked, so no later
 * turn reuses them and the idle sweep closes them once they settle (SR-A v2 #4).
 */
export async function recycleResidentEnginesForCredentialChange(): Promise<{ recycled: string[]; skipped: string[] }> {
  engineResidency.markCredentialChanged();
  try {
    lastAppliedCredential = await currentCredential();
  } catch {
    /* ledger unreadable — the next drift tick re-reads it */
  }
  const { recycled, skipped } = await engineResidency.recycleIdle('credential-change');
  return { recycled, skipped: [...skipped, ...unregisteredClaudeTurns()] };
}

/**
 * ISSUE-192 — "reload MCP" for one conversation: attach to its running engine the MCP servers the
 * settings configure now (added since the engine started) and reconnect the ones that failed or
 * needed a login, without restarting it — so a turn in progress keeps going and may even use the
 * new tools before it ends. The engine is the one carrying the conversation's turn now, else its
 * resident one. An engine that starts afresh every turn (Codex, the CLI engine) has nothing to
 * reload: its next turn reads the settings.
 */
export async function reloadSessionMcpServers(sessionId: string): Promise<SessionMcpReloadResponse> {
  const engine = activeStreams.get(sessionId)?.chatService ?? engineResidency.peek(sessionId);
  if (!engine) return { outcome: 'no-engine' };
  if (typeof engine.reloadMcpServers !== 'function') return { outcome: 'per-turn' };
  const workingDirectory = engine.getWorkingDirectory?.();
  if (!workingDirectory) return { outcome: 'no-engine' };
  const result = await engine.reloadMcpServers(await readConfiguredMcpServers(workingDirectory));
  return result ?? { outcome: 'no-engine' };
}

/**
 * ISSUE-192 — "restart engine" for one conversation, for what an engine reads only at its start
 * besides MCP (plugins, hooks, `CLAUDE.md`): its resident engine is closed now, or — while busy —
 * as soon as it settles, and the next message continues the conversation on a new engine
 * (engineResidency.requestRestart).
 */
export async function restartSessionEngine(sessionId: string): Promise<SessionEngineRestartResponse> {
  const outcome = await engineResidency.requestRestart(sessionId);
  log.info(`[RESIDENCY] restart asked for ${sessionId}'s engine — ${outcome}`);
  return { outcome: outcome === 'none' ? 'no-engine' : outcome };
}

/**
 * Sessions whose live Claude turn runs on an engine the residency registry does not hold — the
 * runner's resume leg drives a one-shot engine of its own (SR-A v2 #15). No recycle can reach
 * one, and it holds the credential it read at spawn exactly like a busy resident engine does, so
 * the switch guard and the "left running" report count it with those. Codex turns are not
 * counted: the Claude credential is not theirs.
 */
function unregisteredClaudeTurns(): string[] {
  const seen = new Set<ChatEngine>();
  const sessions: string[] = [];
  for (const [sessionId, stream] of activeStreams) {
    const engine = stream.chatService;
    if (!engine || (stream.provider ?? 'claude') !== 'claude') continue;
    if (stream.status !== 'running' && stream.pendingPermissions.size === 0) continue;
    if (engineResidency.peek(sessionId) === engine || seen.has(engine)) continue;
    seen.add(engine);
    sessions.push(sessionId);
  }
  return sessions;
}

/**
 * The drift tick's half of SR-A v2 #11: a credential change nobody in this server applied. Two
 * signals, either one enough:
 * - the ledger moved — the integrity check the tick (or any list read) just ran re-points it at
 *   the live credential's owner whenever local evidence can name one (a stored token planted
 *   back, e.g. by another Hammoc on the same home);
 * - the CLI's login identity AND the live token both changed — a login. A terminal
 *   `claude /login` lands here: its token is new to every slot, so the ledger cannot follow it.
 *   Neither alone is a login: a token renewal keeps the identity, and the identity cache moves
 *   under the same token too (see below). The CLI writes a login's credential before its
 *   identity, so a tick between the two sees only the token change and waits for the identity.
 * The first look only records. Total — a failure here must not stop the usage poll.
 */
async function applyOutsideCredentialOwnerChange(): Promise<void> {
  try {
    const now = await currentCredential();
    const last = lastAppliedCredential;
    if (last === undefined) {
      lastAppliedCredential = now;
      return;
    }
    const ledgerMoved = now.owner !== last.owner;
    const loggedIn = now.identity !== last.identity && now.fingerprint !== last.fingerprint;
    if (!ledgerMoved && !loggedIn) {
      // The identity moved under the same token: the CLI re-deriving a cache a switch dropped, an
      // in-app login's identity landing after its capture, a CLI child that outlived a switch
      // flushing the previous identity (accountInfoService re-asserts it). Not a credential
      // change — learned, so a later token change is compared against the identity it came with.
      if (now.identity !== last.identity && now.fingerprint === last.fingerprint) {
        lastAppliedCredential = { ...last, identity: now.identity };
      }
      return;
    }
    log.info(`credential changed outside a switch/login (owner ${last.owner ?? 'none'} → ${now.owner ?? 'none'}, fp ${last.fingerprint ?? 'none'} → ${now.fingerprint ?? 'none'}) — recycling resident engines`);
    const { recycled, skipped } = await recycleResidentEnginesForCredentialChange();
    if (recycled.length || skipped.length) {
      log.info(`outside credential change: recycled ${recycled.length} resident engine(s); left ${skipped.length} mid-turn`);
    }
  } catch (err) {
    log.warn(`outside credential change check failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * How many resident engines a credential change would tear down, and how many of those the
 * recycle above would have to LEAVE RUNNING (Story BS-18 AC9). Counting only — the switch guard
 * asks before doing anything, and the recycle re-counts at execution time.
 */
export async function countResidentEnginesForCredentialChange(): Promise<{ total: number; busy: number }> {
  const { total, busy } = await engineResidency.liveCount();
  // Engines outside the registry that are mid-turn — busy by definition (SR-A v2 #15).
  const unregistered = unregisteredClaudeTurns().length;
  return { total: total + unregistered, busy: busy + unregistered };
}

/**
 * The last drift conclusion actually BROADCAST — a different value from the storage service's
 * "currently true conclusion", and the reason this lives here (Story BS-18 AC13d).
 *
 * Five paths update the stored conclusion (list read, this tick, the repair endpoint, startup,
 * and the list re-read a switch performs) but only this one emits. A tick comparing the stored
 * value against its own previous state would therefore miss every transition the other four
 * produce — and the list read is triggered on every tab by the switch broadcast, i.e. exactly
 * when drift is born. Holding "what did we last announce?" in the emitting layer closes that,
 * and keeps the storage service unaware that sockets exist.
 */
let lastBroadcastDrift: AccountDriftEvent | null = null;

/** Value equality, payload included — see {@link runAccountDriftTick} for why identity is not enough. */
function sameDrift(a: AccountDriftEvent | null, b: AccountDriftEvent | null): boolean {
  if (a === null || b === null) return a === b;
  return a.actualKey === b.actualKey
    && a.actualEmail === b.actualEmail
    && a.ledgerKey === b.ledgerKey
    && a.ledgerEmail === b.ledgerEmail;
}

/**
 * TEST DETERMINISM ONLY — never call this from a production path. This module is
 * process-global, so a value announced by one test case would otherwise decide whether the
 * next one is allowed to announce anything.
 */
export function resetAccountDriftBroadcastState(): void {
  lastBroadcastDrift = null;
  lastAppliedCredential = undefined;
}

/**
 * One periodic drift check + conditional broadcast (Story BS-18 AC13).
 *
 * Rides the existing usage poll tick — no timer of its own — and runs the check NON-BLOCKING:
 * a background timer queueing behind a switch's ledger lock would hold up the usage broadcast
 * with it. Losing a contended tick costs at most one interval.
 *
 * What is compared: the STORED conclusion against what was last announced. Not the value this
 * tick's own check returned — that check can come back `pending` (contended ledger, or an owner
 * no local evidence can name after a token rotation) while the stored conclusion is still
 * perfectly true and still unannounced. Comparing the return value would silence those ticks,
 * and in the rotated-token case silence them indefinitely. `pending` blocks the stored value
 * from being UPDATED; it does not block a broadcast.
 *
 * And the comparison is by VALUE, payload included. "Drift → drift with a different account" is
 * a real transition: the ledger file being unwritable is what raises the banner in the first
 * place, and that says nothing about the credential file, which other writers keep moving. A
 * kind-only comparison would leave every other tab naming the wrong account indefinitely.
 *
 * Total by construction: a check that throws must not kill the usage poller it rides on.
 */
export async function runAccountDriftTick(): Promise<void> {
  let checked = true;
  try {
    await accountStorageService.verifyStoreIntegrity({ allowNetwork: false, wait: false });
  } catch {
    checked = false;
  }
  announceAccountDrift(checked);
  // After the announcement: a recycle awaits engine closes, and the banner must not wait on it.
  await applyOutsideCredentialOwnerChange();
}

/** The broadcast half of {@link runAccountDriftTick} — skipped when the check itself threw. Total. */
function announceAccountDrift(checked: boolean): void {
  if (!checked) return;
  try {
    const current = accountStorageService.getLastDriftConclusion();
    if (sameDrift(current, lastBroadcastDrift)) return;
    // Resolution travels on the same channel as detection: "no event" cannot mean "resolved" to
    // a tab already showing the banner, so `null` is the explicit all-clear.
    getIO().emit('account:drift', current);
    // Recorded AFTER the announcement, never before. Booking a conclusion that was never emitted
    // would make `sameDrift` suppress every later tick until the value changed again — the
    // swallowed transition this whole three-value design exists to prevent. Unreachable today
    // (`io` is assigned once and never nulled), but any future change that makes emission
    // fallible — a serialization guard, a transport wrapper, a teardown that clears `io` — would
    // otherwise arm it silently. With this order a failed emit simply leaves the transition
    // unannounced and the next tick retries it.
    lastBroadcastDrift = current;
  } catch {
    /* io not initialized, or the check failed — the next tick retries */
  }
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
// Project rooms a screen asked for explicitly (project:join). A socket can sit in a
// project room for its viewed conversation (socketProjectRoom) and for a screen at
// once; leaving for one reason must not drop the room the other still holds (SR-D v2 #1).
const socketHeldProjectRooms = new Map<string, Set<string>>();
function holdsProjectRoom(socketId: string, projectSlug: string): boolean {
  return socketHeldProjectRooms.get(socketId)?.has(projectSlug) ?? false;
}
// Story 28.0.5: Track harness rooms each socket has subscribed to, so we can
// release watcher ref counts on disconnect without leaking chokidar instances.
// Key: socket.id → "harness:user" | "harness:project:<slug>" room → how many of the
// socket's screens subscribed. Several screens of one socket can share a room (the Hami
// dialog and the conversation's permission notice — Story 62.2 QA PROT-622-3), so the
// socket leaves only when the last of them unsubscribes.
const socketHarnessRooms = new Map<string, Map<string, number>>();
// The harness watcher ref a socket's first subscribe to a room takes, keyed
// `<socket id> <room>` — resolving to whether the ref was actually taken. The acquire
// is asynchronous (a project's harness root resolves first), so a release —
// unsubscribe or disconnect — that comes before it finished found nothing to release,
// and the acquire then left a ref nobody would ever release: a watcher for the life
// of the server (RU-01.2.1 v2 #23). A release waits for the acquire and releases
// only a ref that was taken.
const harnessWatcherAcquires = new Map<string, Promise<boolean>>();
function harnessRefOfRoom(room: string): { scope: 'user' } | { scope: 'project'; projectSlug: string } {
  return room === 'harness:user' ? { scope: 'user' } : { scope: 'project', projectSlug: room.slice('harness:project:'.length) };
}
function releaseSocketHarnessWatcher(socketId: string, room: string): void {
  const key = `${socketId} ${room}`;
  const acquired = harnessWatcherAcquires.get(key);
  harnessWatcherAcquires.delete(key);
  void acquired?.then((taken) => {
    if (taken) fileWatcherService.releaseHarnessWatcher(harnessRefOfRoom(room));
  });
}
// Open-file rooms each socket currently wants (`file:watch` minus `file:unwatch`).
// A watch resolves its path asynchronously; checking this set after the await
// keeps an unwatch that overtook it from being undone by a late join.
const socketFileWatches = new Map<string, Set<string>>();

// Story 24.1: Per-session prompt chain state
// Internal chain item with per-item execution context (not sent to clients)
interface InternalChainItem extends PromptChainItem {
  workingDirectory: string;
  permissionMode?: PermissionMode;
  model?: string;
  effort?: ThinkingEffort;
  // Claude explicit-pick markers captured at chain:add time — a chained turn is
  // often the ONLY send carrying a mid-stream pick, so the session-record rule
  // (SessionIndexEntry.claudeModel/claudeEffort) must ride the item.
  modelExplicit?: boolean;
  effortExplicit?: boolean;
  // RU-01.2.1 v2 #58: the axes the person queued at "Default" — the drained turn clears
  // the conversation's recorded pick for them, as a direct send does.
  modelDefault?: boolean;
  effortDefault?: boolean;
  // Codex-native axes captured at chain:add time (codex sessions only) and
  // replayed verbatim by the drain — without them every drained turn fell back
  // to the engine's pinned 'untrusted' default and re-prompted for approval.
  codexSandboxPolicy?: CodexSandboxPolicy;
  codexApprovalPolicy?: CodexApprovalPolicy;
  codexEffort?: string;
  codexServiceTier?: string;
  /** Upper bound for the item's Codex turn: the permission of the conversation
   * whose tool call queued it (MCP chain push / snippet inject / a schedule a
   * tool booked). Absent = a person's item, or one with no such conversation. */
  codexPolicyCap?: CodexPolicyCap;
  /** The same upper bound on the Claude axis: the permission mode a machine push
   * queued the item with (the calling conversation's ceiling). A later mode change of
   * the target conversation moves the item's mode, narrowing freely but never past
   * this (RU-01.2.1 v2 #19). Absent = a person's item (or a report) — it follows the
   * conversation's mode wherever it goes. */
  permissionCap?: PermissionMode;
  /** ISSUE-161: who queued it. Absent = a person (chain:add, a steer the
   * running turn refused). 'machine' = MCP chain push, snippet inject,
   * schedule, a runner turn's snippet tail. 'report' (Story 59.2, AC7) = the
   * continuation of work a person already asked for — a runner watch report
   * a person's turn registered, or (Story 59.4, detail 4) the usage-limit
   * auto-resume of a person's turn: it takes turns like a person's item but
   * is no interjection (never recorded). (A snippet tail of a turn no runner
   * started is absent too, whoever sent that turn — see `byPerson`.) */
  origin?: 'machine' | 'report';
  /** BS-46: a person queued this item — chain:add, or the snippet tail of a turn a
   * person sent. Only such an item's turn is handed to the other engine when it
   * fails (ActiveStream.personTurn); everything else is absent. */
  byPerson?: true;
  /** Story 59.4 (detail 11): the tree (root instance id) whose runner turn
   * queued this machine item — the run's own input. While that tree holds the
   * conversation the item waits for the release; anywhere else it is just
   * another input. */
  runnerTree?: string;
  /** Story 59.4: a runner turn's snippet tail queued before its run took the
   * conversation (a spawn turn resolves its snippet before the session id
   * exists) — pinned to the tree that takes it (see pinRunnerTails). */
  runnerTreePending?: true;
  /** A runner turn's snippet tail: its permission mode and Codex axes are the run's
   * (run level), not this conversation's — its turn is ActiveStream.runnerSettings. */
  runnerSettings?: true;
  /** Story 59.4: who to name when this machine item interjects — another
   * conversation's AI or a schedule. Re-recorded right before the drain hands
   * it to the engine of a held conversation. */
  interjectionSource?: RunnerInterjectionSource;
  /** Story 64.2: the prompt schedule queued it — its turn is ActiveStream.scheduledTurn. */
  scheduled?: true;
  /** The firing it came from, for its turn's notice (see ActiveStream.scheduleNotice). */
  scheduleNotice?: ScheduledTurnNotice;
  /** BS-46: the attachments of a failed person turn the engine fallback queued on its
   * earlier target conversation — sent with the item like a chat:send's (RU-02 v2 #2).
   * Memory only: the public shape (broadcast, persisted failures) never carries them.
   * A person's chain:add carries its message's attachments here too (RU-03.2.1 v2 #1). */
  images?: ImageAttachment[];
  /** The screen language a failed person turn the engine fallback queued here told its
   * engine — the drain tells it again (see FailedTurn.humanLanguage). Like `images`: off
   * the public shape, kept in a persisted failure and given back by "send again"
   * (RU-10.2.2 v2 verify18 신규-A). */
  humanLanguage?: string;
  /** The engine a person picked for a conversation not yet born when they queued the
   * item — what chat:send's first send carries (RU-03.2.1 v2 #5). Absent = the
   * conversation's record (or, unborn, the default-engine chain) decides. */
  provider?: EngineProvider;
  /** The usage-limit auto-resume's continuation (RU-01.2.1 v2 #53): the person who turned
   * auto-resume on asked for the work to go on after the reset without them, so this item
   * runs through a chain a failure stopped — as if they had pressed "continue" — and its
   * success lifts the stop (see chainHalts). */
  resumesHalt?: true;
}
const chainState = new Map<string, InternalChainItem[]>();
/**
 * RU-03.2.1 v2 verify49 #47: a person's adds to one conversation's chain (chain:add, and
 * chain:retry sending a failed item again) are taken in the order they reached the server.
 * Each add awaits before its append — the preferences read for the cap, a snippet's
 * resolution, a held conversation's interjection record — and those awaits do not finish
 * in the order they started, so two adds landing together were appended in the order their
 * reads finished (B could run before A). Each add waits for the one before it to settle;
 * a refused or failed add lets the next one through.
 */
const personChainAddTails = new Map<string, Promise<void>>();
function inPersonChainAddOrder<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
  const settled = (personChainAddTails.get(sessionId) ?? Promise.resolve()).then(run);
  const tail = settled.then(() => undefined, () => undefined);
  personChainAddTails.set(sessionId, tail);
  void tail.then(() => {
    if (personChainAddTails.get(sessionId) === tail) personChainAddTails.delete(sessionId);
  });
  return settled;
}
/**
 * RU-01.2.1 v2 #53 (owner answer Q48 ⓑ): conversations whose chain a failure stopped. The
 * turn before the waiting items did not do what a person asked — a queued item failed for
 * good, went to the other engine's conversation, or a turn sent directly ended in an error
 * or a timeout — so the items queued behind it ("commit it") must not run on its missing
 * result. Kept by the drain's admission judgment (chainItemAdmitted), the one gate every
 * drain scheduling and the runner's yield pass through. Set only while items wait; lifted by
 * a person's "continue" (chain:resume), "send again" of a failed item (which goes first), a
 * remove / clear that leaves nothing waiting, or the success of an auto-resume continuation.
 * Memory only, like the waiting items themselves (a restart has none to hold).
 */
const chainHalts = new Map<string, PromptChainHalt>();
/**
 * Story BS-53: a safe-restart plan is holding new work — the drain admits no queued item
 * (chainItemAdmitted) until the plan ends. On a restart the held items are written down and
 * put back by the next server (takeHeldChainItems / restoreChainItemsAfterRestart); on a
 * cancel the hold lifts and the drains re-arm (setRestartHold).
 */
let restartHold = false;
// Per-session drain generation counter for race guard
const chainDrainGeneration = new Map<string, number>();
// Sessions that have completed at least one handleChatSend — safe to resume
const chainResumableSessions = new Set<string>();
let chainItemCounter = 0;
const CHAIN_MAX_RETRIES = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A client-given id that becomes a path segment (project slug, session id): a plain
// token, never `..` or a separator — sessionService.isValidPathParam's rule.
const PATH_SEGMENT_RE = /^[a-zA-Z0-9_-]+$/;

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

/** Generate a unique chain item ID (exported for callers that record an
 * interjection under the item's id before pushing it — Story 59.4). */
export function generateChainItemId(): string {
  return `chain-${Date.now()}-${++chainItemCounter}`;
}

/** Map internal chain item (or a persisted failure) to public PromptChainItem (allow-list
 * of fields). The attachments stay on the server — the public shape counts them only. */
function toPublicChainItem(item: PromptChainItem & { images?: ImageAttachment[] }): PromptChainItem {
  const pub: PromptChainItem = { id: item.id, content: item.content, status: item.status, createdAt: item.createdAt };
  if (item.retryCount !== undefined) pub.retryCount = item.retryCount;
  if (item.images?.length) pub.attachmentCount = item.images.length;
  return pub;
}

/**
 * The first prompt a conversation is listed by: the typed text, or — for a send of
 * attachments only (RU-03.3 v2 #27) — their names, since an empty first prompt reads as
 * an empty session (hidden from the list). The transcript-side twin is historyParser's
 * attachmentOnlyPrompt.
 */
function listedPromptOf(content: string, images?: ImageAttachment[]): string {
  if (content.trim() || !images?.length) return content;
  return images.map((img) => img.name).filter(Boolean).join(', ');
}

/** A failed item as persisted: the public fields plus its attachments (RU-03.3 v2 #28) and
 * the screen language its engine was to be told (RU-10.2.2 v2 verify18 신규-A). */
function toChainFailureRecord(item: InternalChainItem): ChainFailureRecord {
  return {
    ...toPublicChainItem(item),
    ...(item.images?.length ? { images: item.images } : {}),
    ...(item.humanLanguage ? { humanLanguage: item.humanLanguage } : {}),
  };
}

/**
 * Broadcast the chain to all sockets in the session room — always the full snapshot
 * (in-memory items + failures persisted on disk): the client replaces its list
 * wholesale, so a memory-only payload erased a persisted failure in every tab
 * (SR-D v2 #4). The snapshot is read under the per-session failure lock, so
 * broadcasts go out in call order and each reflects every failure-file change
 * queued before it. Resolves once it has gone out (a person's chain:add answers after
 * the list that holds the item — RU-03.2.1 v2 verify48 #47).
 */
function broadcastChainUpdate(sessionId: string): Promise<void> {
  if (!io) return Promise.resolve();
  return getChainSnapshot(sessionId).then((items) => {
    io?.to(`session:${sessionId}`).emit('chain:update', chainUpdatePayload(sessionId, items));
  });
}

/** The chain:update payload: the items and — read when it goes out — whether a failure
 * stopped the chain (RU-01.2.1 v2 #53). */
function chainUpdatePayload(sessionId: string, items: PromptChainItem[]): { sessionId: string; items: PromptChainItem[]; halt?: PromptChainHalt } {
  const halt = chainHalts.get(sessionId);
  return { sessionId, items, ...(halt ? { halt } : {}) };
}

/** RU-01.2.1 v2 #53: whether a failure stopped the conversation's chain (and on what). */
export function getChainHalt(sessionId: string): PromptChainHalt | undefined {
  return chainHalts.get(sessionId);
}

const hasWaitingChainItem = (sessionId: string): boolean =>
  chainState.get(sessionId)?.some((item) => item.status === 'pending') ?? false;

/** The chain items waiting right now — a turn's start remembers them (ActiveStream.chainWaitingAtStart). */
function waitingChainItems(sessionId: string): ReadonlySet<object> {
  return new Set(chainState.get(sessionId)?.filter((item) => item.status === 'pending') ?? []);
}

/**
 * RU-01.2.1 v2 #53: stop the conversation's chain on a failure — only when items wait behind
 * it (a failure with nothing queued leaves no state: what a person queues after it, they
 * queue knowing). Behind a queued item is every item after it in the chain; behind a turn
 * sent directly is what was queued after it began — an item already waiting then
 * (`waitingBefore`, e.g. one waiting out a file rewind or a run's hold) was not queued on
 * that turn's result. Returns whether the chain is stopped now.
 */
function haltChainOnFailure(sessionId: string, halt: PromptChainHalt, why: string, waitingBefore?: ReadonlySet<object>): boolean {
  const waitingBehind = chainState.get(sessionId)?.some((item) => item.status === 'pending'
    && !waitingBefore?.has(item)) ?? false;
  if (!waitingBehind) return false;
  chainHalts.set(sessionId, halt);
  log.info(`[CHAIN-HALT] chain stopped: sessionId=${sessionId}, cause=${halt.cause}${halt.failedItemId ? `, failedItem=${halt.failedItemId.slice(0, 8)}` : ''} — ${why}`);
  return true;
}

/** RU-01.2.1 v2 #53: lift a stop. Returns whether there was one. */
function releaseChainHalt(sessionId: string, why: string): boolean {
  if (!chainHalts.delete(sessionId)) return false;
  log.info(`[CHAIN-HALT] chain stop lifted: sessionId=${sessionId} — ${why}`);
  return true;
}

/**
 * RU-01.2.1 v2 #53: a person continues a stopped chain ("continue" on the banner): the stop
 * is lifted and the waiting items drain; the failed item stays a failure. False when the
 * chain was not stopped.
 */
export function resumeChain(sessionId: string, lang: string): boolean {
  if (!releaseChainHalt(sessionId, 'a person continued')) return false;
  broadcastChainUpdate(sessionId);
  if (!activeStreams.has(sessionId) && hasRunnableChainItem(sessionId)) scheduleChainDrain(sessionId, lang);
  return true;
}

/** A session's in-memory chain items in their public shape (no disk failures). */
export function getChainItems(sessionId: string): PromptChainItem[] {
  return (chainState.get(sessionId) || []).map(toPublicChainItem);
}

/**
 * Story 61.5: the chain list the queue panel receives — in-memory items plus the
 * failures persisted on disk (falls back to the in-memory items when the disk read fails).
 */
export async function getChainSnapshot(sessionId: string): Promise<PromptChainItem[]> {
  // Only a real session id has a failure file (provisional ids never persist one).
  if (!UUID_RE.test(sessionId)) return getChainItems(sessionId);
  try {
    const failures = await withChainFailureLock(sessionId, () => projectService.readChainFailures(sessionId));
    // Re-read in-memory state now (may have changed during async disk read)
    return [...getChainItems(sessionId), ...failures.map(toPublicChainItem)];
  } catch (err) {
    log.error(`Failed to read chain failures for broadcast (session ${sessionId}):`, err);
    return getChainItems(sessionId);
  }
}

/**
 * Story 61.5: the permission modes the waiting / sending chain items of a session carry
 * (internal field — never part of the public item shape).
 */
export function getQueuedChainPermissionModes(sessionId: string): PermissionMode[] {
  return (chainState.get(sessionId) || [])
    .filter((item) => (item.status === 'pending' || item.status === 'sending') && item.permissionMode !== undefined)
    .map((item) => item.permissionMode!);
}

export interface RemoveChainItemResult {
  /** The in-memory item removed (undefined when only a persisted failure — or nothing — matched). */
  removed?: PromptChainItem;
  /** The removed item was sending, and its running turn was asked to stop. */
  stoppedTurn: boolean;
  /** The persisted-failure dismissal (settles after the disk write; never rejects) —
   * false when the disk write failed and a failure record may remain (SR-B v2 #16). */
  failureRemoval: Promise<boolean>;
}

/**
 * Story 61.5: the queue panel's "remove" — drop one item (stopping its turn when it is the
 * one sending) and dismiss a persisted failure with the same id. `chain:remove` and
 * hammoc_chain_remove both run this.
 */
export function removeChainItem(sessionId: string, id: string): RemoveChainItemResult {
  let removed: PromptChainItem | undefined;
  let stoppedTurn = false;
  // Also remove from persisted failures (dismiss) — queued under the failure lock
  // before the broadcast below, so its snapshot already reflects the dismissal.
  const failureRemoval = removePersistedFailure(sessionId, id).then(() => true, (err) => {
    log.error(`Failed to remove persisted failure ${id} for session ${sessionId}:`, err);
    return false;
  });
  const items = chainState.get(sessionId);
  if (items) {
    // If the removed item is currently sending, abort its active stream
    const removedItem = items.find(item => item.id === id);
    if (removedItem) removed = toPublicChainItem(removedItem);
    if (removedItem?.status === 'sending') {
      stoppedTurn = stopChainItemTurn(sessionId, removedItem.id, 'chain-item-removed');
    }
    // A waiting item never reached the run's conversation: the interjection its queueing
    // recorded (cause id = item id) leaves the run's pause request — removing it must not
    // leave the run stopped for a message that was never put in (SR-B v2 #14, 59.4 decision 6).
    if (removedItem?.status === 'pending') withdrawInterjections(sessionId, [removedItem.id]);
    const filtered = items.filter(item => item.id !== id);
    chainState.set(sessionId, filtered);
    if (filtered.length === 0) {
      cleanupChainIfIdle(sessionId);
    }
  }
  // Nothing waits behind a stopped chain any more — nothing is left to hold (#53).
  if (!hasWaitingChainItem(sessionId)) releaseChainHalt(sessionId, 'no waiting item left after a remove');
  broadcastChainUpdate(sessionId);
  return { removed, stoppedTurn, failureRemoval };
}

/**
 * Story 61.5: the queue panel's reorder — only waiting items move; ids not waiting are
 * ignored and waiting items not named keep their order after the named ones. Returns the
 * waiting order after the change, or null when the session has no chain.
 */
export function reorderChainItems(sessionId: string, ids: readonly string[]): string[] | null {
  const currentItems = chainState.get(sessionId);
  if (!currentItems) return null;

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
  return reordered.map((item) => item.id);
}

export interface ClearChainResult {
  /** The in-memory items cleared. */
  cleared: PromptChainItem[];
  /** An item was sending, and its running turn was asked to stop. */
  stoppedTurn: boolean;
  /** The persisted-failure clear (settles after the disk write; never rejects) — false
   * when the disk write failed and failure records may remain (SR-B v2 #16). */
  failureClear: Promise<boolean>;
}

/**
 * Story 61.5: the queue panel's "clear" — stop the turn of a sending item, drop every item
 * and the persisted failures. `chain:clear` and hammoc_chain_clear both run this.
 */
export function clearChain(sessionId: string): ClearChainResult {
  let stoppedTurn = false;
  // If any item is currently sending, abort its active stream
  const items = chainState.get(sessionId);
  const cleared = (items || []).map(toPublicChainItem);
  for (const item of items ?? []) {
    if (item.status === 'sending' && stopChainItemTurn(sessionId, item.id, 'chain-cleared')) stoppedTurn = true;
  }
  // The waiting items' interjection causes leave the run's pause request (SR-B v2 #14 —
  // see removeChainItem).
  withdrawInterjections(sessionId, (items ?? []).filter((item) => item.status === 'pending').map((item) => item.id));
  chainState.set(sessionId, []);
  releaseChainHalt(sessionId, 'the chain was cleared');
  // Bump generation instead of deleting — prevents stale timers from matching
  // a reset counter value after clear + re-add sequence
  chainDrainGeneration.set(sessionId, (chainDrainGeneration.get(sessionId) || 0) + 1);
  cleanupChainIfIdle(sessionId);
  // Clear persisted failures from disk — queued under the failure lock before the
  // broadcast, so its snapshot is the cleared state.
  const failureClear = clearPersistedFailures(sessionId)
    .then(() => true)
    .catch((err) => {
      log.error(`Failed to clear persisted failures for session ${sessionId}:`, err);
      return false;
    });
  broadcastChainUpdate(sessionId);
  return { cleared, stoppedTurn, failureClear };
}

/**
 * A queue-panel cancel's turn half: stop the running turn of chain item `itemId` —
 * only when the session's running stream IS that item's drain turn (a sending item
 * can sit in the drain's interjection-record wait while a person's own turn runs on
 * the session). Stops it the way the Stop button does: parked approvals / questions
 * are settled first, so an engine waiting on one is reached by the turn stop instead
 * of running into the reach deadline's hard stop (an engine restart); then the
 * intended-stop flag and the interrupt / abort routing (Story 38.7 — abort alone
 * cannot reach a resident engine's reused query).
 */
function stopChainItemTurn(sessionId: string, itemId: string, reason: 'chain-item-removed' | 'chain-cleared'): boolean {
  const stream = activeStreams.get(sessionId);
  if (!stream || stream.status !== 'running' || stream.chainItemId !== itemId) return false;
  stopTurnOverCards(stream, reason);
  return true;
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
  chainHalts.delete(sessionId); // nothing waits — a stop holds nothing (#53)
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

/** Story 61.6: the model / effort a pushed item's turn runs with — the fields chain:add
 * carries for a picked model or effort (Claude: model + effort with their explicit-pick
 * marks; Codex: model + codexEffort). Absent = the conversation's own default. */
export interface ChainTurnSettings {
  model?: string;
  modelExplicit?: boolean;
  effort?: ThinkingEffort;
  effortExplicit?: boolean;
  codexEffort?: string;
}

/** Result of an MCP-driven chain push (Story 40.4) — discriminated mirror of the chain:add outcomes. */
export type PushChainItemsResult =
  /** halted: a failure stopped the conversation's chain — the items wait for a person to
   * continue it (RU-01.2.1 v2 #53), so "runs next" would not hold. */
  | { ok: true; chainLength: number; halted?: true }
  | { ok: false; kind: 'cap'; currentCount: number; cap: number }
  | { ok: false; kind: 'content-too-long'; index: number }
  /** Story BS-35: the items' folder is in a relocation window — nothing was queued (SR-B v2 #2). */
  | { ok: false; kind: 'relocating' };

/**
 * Story 40.4: the chain store's MCP entry point — append prompts to a session's chain with
 * the exact `chain:add` mechanics (per-item 100KB limit, chainMaxItems cap, broadcast, idle drain).
 * The existing socket handlers are untouched; this is the only additional writer.
 *
 * INVARIANT — FULLY SYNCHRONOUS, DO NOT ADD `await`: with no async boundary between the cap
 * check and the push, check-and-push is atomic on the JS thread, so near-simultaneous MCP
 * tool calls serialize and the second one sees the updated count (the pre-flag window the
 * 40.3 queue tools had to seal with an in-flight marker cannot exist here). All async
 * validation (snippet resolution, session existence, clamp) is the CALLER's duty and must
 * complete before this call.
 */
export function pushChainItems(
  sessionId: string,
  prompts: string[],
  opts: {
    workingDirectory: string;
    permissionMode?: PermissionMode;
    lang?: string;
    bypassCap?: boolean;
    /** INTERNAL-ONLY (never exposed through an MCP tool — 2026-10-09): the
     * items continue work a PERSON already asked for — a runner watch a
     * person's turn registered in a conversation a run holds, or the
     * usage-limit auto-resume of a person's turn (Story 59.4, detail 4).
     * Queued as 'report' items, so they take turns with the run, and never
     * count as an interjection (59.2). */
    personOrigin?: boolean;
    /** Upper bound for the items' Codex turns (see InternalChainItem.codexPolicyCap). */
    codexPolicyCap?: CodexPolicyCap;
    /** Story 59.4: ids minted by the caller (one per prompt) — the ids its
     * interjection records were written under. Absent = minted here. */
    itemIds?: readonly string[];
    /** Story 59.4: see InternalChainItem.runnerTree / interjectionSource. */
    runnerTree?: string;
    interjectionSource?: RunnerInterjectionSource;
    /** Story 61.6: the items' model / effort (hammoc_session_send into a busy conversation). */
    turn?: ChainTurnSettings;
    /** Story 64.2: the prompt schedule's firing (see InternalChainItem.scheduled). */
    scheduled?: boolean;
    /** The firing's prompt head and time (see InternalChainItem.scheduleNotice). */
    scheduleNotice?: ScheduledTurnNotice;
    /** BS-46: the items' attachments (see InternalChainItem.images). */
    images?: ImageAttachment[];
    /** See InternalChainItem.humanLanguage. */
    humanLanguage?: string;
    /** INTERNAL-ONLY (the usage-limit auto-resume): see InternalChainItem.resumesHalt. */
    resumesHalt?: boolean;
    /** INTERNAL-ONLY (the engine fallback): see checkChainPush's `bypassContentLimit`. */
    bypassContentLimit?: boolean;
  },
): PushChainItemsResult {
  const check = checkChainPush(sessionId, prompts, opts.bypassCap, opts.workingDirectory, opts.bypassContentLimit);
  if (!check.ok) return check;

  const items = chainState.get(sessionId) || [];
  for (const [index, prompt] of prompts.entries()) {
    items.push({
      id: opts.itemIds?.[index] ?? generateChainItemId(),
      content: prompt,
      status: 'pending',
      createdAt: Date.now(),
      workingDirectory: opts.workingDirectory,
      permissionMode: opts.permissionMode,
      ...(opts.permissionMode && !opts.personOrigin ? { permissionCap: opts.permissionMode } : {}),
      ...opts.turn,
      ...(opts.codexPolicyCap ? { codexPolicyCap: opts.codexPolicyCap } : {}),
      origin: opts.personOrigin ? 'report' as const : 'machine' as const,
      ...(opts.runnerTree ? { runnerTree: opts.runnerTree } : {}),
      ...(opts.interjectionSource ? { interjectionSource: opts.interjectionSource } : {}),
      ...(opts.scheduled ? { scheduled: true as const } : {}),
      ...(opts.scheduleNotice ? { scheduleNotice: opts.scheduleNotice } : {}),
      ...(opts.images?.length ? { images: opts.images } : {}),
      ...(opts.humanLanguage ? { humanLanguage: opts.humanLanguage } : {}),
      ...(opts.resumesHalt ? { resumesHalt: true as const } : {}),
    });
  }
  chainState.set(sessionId, items);
  broadcastChainUpdate(sessionId);
  log.info(`[PERM-TRACE] chain-push(mcp): session=${sessionId}, mode=${opts.permissionMode ?? 'omitted'}, count=${prompts.length}`);

  // Idle target → drain immediately (chain:add parity). A mid-turn self-push is picked up
  // by the chat:send finally at turn end instead — the "schedule my own follow-up turns"
  // mechanism needs no extra wiring.
  if (!activeStreams.has(sessionId)) {
    scheduleChainDrain(sessionId, opts.lang ?? 'en');
  }
  const halted = chainHalts.has(sessionId) && !opts.resumesHalt;
  return { ok: true, chainLength: items.length, ...(halted ? { halted: true as const } : {}) };
}

/**
 * The refusals `pushChainItems` would give right now, without pushing — a caller
 * that must await an interjection record first (Story 59.4) checks these BEFORE
 * the record, so a push it could never make does not stop a run (decision 6).
 * `pushChainItems` runs the same check again, synchronously with its append.
 */
export function checkChainPush(
  sessionId: string,
  prompts: readonly string[],
  bypassCap?: boolean,
  workingDirectory?: string,
  /** INTERNAL-ONLY (never exposed through an MCP tool): the items are messages a PERSON
   * already sent — the engine fallback moving a failed turn's message and what was steered
   * into it (RU-01.2.1 v2 verify46). A sent message and a steer have no length limit, so
   * carrying them must not add one: refused here, they would be lost without a word. */
  bypassContentLimit?: boolean,
): PushChainItemsResult {
  // Story BS-35 (AC10): a queued item pins its folder, and the drain refuses a turn in a
  // moving one — retried, then left as a failure under the old path. Refused here, with
  // the push, so no caller reports "queued" for an item that cannot run (SR-B v2 #2).
  // NOT bypassable: a watch report restores its watch and is delivered again later.
  if (relocationGate.blocksPath(workingDirectory)) return { ok: false, kind: 'relocating' };
  // Per-prompt content limit — chain:add's 100_000 mirror, with the offending index. It
  // bounds what a tool or a queue box can add; 46.2 watch notes stay under it structurally
  // (truncation constants). Only a person's already-sent messages skip it (above).
  for (let i = 0; i < prompts.length && !bypassContentLimit; i++) {
    if (prompts[i].length > 100_000) {
      return { ok: false, kind: 'content-too-long', index: i };
    }
  }
  const count = chainState.get(sessionId)?.length ?? 0;
  // Cap formula = chain:add's snippet branch (for N=1 it degenerates to the single-item check).
  // bypassCap (Story 46.2, INTERNAL-ONLY — never exposed through an MCP tool): the item
  // cap exists to stop model-driven runaway growth, but a watch completion note is a
  // SERVER-generated, one-per-watch delivery that must not be silently starved by a full
  // chain (Epic 46 hard constraint 3). It skips ONLY this check — broadcast, idle-drain
  // scheduling and the synchronous INVARIANT above are untouched.
  if (!bypassCap && count + prompts.length > chainMaxItemsSnapshot) {
    return { ok: false, kind: 'cap', currentCount: count, cap: chainMaxItemsSnapshot };
  }
  return { ok: true, chainLength: count };
}

// Per-session mutex for failure file I/O to prevent read-modify-write races
const chainFailureLocks = new Map<string, Promise<void>>();

/** Execute a failure file operation under per-session lock */
function withChainFailureLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = chainFailureLocks.get(sessionId) || Promise.resolve();
  const next = prev.then(fn, fn); // run even if previous rejected
  const tail = next.then(() => {}, () => {});
  chainFailureLocks.set(sessionId, tail);
  // The entry is only a queue tail: once the last queued operation settles with
  // nothing queued behind it, drop it — every conversation ever opened left one
  // behind for the life of the server.
  void tail.then(() => {
    if (chainFailureLocks.get(sessionId) === tail) chainFailureLocks.delete(sessionId);
  });
  return next;
}

/** Sessions with a failure-file operation queued or running (tests). */
export function getChainFailureLockCount(): number {
  return chainFailureLocks.size;
}

/**
 * The session was deleted — its persisted failures go with it (RU-09.1.2 v2 #30). Queued
 * under the failure lock like every other write, so a failure write still in flight cannot
 * bring the file back after it. Never rejects (failures are logged).
 */
export async function forgetChainFailures(sessionId: string): Promise<void> {
  await withChainFailureLock(sessionId, () => projectService.writeChainFailures(sessionId, [])).catch((err) => {
    log.warn(`Failed to forget the chain failures of deleted session ${sessionId}:`, err instanceof Error ? err.message : String(err));
  });
}

/** Persist a failed chain item to disk so it survives server restarts */
async function persistChainFailure(sessionId: string, item: InternalChainItem): Promise<void> {
  return withChainFailureLock(sessionId, async () => {
    const existing = await projectService.readChainFailures(sessionId);
    // A new array — the read result is never mutated in place.
    await projectService.writeChainFailures(sessionId, [...existing, toChainFailureRecord(item)]);
  });
}

/**
 * Take one failure out of the disk record for a person's "send again" (RU-03.3 v2 #28) —
 * the record with its attachments, or undefined when no failure has that id (already
 * sent again, dismissed, cleared). Taken under the failure lock, so two presses send once.
 */
async function takePersistedFailure(sessionId: string, itemId: string): Promise<ChainFailureRecord | undefined> {
  return withChainFailureLock(sessionId, async () => {
    const failures = await projectService.readChainFailures(sessionId);
    const taken = failures.find((f) => f.id === itemId);
    if (taken) await projectService.writeChainFailures(sessionId, failures.filter((f) => f.id !== itemId));
    return taken;
  });
}

/** Put a taken failure back when its "send again" was refused (it stays visible and sendable). */
async function restorePersistedFailure(sessionId: string, record: ChainFailureRecord): Promise<void> {
  return withChainFailureLock(sessionId, async () => {
    const existing = await projectService.readChainFailures(sessionId);
    if (existing.some((f) => f.id === record.id)) return;
    await projectService.writeChainFailures(sessionId, [...existing, record]);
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

/**
 * A conversation's id was confirmed (a non-fork rekey): the failures filed under its
 * provisional id move to the confirmed one, where the queue panel, remove and clear look
 * (RU-01.2.1 v2 #38). Written to the new id before they leave the old one, so a failed
 * write leaves them where they were. Never rejects.
 */
async function moveChainFailures(fromId: string, toId: string): Promise<void> {
  try {
    const moving = await withChainFailureLock(fromId, () => projectService.readChainFailures(fromId));
    if (moving.length === 0) return;
    await withChainFailureLock(toId, async () => {
      const existing = await projectService.readChainFailures(toId);
      const ids = new Set(existing.map((f) => f.id));
      await projectService.writeChainFailures(toId, [...existing, ...moving.filter((f) => !ids.has(f.id))]);
    });
    broadcastChainUpdate(toId);
    const moved = new Set(moving.map((f) => f.id));
    await withChainFailureLock(fromId, async () => {
      const left = await projectService.readChainFailures(fromId);
      await projectService.writeChainFailures(fromId, left.filter((f) => !moved.has(f.id)));
    });
  } catch (err) {
    log.error(`Failed to move chain failures ${fromId} → ${toId}:`, err);
  }
}

/**
 * A chain item's one error notice (RU-01.2.1 v2 #40): sent when the item failed for good
 * (kept as a failed item) or its message went to the other engine — never per attempt, so
 * a retry that later succeeds leaves only its completion notice. The attempt's own turn
 * notice was held for this (noticeTurnError); a failure thrown before the engine send made
 * none, so the attempt's error event or the throw names it. The viewer rule and the
 * fallback's decision as a person's turn notice. Never rejects.
 */
async function noticeChainItemFailed(
  stream: ActiveStream | undefined,
  sessionId: string,
  item: InternalChainItem,
  err: unknown,
  lang: string,
): Promise<void> {
  const held = stream?.pendingErrorNotice;
  if (stream) stream.pendingErrorNotice = undefined;
  if (stream?.runnerTurn) return;
  // The drain's bookkeeping after this (the broadcast, the next item) must not depend on a notice.
  try {
    if (!notificationService.shouldNotify(viewerPresence.countViewing(sessionId))) return;
    const message = held?.message ?? (stream && lastBufferedError(stream)) ?? parseSDKError(err, lang).message;
    let ctx: ConversationNoticeContext;
    if (held) ctx = held.ctx;
    else if (stream) ctx = conversationNoticeContext(stream);
    else {
      const slug = sessionProjectMap.get(sessionId)
        ?? (await projectService.findProjectByPath(item.workingDirectory).catch(() => null))?.projectSlug;
      ctx = { ...(slug ? { projectSlug: slug } : {}), ...(item.scheduleNotice ? { schedule: item.scheduleNotice } : {}) };
    }
    const fallback = stream?.fallbackDecision;
    void notificationService.notifyError(sessionId, message, { ...ctx, ...(fallback ? { fallback } : {}) });
  } catch (noticeErr) {
    log.warn(`chain item error notice failed for ${sessionId}: ${noticeErr instanceof Error ? noticeErr.message : String(noticeErr)}`);
  }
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
    // ISSUE-161: a runner send whose turn is over but whose answer is not yet
    // collected still holds the session — a turn started now would be read as
    // the runner's result. The hold's release re-arms this drain.
    if (runnerTurnHolds.has(sessionId)) {
      log.info(`[CHAIN-DRAIN] timer deferred (runner answer not yet collected): sessionId=${sessionId}, gen=${gen}`);
      return;
    }
    // SR-B v2 #11: a file rewind occupies the session — its end re-arms this drain.
    if (sessionRewinds.has(sessionId)) {
      log.info(`[CHAIN-DRAIN] timer deferred (file rewind in progress): sessionId=${sessionId}, gen=${gen}`);
      return;
    }

    const items = chainState.get(sessionId);
    log.info(`[CHAIN-DRAIN] timer fired: sessionId=${sessionId}, gen=${gen}, items=${items?.length ?? 0}, statuses=${JSON.stringify(items?.map(i => ({ id: i.id.slice(0, 8), status: i.status })) ?? [])}`);
    if (!items || items.length === 0) { cleanupChainIfIdle(sessionId); return; }

    if (!items.some(item => item.status === 'pending')) { log.info(`[CHAIN-DRAIN] no pending item found, cleaning up: sessionId=${sessionId}`); cleanupChainIfIdle(sessionId); return; }
    // Story 53.1 (contract ⑥ #3) / ISSUE-161 / Story 59.4: the first pending
    // item the drain may run — anything but the holding tree's own input. The
    // run's own item PARKS (SR-B #2: a WAIT, not a failure — no retry burn,
    // NO timer) and an item queued behind it goes first. The wait ends on one
    // of two signals: the ledger-release subscription (no stream alive at
    // release) or the finalizeStream re-arm (release during the runner's own
    // turn).
    const nextItem = items.find(item => item.status === 'pending' && chainItemAdmitted(sessionId, item));
    if (!nextItem) {
      if (restartHold) {
        log.info(`[CHAIN-DRAIN] held (a safe restart is pending — Story BS-53): sessionId=${sessionId} — the items wait until after the restart`);
      } else if (chainHalts.has(sessionId)) {
        log.info(`[CHAIN-DRAIN] held (the chain stopped on a failure — RU-01.2.1 v2 #53): sessionId=${sessionId} — the waiting items wait for a person to continue`);
      } else {
        log.info(`[CHAIN-DRAIN] parked (session held by script instance "${sessionOwnerLabel(sessionId)}"): sessionId=${sessionId} — the run's own items wait for the ownership release`);
      }
      return;
    }

    // Use per-item execution context
    const { workingDirectory, permissionMode, model, modelExplicit, modelDefault, effort, effortExplicit, effortDefault, codexSandboxPolicy, codexApprovalPolicy, codexEffort, codexServiceTier, codexPolicyCap, images, provider } = nextItem;

    // Mark item as 'sending' and broadcast (must happen before any await to prevent duplicate execution)
    nextItem.status = 'sending';
    log.info(`[CHAIN-DRAIN] executing item: sessionId=${sessionId}, itemId=${nextItem.id.slice(0, 8)}, mode=${permissionMode ?? 'omitted'}, content="${nextItem.content.slice(0, 80)}"`);
    broadcastChainUpdate(sessionId);

    // Story 59.2 (SM Decision 1): a person's item is judged once more right
    // before the engine gets it — while it waited, the conversation's step
    // may have stopped with its answer recorded but undelivered, which this
    // item must withdraw. Counted as a waiting send so the runner's next turn
    // yields meanwhile; after the await the drain's occupancy checks run
    // again — whoever took the session re-arms the drain when done.
    // Story 59.4 (AC5): another input's machine item (it carries its source)
    // is judged the same way; a report or continuation is never recorded.
    const interjectionSource: RunnerInterjectionSource | undefined =
      nextItem.origin === undefined ? { by: 'person', via: 'queued' }
        : nextItem.origin === 'machine' ? nextItem.interjectionSource : undefined;
    if (interjectionSource && sharedSessionOwnershipLedger.isOwned(sessionId)) {
      userSendsWaiting.set(sessionId, (userSendsWaiting.get(sessionId) ?? 0) + 1);
      let recorded: boolean;
      try {
        recorded = (await recordInterjectionCause(sessionId, nextItem.id, interjectionSource)).ok;
      } finally {
        const left = (userSendsWaiting.get(sessionId) ?? 1) - 1;
        if (left > 0) userSendsWaiting.set(sessionId, left);
        else userSendsWaiting.delete(sessionId);
      }
      const stillQueued = chainState.get(sessionId)?.includes(nextItem) ?? false;
      if (!recorded && stillQueued) {
        // Kept out of the conversation as a failed item — visible in the
        // chain panel, sendable again (hard constraint 4).
        nextItem.status = 'failed';
        try {
          await persistChainFailure(sessionId, nextItem);
          const failItems = chainState.get(sessionId);
          if (failItems) chainState.set(sessionId, failItems.filter((item) => item.id !== nextItem.id));
        } catch (persistErr) {
          log.error(`Failed to persist chain failure for session ${sessionId}:`, persistErr);
        }
        // The item never reached the conversation: what was queued behind it waits (#53).
        haltChainOnFailure(sessionId, { cause: 'item', failedItemId: nextItem.id }, 'its interjection could not be recorded');
        broadcastChainUpdate(sessionId);
        if (!activeStreams.has(sessionId) && chainState.get(sessionId)?.some((item) => item.status === 'pending')) {
          scheduleChainDrain(sessionId, lang);
        } else {
          cleanupChainIfIdle(sessionId);
        }
        return;
      }
      if (!stillQueued || chainDrainGeneration.get(sessionId) !== gen || activeStreams.has(sessionId) || runnerTurnHolds.has(sessionId)) {
        if (nextItem.status === 'sending') nextItem.status = 'pending';
        broadcastChainUpdate(sessionId);
        log.info(`[CHAIN-DRAIN] item handed back after the interjection record (session taken meanwhile): sessionId=${sessionId}, itemId=${nextItem.id.slice(0, 8)}`);
        return;
      }
    }

    const abortController = new AbortController();
    let stream: ActiveStream | undefined;
    // Story 46.1: success and cancel both converge on status 'sent', so the
    // finally can't classify from item status — hoist the try path's success
    // confirmation instead (a canceled/failed attempt leaves it false and the
    // stream flags + abort reason distinguish aborted/timeout/error).
    let drainTurnSucceeded = false;
    try {
      // Debug: synthetic failure injection for retry tests (G-02-02).
      // Throws before creating the stream so the retry path is exercised cleanly.
      if (consumeChainDrainFailureInjection(sessionId)) {
        throw new Error('Injected chain drain failure (debug)');
      }
      // Create headless stream inside try — if this throws, sending status is recovered below
      const headless = createHeadlessStream(sessionId, abortController);
      stream = headless.stream;
      // BS-46: an item a person queued is that person's turn; any other item is not.
      stream.personTurn = nextItem.byPerson === true;
      if (nextItem.permissionCap !== undefined) stream.foreignPermissionMode = true;
      if (nextItem.runnerSettings) stream.runnerSettings = true;
      if (nextItem.scheduled) stream.scheduledTurn = true;
      if (nextItem.scheduleNotice) stream.scheduleNotice = nextItem.scheduleNotice;
      stream.chainItemId = nextItem.id;
      // Before the hydration await below: a join meanwhile reads this item's pick.
      stream.claudeSelection = explicitClaudeSelectionOf(nextItem);
      log.info(`[CHAIN-DRAIN] headless stream created: sessionId=${sessionId}, socketsInRoom=${stream.sockets.size}`);

      // Resolve projectSlug async (fire-and-forget) — same pattern as chat:send
      const projectLookup = projectService.findProjectByPath(workingDirectory);
      projectLookup.then((project) => {
        if (project && stream!.status === 'running' && activeStreams.get(stream!.sessionId) === stream) {
          sessionProjectMap.set(stream!.sessionId, project.projectSlug);
          triggerDashboardStatusChange(project.projectSlug);
        }
      }).catch((err) => {
        log.warn(`[CHAIN-DRAIN] failed to resolve projectSlug for dashboard: sessionId=${sessionId}, dir=${workingDirectory}`, err);
      });

      emitStreamChange(sessionId, true, sessionProjectMap.get(sessionId) ?? null);
      await hydrateSessionBuffer(
        sessionId,
        sessionProjectMap.get(sessionId) ?? (await projectLookup.catch(() => null))?.projectSlug,
      );
      const drainSuccess = await handleChatSend(
        stream,
        { content: nextItem.content, workingDirectory, sessionId, resume: chainResumableSessions.has(sessionId) || undefined, permissionMode, model, modelExplicit, ...(modelDefault ? { modelDefault } : {}), effort, effortExplicit, ...(effortDefault ? { effortDefault } : {}), codexSandboxPolicy, codexApprovalPolicy, codexEffort, codexServiceTier, ...(codexPolicyCap ? { codexPolicyCap } : {}), ...(images?.length ? { images } : {}), ...(provider ? { provider } : {}), ...(nextItem.humanLanguage ? { humanLanguage: nextItem.humanLanguage } : {}) },
        abortController,
        lang
      );
      // A first turn can replace its provisional id with the provider's real id.
      // All remaining drain bookkeeping belongs to that same, now-confirmed session.
      sessionId = stream.sessionId;
      if (!drainSuccess) throw new Error('handleChatSend returned false');
      // SR-B v2 #3: the SDK ends a limit / 529 / billing failure as an error RESULT, which
      // handleChatSend returns as a send — the item was dropped as 'sent' and the next one
      // ran without its result. It failed: the same path as a thrown failure (the other
      // engine took it / retry / failed item), as the CLI and Codex paths already go.
      if (stream.endedInErrorResult) throw new Error('turn ended in an error result');
      // Background tasks pending at end_turn hold the chain too — advancing
      // now would start the next item while this one is still working.
      // (markMainEnded here for the same reason as the chat:send path: the
      // browser onComplete replacement swallows the streamCallbacks-level one.)
      stream.backgroundTracker?.markMainEnded();
      // Story 47.2 (AC3): this is the ONE hold call site that gates on `isWaiting`
      // directly instead of shouldWaitForBackgroundTasks — i.e. it does not even look at
      // the stop flags on entry. It needs no separate entry gate: the poller's stop check
      // sits at the TOP of its loop, before the first sleep, so passing `keepRunning`
      // covers the entry case too. Left as-is deliberately, so this is not re-discovered
      // as a defect.
      if (stream.backgroundTracker?.isWaiting) {
        const drainBgSlug = sessionProjectMap.get(sessionId) ?? null;
        const drainStream = stream;
        await waitForBackgroundTasks(stream.backgroundTracker, sessionId, drainBgSlug, abortController.signal, stream.streamCallbacks,
          () => shouldContinueBackgroundWait(!!drainStream.userInterrupted, !!drainStream.timedOut),
          () => drainStream.pendingPermissions.size > 0,
          drainStream.backgroundWatchdogMs);
      }
      // Success: mark as 'sent' and remove from chain
      drainTurnSucceeded = true;
      nextItem.status = 'sent';
      chainResumableSessions.add(sessionId);
      log.info(`[CHAIN-DRAIN] item completed successfully: sessionId=${sessionId}, itemId=${nextItem.id.slice(0, 8)}`);
      const currentItems = chainState.get(sessionId);
      if (currentItems) {
        chainState.set(sessionId, currentItems.filter(item => item.id !== nextItem.id));
      }
      // The auto-resume continuation went through a stopped chain and did its work: the
      // chain goes on, as after a person's "continue" (#53).
      if (nextItem.resumesHalt) releaseChainHalt(sessionId, 'the auto-resume continuation succeeded');
      broadcastChainUpdate(sessionId);
    } catch (err) {
      if (stream) sessionId = stream.sessionId;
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
      } else if (stream?.fallbackOutcome && await stream.fallbackOutcome) {
        // BS-46: the item's message went to the other engine's new conversation —
        // it is delivered there. Retrying it here would do the work twice.
        nextItem.status = 'sent';
        const movedItems = chainState.get(sessionId);
        if (movedItems) {
          chainState.set(sessionId, movedItems.filter(item => item.id !== nextItem.id));
        }
        log.info(`[CHAIN-DRAIN] item ${nextItem.id.slice(0, 8)} went to the other engine — not retried here: sessionId=${sessionId}`);
        // It did not run in THIS conversation — what was queued here after it waits (#53).
        // Nothing is left here to send again: the stop offers "continue" only.
        haltChainOnFailure(sessionId, { cause: 'item' }, 'its message went to the other engine');
        await noticeChainItemFailed(stream, sessionId, nextItem, err, lang);
      } else if (stream?.serverClosing) {
        // RU-02 v2 verify11 신규-A: the server's shutdown closed the engine under this attempt.
        // Nothing failed — no retry count, no failed item, no notice; it stays queued.
        nextItem.status = 'pending';
        log.info(`[CHAIN-DRAIN] item ${nextItem.id.slice(0, 8)} ended by the server's shutdown — kept queued, not retried: sessionId=${sessionId}`);
      } else {
        // On error: increment retry count and persist failure if max retries exceeded.
        // A failed attempt that already used a tool is never retried (the BS-46 rule
        // for the engine fallback): its message may already have acted — files
        // written, commands run — and a resend would do that work again. It is kept
        // as a failed item instead, sendable again from the queue panel by a person.
        // So is a failure a resend would only meet again (an unknown model, an invalid
        // request, authentication, a usage limit, a refused start or send): each attempt
        // writes the message and its error answer into the conversation (RU-01.2.1 v2 #49 —
        // Q42 ⓐ). A failure with no recorded kind (thrown before the engine, a timeout)
        // keeps its retries.
        const retries = (nextItem.retryCount || 0) + 1;
        nextItem.retryCount = retries;
        const actedBeforeFailing = (stream?.turnToolCalls ?? 0) > 0;
        const failsAgain = stream?.refusedBeforeTurn === true
          || (stream?.turnFailure !== undefined && !isFailureWorthRetrying(stream.turnFailure));
        if (retries >= CHAIN_MAX_RETRIES || actedBeforeFailing || failsAgain) {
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
          log.error(actedBeforeFailing
            ? `Chain item ${nextItem.id} failed after using tools (attempt ${retries}) — not retried, for session ${sessionId}:`
            : failsAgain && retries < CHAIN_MAX_RETRIES
              ? `Chain item ${nextItem.id} failed with an error a resend meets again (attempt ${retries}, ${stream?.refusedBeforeTurn ? 'refused before the turn' : stream?.turnFailure?.kind}) — not retried, for session ${sessionId}:`
              : `Chain item ${nextItem.id} failed after ${CHAIN_MAX_RETRIES} retries for session ${sessionId}:`, err);
          // A failure for good (not an attempt a retry follows): the items behind it would run
          // on its missing result — they wait for a person (#53, owner answer Q48 ⓑ).
          haltChainOnFailure(sessionId, { cause: 'item', failedItemId: nextItem.id }, 'a queued item failed');
          await noticeChainItemFailed(stream, sessionId, nextItem, err, lang);
        } else if (nextItem.status === 'sending') {
          // A retry follows: the attempt's held error notice is dropped with its stream.
          nextItem.status = 'pending';
        }
        log.error(`Chain drain error for session ${sessionId} (attempt ${retries}):`, err);
      }
      broadcastChainUpdate(sessionId);
    } finally {
      // Safety net: ensure item is never left stuck in 'sending'
      if (nextItem.status === 'sending') {
        log.warn(`[CHAIN-DRAIN] finally: item still in 'sending', resetting to 'pending': sessionId=${sessionId}, itemId=${nextItem.id.slice(0, 8)}`);
        nextItem.status = 'pending';
        broadcastChainUpdate(sessionId);
      }

      if (stream) {
        stream.status = 'completed';
        settleStreamTurn(stream); // Story 53.1: turn over — release the ledger observation
        const isCurrentStream = activeStreams.get(sessionId) === stream;
        log.info(`[CHAIN-DRAIN] finally: sessionId=${sessionId}, streamCompleted=true, isCurrentStream=${isCurrentStream}`);
        if (isCurrentStream) {
          const remaining = chainState.get(sessionId);
          const remainingPending = remaining?.filter(item => item.status === 'pending').length ?? 0;
          log.info(`[CHAIN-DRAIN] finally: cleaning up stream, remainingItems=${remaining?.length ?? 0}, remainingPending=${remainingPending}`);
          const chainEndSlug = sessionProjectMap.get(sessionId) ?? null;
          await completeBufferAndBroadcast(sessionId, chainEndSlug, stream, lang);
          // Story 46.1: a drain attempt IS a turn — record it after the flush.
          // A retry that later succeeds overwrites this with 'success'.
          recordTurnEnd(stream, drainTurnSucceeded, abortController.signal, chainEndSlug);
          // Re-check after the async flush — a manual chat:send may have replaced
          // this stream during JSONL polling (chat:send finally mirror). Cleaning
          // up would corrupt the replacement; its own finally picks the chain up.
          if (activeStreams.get(sessionId) !== stream && activeStreams.has(sessionId)) {
            log.info(`[CHAIN-DRAIN] finally: stream replaced after completeBufferAndBroadcast for ${sessionId}, skipping cleanup`);
          } else {

          cleanupStream(sessionId, stream);
          emitStreamChange(sessionId, false, chainEndSlug, stream.startedAt);
          // Persist per-session permission mode before cleanup.
          // Story 41.3 (chat:send finally mirror): skip for codex — permission
          // mode is a Claude axis; the codex engine stores it inert.
          const chainFinalMode = turnEndPermissionModeToPersist(stream);
          if (chainFinalMode) await persistSessionPermissionMode(sessionId, chainFinalMode, undefined, 'chain-turn-end');
          const endProjectSlug = sessionProjectMap.get(sessionId);
          if (endProjectSlug) {
            // Update sessions-index.json so list queries see this turn's activity —
            // without this a chain-injected turn (e.g. a 46.2 completion note waking
            // the parent) leaves the session sorted by its PRE-turn modified time,
            // so the wake never surfaces in the session list order (chat:send
            // finally mirror, provider-routed like Story 41.3).
            if (stream.provider === 'codex') {
              const endSessionService = new SessionService();
              endSessionService
                .getCodexRolloutPath(endProjectSlug, sessionId)
                // A locate failure (store unreadable — RU-14 verify 신규-1)
                // must not skip the turn-end record update; the path cache
                // just stays empty this round.
                .catch(() => null)
                .then((rolloutPath) =>
                  endSessionService.updateCodexSessionTurnEnd(endProjectSlug, sessionId,
                    rolloutPath ? { codexRolloutPath: rolloutPath } : undefined)
                )
                .catch((err) => {
                  log.warn(`[CHAIN-DRAIN] failed to update codex session record: project=${endProjectSlug} session=${sessionId}`, err);
                });
            } else {
              new SessionService().updateSessionIndex(endProjectSlug, sessionId).catch((err) => {
                log.warn(`[CHAIN-DRAIN] failed to update session index: project=${endProjectSlug} session=${sessionId}`, err);
              });
            }
            triggerDashboardStatusChange(endProjectSlug);
            // A stream opened during the permission-mode write above (a follow-up card raised
            // again, a new send) owns the project link now — leave it (SR-A v2 verify6 신규-B).
            if (!activeStreams.has(sessionId)) sessionProjectMap.delete(sessionId);
          }

          // Continue draining or clean up — browser state is irrelevant. Read the
          // chain NOW, not the array taken before the flush: a clear / remove during
          // the awaits above replaced it with a new array, and an item added after
          // that (while this stream still looked active, so it booked no drain of
          // its own) would otherwise wait with nothing to run it.
          const pendingNow = chainState.get(sessionId);
          if (stream.serverClosing) {
            // RU-02 v2 verify11 신규-A: the server is going down — no new turn is started.
            log.info(`[CHAIN-DRAIN] finally: server shutting down, no next drain for sessionId=${sessionId}`);
          } else if (pendingNow && pendingNow.some(item => item.status === 'pending')) {
            log.info(`[CHAIN-DRAIN] finally: scheduling next drain for sessionId=${sessionId}`);
            scheduleChainDrain(sessionId, lang);
          } else {
            log.info(`[CHAIN-DRAIN] finally: no more pending items, cleaning up chain for sessionId=${sessionId}`);
            cleanupChainIfIdle(sessionId);
          }

          } // end re-check else (stream not replaced after await)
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

// ── ISSUE-161: runner ↔ user turn ORDERING ──────────────────────────────────
// A runner turn and a user turn on one session never overlap, and neither
// reads the other's result: the runner claims the session only when no stream
// is on it and no queued item is runnable (a waiting user goes first), and a
// runner send HOLDS the session from its claim until its answer is collected,
// so a queued turn cannot land between the runner's turn end and its harvest.

/** Sessions a runner send holds between its claim and its answer collection
 * (a count — release is per hold). */
const runnerTurnHolds = new Map<string, number>();

/** User sends waiting out a runner hold (see chat:send) — the runner's next
 * turn yields to them as it does to a queued item. */
const userSendsWaiting = new Map<string, number>();

/** The chain drain's admission judgment — shared with the runner's yield
 * check so the runner steps aside for exactly the items the drain would run.
 * Story 59.4 (detail 11): only the run's OWN input waits — an item a runner
 * turn of the tree that holds the conversation queued stays until that tree
 * lets go (the runner never waits for it: no self-deadlock). Everything else
 * — a person's, a report, another conversation's AI, a schedule, another
 * tree's item — takes its turn like a person's item.
 * RU-01.2.1 v2 #53: a chain a failure stopped admits nothing but the auto-resume's
 * continuation — every place that books a drain, and the runner's yield (it does not wait
 * behind items only a person can release), follow this one gate. */
function chainItemAdmitted(sessionId: string, item: InternalChainItem): boolean {
  // Story BS-53: a safe-restart plan holds every queued item until after the restart.
  if (restartHold) return false;
  if (chainHalts.has(sessionId) && !item.resumesHalt) return false;
  return item.runnerTree === undefined || sharedSessionOwnershipLedger.ownerOf(sessionId)?.instanceId !== item.runnerTree;
}

/** A queued item the drain would run right now. */
function hasRunnableChainItem(sessionId: string): boolean {
  return chainState.get(sessionId)?.some((item) => item.status === 'pending' && chainItemAdmitted(sessionId, item)) ?? false;
}

/** SR-B v2 #11: conversations whose files are being rewound → the project folder. A
 * rewind runs an engine on the conversation's transcript and rewrites project files for
 * seconds; it occupies the conversation like a turn does — the turn funnel refuses a new
 * turn, the drain and the runner wait for it, a relocation counts it, a second rewind is
 * refused. Entered synchronously with the rewind's own busy check. */
const sessionRewinds = new Map<string, string>();

/** The runner may take the session's next turn: nothing occupies it — no
 * stream, running OR still flushing its end (the drain's own occupancy test),
 * no file rewind (SR-B v2 #11) — and no person's turn is waiting to go first
 * (a queued item, or a send waiting out the previous runner hold). */
export function isSessionFreeForRunner(sessionId: string): boolean {
  return !activeStreams.has(sessionId) && !sessionRewinds.has(sessionId) && !userSendsWaiting.has(sessionId) && !hasRunnableChainItem(sessionId);
}

/** The turn in flight on the session is the runner's own — not a person's
 * (ISSUE-161: only the runnerTurn mark tells the two apart). The MCP guards
 * (spawn, runner wait, project ask) ask it of the CALLING session, whose turn
 * runs while its tool call does (2026-10-09). No stream at all — a call that
 * outlived its turn — reads as the runner's: a machine's call is never
 * mistaken for a person's. Story 59.2 (AC6): a runner turn a person steered
 * into reads as that person's — the call may be answering them. */
export function isRunnerOwnTurnInFlight(sessionId: string): boolean {
  const stream = activeStreams.get(sessionId);
  return stream === undefined || (stream.runnerTurn === true && !stream.interjectedTurn);
}

/**
 * Story 64.2 (SM decision 2): is there a person behind a Hammoc tool call from `sessionId` —
 * someone a human confirmation card can be raised for? Not when the turn in flight is an
 * unattended query, a run-level runner turn, the runner's own turn (a steered one is the
 * person's — 59.2) or a turn the prompt schedule fired. With no stream (a call that outlived
 * its turn — 64.1's background call), a conversation a run holds reads as the runner's, the
 * isRunnerOwnTurnInFlight rule; any other conversation is a person's.
 */
export function callerHasPerson(sessionId: string): boolean {
  const stream = activeStreams.get(sessionId);
  if (stream) {
    if (stream.unattended || stream.denyApprovals || stream.scheduledTurn) return false;
    return !(stream.runnerTurn === true && !stream.interjectedTurn);
  }
  return getSessionRunnerOwner(sessionId) === undefined;
}

// ── Story 59.2: a person's input into a conversation a script run holds ─────
// is recorded as an interjection BEFORE it reaches the engine or the queue
// (ISSUE-166 detail 1): the run's step in progress there stops at its end and
// is asked again on the person's resume. A conversation no run holds skips
// all of it — no hub call, no await (the ledger lookup is synchronous).

/** Record a person's input into a held conversation. true = hand it on;
 * false = the record could not be written — keep the message out (back to
 * the sender's input box, hard constraint 4). `via` (Story 59.3) is shown
 * with the stop: steered into the running turn, or queued behind it. */
async function recordPersonInterjection(sessionId: string, causeId: string, via: RunnerInterjectionVia): Promise<boolean> {
  return (await recordInterjectionCause(sessionId, causeId, { by: 'person', via })).ok;
}

/** Whether an input may be handed on. ok:false without `consentRequired` =
 * a record failed (keep the message out); with it = the caller asked for
 * consent and a step is in progress there — nothing was recorded (Story
 * 60.2, AC6). `label` names the run, `running` whether it would stop (else
 * it is already stopped and the step's answer would be voided). */
export type InterjectionRecordResult =
  | { ok: true }
  | { ok: false; consentRequired?: { label: string; running: boolean } };

/** Record one input into a held conversation under `source` (Story 59.4 —
 * a person's, another conversation's AI, a schedule). Same verdicts as
 * recordPersonInterjection, plus the consent refusal. */
async function recordInterjectionCause(
  sessionId: string,
  causeId: string,
  source: RunnerInterjectionSource,
  requireConsent?: boolean,
): Promise<InterjectionRecordResult> {
  try {
    const outcome = requireConsent
      ? await scriptRunnerHub.recordInterjection(sessionId, causeId, source, { requireConsent })
      : await scriptRunnerHub.recordInterjection(sessionId, causeId, source);
    if (outcome.status === 'consent-required') {
      return { ok: false, consentRequired: { label: sessionOwnerLabel(sessionId), running: outcome.running } };
    }
    if (outcome.status === 'write-failed') {
      log.warn(`[INTERJECTION] record failed (${outcome.failedRecord}) on ${sessionId} cause=${causeId} — message kept out`);
      return { ok: false };
    }
    if (outcome.status === 'recorded') {
      log.info(`[INTERJECTION] recorded on ${sessionId} cause=${causeId} steps=${outcome.steps.length}`);
    }
    return { ok: true };
  } catch (err) {
    // The member could not even be reached (attach failed) — same as a
    // failed record: nothing proves the run will not read a mixed answer.
    log.warn(`[INTERJECTION] record threw on ${sessionId} cause=${causeId}: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false };
  }
}

/**
 * Story 59.4: a machine input (another conversation's AI, a schedule) about to
 * be queued into a conversation a run holds — one cause per item, under the
 * ids the caller then pushes with. ok:false = a record failed: the causes this
 * call already wrote are withdrawn and the caller must not queue the items
 * (it reports the failure — hard constraint 4). The caller runs its checks
 * that could refuse the push BEFORE this, and withdraws the causes with
 * withdrawInterjections if the push is refused after it (no false stop).
 *
 * Story 60.2 (AC6): `requireConsent` holds every cause to consent — each is
 * then either no interjection or refused before anything is written, so a
 * consent refusal leaves nothing to withdraw.
 */
export async function recordQueuedInterjections(
  sessionId: string,
  causeIds: readonly string[],
  source: RunnerInterjectionSource,
  opts?: { requireConsent?: boolean },
): Promise<InterjectionRecordResult> {
  for (const [index, causeId] of causeIds.entries()) {
    const result = await recordInterjectionCause(sessionId, causeId, source, opts?.requireConsent);
    if (!result.ok) {
      if (!result.consentRequired) withdrawInterjections(sessionId, causeIds.slice(0, index));
      return result;
    }
  }
  return { ok: true };
}

/** Story 59.4: causes recorded for items that never reached the queue leave
 * the run's pause request — the dropped-steer path (hard constraint 3). */
export function withdrawInterjections(sessionId: string, causeIds: readonly string[]): void {
  dropPersonInterjections(sessionId, causeIds.map((id) => ({ id })));
}

/** Story 59.4 (AC1): a runner turn's snippet tail is the run's own input —
 * marked with the tree that holds the conversation, so it waits for that
 * tree's release. Its source names this conversation's AI, should another
 * tree hold the conversation by the time it drains. An interjected turn's
 * tail would be the person's (none arises — a steer resolves no snippet). */
function tailMachineFields(stream: ActiveStream): Pick<InternalChainItem, 'origin' | 'runnerTree' | 'runnerTreePending' | 'runnerSettings' | 'interjectionSource'> {
  if (stream.interjectedTurn) return {};
  const runnerTree = sharedSessionOwnershipLedger.ownerOf(stream.sessionId)?.instanceId;
  return {
    origin: 'machine',
    ...(runnerTree ? { runnerTree } : { runnerTreePending: true as const }),
    // It replays the runner turn's run-level mode and Codex axes (RU-01.2.1 v2 verify6).
    runnerSettings: true,
    interjectionSource: { by: 'agent', via: 'queued', callerSessionId: stream.sessionId },
  };
}

/** Story 59.4: a run took the conversation — runner-turn tails queued there
 * before it did (its own spawn turn's) become that tree's own input. */
function pinRunnerTails(sessionId: string, treeRoot: string): void {
  for (const item of chainState.get(sessionId) ?? []) {
    if (item.runnerTreePending && item.status === 'pending') {
      item.runnerTree = treeRoot;
      delete item.runnerTreePending;
    }
  }
}

/** Engine-dropped steers leave the run's pause request (AC5) — synchronous,
 * so the cause is gone before the runner collects the step's answer. */
function dropPersonInterjections(sessionId: string, steers: ReadonlyArray<{ id: string }>): void {
  if (steers.length === 0 || !sharedSessionOwnershipLedger.isOwned(sessionId)) return;
  for (const steer of steers) scriptRunnerHub.dropInterjection(sessionId, steer.id);
}

/**
 * A turn's steers at its end — both turn paths call it (the chat send's finally, a
 * runner resume leg's finally — Story 59.2: a runner turn is steered like any other).
 *
 * Story BS-32: steers the turn dropped unexecuted (the engine closed before taking
 * them — a stop with queued steers — or the turn sealed with them still queued) go out
 * as `steer:dropped` through the stream buffer, so every viewer and a reconnecting tab
 * gets it in order and BEFORE the turn-end messages; the sending tab restores the text
 * into its input, the others show the card. Story 59.2 (AC5): their interjection causes
 * leave the run's pause request.
 *
 * RU-01.1.1 v2 #16: `unansweredTakenSteers` — steers the engine took that the turn,
 * ending on a reply (the caller excludes an error result and a stop), never answered.
 * They are in the record, so handing their text back would send them twice — a turn
 * error card says so instead. The card is the turn's own error RESULT (`result:error`),
 * not a turn-killing `error`: the turn ended on its reply and its turn-end messages
 * follow, so the client must keep the turn's state for them — an `error` ends the turn
 * there and clears the dropped-steer list the turn end builds its "not executed" card
 * from (RU-01.1.1 verify18 신규-B) and the sending tab's own-steer list the restore reads
 * (verify17 신규-A). It goes after `steer:dropped`, like the turn's other output.
 */
export function reportDroppedSteers(stream: ActiveStream, unansweredTakenSteers = 0, lang = 'en'): void {
  const emit = createStreamEmit(stream);
  const dropped = stream.chatService?.takeDroppedSteers?.() ?? [];
  if (dropped.length > 0) {
    log.info(`[STEER] ${dropped.length} steer(s) dropped unexecuted on ${stream.sessionId} — notifying viewers`);
    emit('steer:dropped', { sessionId: stream.sessionId, steers: dropped });
    dropPersonInterjections(stream.sessionId, dropped);
  }
  if (unansweredTakenSteers > 0) {
    emit('result:error', { subtype: 'error', result: i18next.getFixedT(lang)('ws.error.steerUnanswered'), sessionId: stream.sessionId });
  }
}

/** Claim the session's next turn for the runner in ONE synchronous step —
 * the free check and the stream registration with no await between, so no
 * user send or drain can slip in. null = not free; poll again. */
export function claimRunnerTurn(
  sessionId: string,
  abortController: AbortController,
  projectSlug?: string,
): ReturnType<typeof createHeadlessStream> | null {
  if (!isSessionFreeForRunner(sessionId)) return null;
  const claimed = createHeadlessStream(sessionId, abortController, projectSlug);
  claimed.stream.runnerTurn = true;
  lastTurnErrorStore.forget(sessionId);
  return claimed;
}

/** Hold the session for a runner send until its answer is collected. The
 * returned release is idempotent; the last release hands the session to a
 * waiting queued turn. */
export function holdRunnerTurn(sessionId: string): () => void {
  runnerTurnHolds.set(sessionId, (runnerTurnHolds.get(sessionId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (runnerTurnHolds.get(sessionId) ?? 1) - 1;
    if (left > 0) {
      runnerTurnHolds.set(sessionId, left);
      return;
    }
    runnerTurnHolds.delete(sessionId);
    if (!activeStreams.has(sessionId) && hasRunnableChainItem(sessionId)) {
      scheduleChainDrain(sessionId, 'en');
    }
  };
}

let permissionRequestCounter = 0;

/**
 * Append one event to the stream's replay buffer. A streaming tool input is
 * re-sent whole every 200ms while it grows, so a large Write leaves hundreds of
 * superseded snapshots — on a long turn they reached hundreds of MB and a join's
 * replay outgrew both the WebSocket frame cap and the browser. Replay shallow-
 * merges a tool's updates in order, so consecutive updates of one tool are
 * folded into its first entry. Any event that also touches that tool's input
 * (its tool:call, a permission:request carrying its input) or ends the turn
 * closes the fold, so the merge never jumps over an event replay depends on.
 */
export function bufferStreamEvent(stream: ActiveStream, event: string, data: unknown): void {
  const ts = Date.now();
  if (event === 'tool:call' || event === 'permission:request') {
    stream.turnToolCalls = (stream.turnToolCalls ?? 0) + 1;
  }
  if (event === 'tool:input-update') {
    const { toolCallId, input } = data as { toolCallId: string; input: Record<string, unknown> };
    const index = (stream.inputUpdateIndex ??= new Map());
    const at = index.get(toolCallId);
    if (at !== undefined) {
      const prev = stream.buffer[at];
      const prevInput = (prev.data as { input: Record<string, unknown> }).input;
      stream.buffer[at] = { event, data: { toolCallId, input: { ...prevInput, ...input } }, ts: prev.ts };
      return;
    }
    index.set(toolCallId, stream.buffer.length);
  } else if (stream.inputUpdateIndex?.size) {
    if (event === 'message:complete') {
      stream.inputUpdateIndex.clear();
    } else if (event === 'tool:call') {
      stream.inputUpdateIndex.delete((data as { id: string }).id);
    } else if (event === 'permission:request') {
      stream.inputUpdateIndex.delete((data as { toolCall: { id: string } }).toolCall.id);
    }
  }
  stream.buffer.push({ event, data, ts });
}

/** The card the client draws for this event, if it is a turn's error card —
 *  useStreaming's rule: `result:error` as-is, `error` as a generic card. A
 *  rewind warning is not one: its turn goes on. */
function turnErrorCardOf(event: string, data: unknown): ResultErrorCard | null {
  if (event === 'result:error') return data as ResultErrorCard;
  if (event !== 'error' || !data || typeof data !== 'object') return null;
  const { code, message, codexWriterLock } = data as { code?: unknown; message?: unknown; codexWriterLock?: CodexWriterLockInfo };
  if (code === 'REWIND_WARNING' || typeof message !== 'string') return null;
  return { subtype: 'error', result: message, ...(codexWriterLock ? { codexWriterLock } : {}) };
}

/**
 * RU-08 v2 #19: the error card of a send a Codex writer lock refused — who holds
 * the lock (looked up only here, on the error path) and how to free it. The
 * person's own send is kept for the card's quit-and-resend; a send that ran into
 * the lock right after one means the program took it back (default ⑴).
 */
async function codexWriterLockCard(
  stream: ActiveStream,
  threadId: string,
  detail: string,
  t: ReturnType<typeof i18next.getFixedT>,
): Promise<{ message: string; info: CodexWriterLockInfo }> {
  const holder = await codexWriterLockService.findHolder(threadId);
  const reacquired = codexWriterLockService.wasJustResent(stream.sessionId);
  const canResend = !!stream.resendPayload && !PROVISIONAL_STREAM_KEY_RE.test(stream.sessionId);
  if (canResend) codexWriterLockService.rememberBlockedSend(stream.sessionId, threadId, stream.resendPayload);
  return {
    message: codexWriterLockMessage(holder, reacquired, t),
    info: { sessionId: stream.sessionId, holder, canResend, ...(reacquired ? { reacquired: true } : {}), detail },
  };
}

/** The writer-lock card's text for this holder — the refusal's and the retry's rewrite (verify38 #41). */
function codexWriterLockMessage(
  holder: CodexWriterLockHolder | null,
  reacquired: boolean,
  t: ReturnType<typeof i18next.getFixedT>,
): string {
  if (!holder) return t('ws.codexWriterLock.unknown');
  if (holder.kind === 'hammoc') return t('ws.codexWriterLock.hammoc');
  const program = t(`ws.codexWriterLock.holder.${holder.kind}`);
  return t(reacquired ? 'ws.codexWriterLock.reacquired' : 'ws.codexWriterLock.held', { program });
}

/**
 * RU-08 v2 verify38 #41: a quit-and-resend that found another holder (`changed`, `reacquired`)
 * rewrites the conversation's saved writer-lock card to that holder — a tab that opens the
 * conversation later starts from the saved card, and must not confirm a process that is gone.
 * Only while the refused send the card stands on is still the kept one: a new turn clears the
 * saved card and the kept send in one synchronous step, and the check below runs in one
 * synchronous step with the write, so the write never lands after that clear.
 */
async function rewriteSavedWriterLockCard(
  sessionId: string,
  holder: CodexWriterLockHolder,
  reacquired: boolean,
  t: ReturnType<typeof i18next.getFixedT>,
): Promise<void> {
  const kept = codexWriterLockService.blockedSendOf(sessionId);
  if (!kept) return;
  const saved = await lastTurnErrorStore.read(sessionId);
  const info = saved?.codexWriterLock;
  if (!saved || info?.sessionId !== sessionId || codexWriterLockService.blockedSendOf(sessionId) !== kept) return;
  const { reacquired: _was, ...rest } = info;
  lastTurnErrorStore.remember(sessionId, {
    ...saved,
    result: codexWriterLockMessage(holder, reacquired, t),
    codexWriterLock: { ...rest, holder, ...(reacquired ? { reacquired: true } : {}) },
  });
}

/** The send payloads of the writer-lock card's resends, with the resend each one is. */
const resendOfPayload = new WeakMap<object, CodexWriterLockResend>();
/** verify41: what each resend took out of its conversation's saved draft, for a refusal of it to put back. */
const draftTakenByResend = new WeakMap<CodexWriterLockResend, { projectSlug: string; change: ResentDraftChange }>();

/**
 * RU-01.2.1 v2 verify40 신규-A: a refusal handed `data` back to `sender` before it reached
 * the conversation. When it is a card's resend, the input boxes that took their copy back
 * for it (any tab or device) get it back too — the refusal itself reaches only `sender`
 * (everyone, when `sender` is gone).
 */
function noteResendRefused(data: object, sender: SocketType | undefined): void {
  const resend = resendOfPayload.get(data);
  if (!resend) return;
  resendOfPayload.delete(data);
  const back = codexWriterLockService.noteResendBack(resend.sessionId, resend.id);
  if (!back) return;
  // verify41: the saved draft gets back what this resend took out of it — the text is there
  // again even when no box held it and the tab that pressed the button is gone.
  const taken = draftTakenByResend.get(resend);
  if (taken) {
    draftTakenByResend.delete(resend);
    void projectService
      .putBackResentDraftBySlug(taken.projectSlug, resend.sessionId, taken.change)
      .catch((err) => log.warn(`[writer-lock] could not put the refused resend back in the saved draft: session=${resend.sessionId} error=${err instanceof Error ? err.message : String(err)}`));
  }
  const room = `session:${resend.sessionId}`;
  if (sender?.connected) sender.to(room).emit('codex:writer-lock:resent', back);
  else io?.to(room).emit('codex:writer-lock:resent', back);
}

/** Create a buffered emit function that buffers and broadcasts to all connected sockets */
function createStreamEmit(stream: ActiveStream) {
  // `except`: a viewer that is sent its own version of this event instead.
  return (event: string, data: unknown, except?: SocketType) => {
    // Every turn path emits through here, so this is where a session's
    // latest error card gets recorded (the next turn's start clears it).
    const errorCard = turnErrorCardOf(event, data);
    if (errorCard && !PROVISIONAL_STREAM_KEY_RE.test(stream.sessionId)) {
      lastTurnErrorStore.remember(stream.sessionId, errorCard);
    }
    // Likewise every user message handed in mid-turn (steer, Codex answer) — the newest
    // is the one the turn's answer answers.
    if (event === 'user:steered') stream.lastUserMessage = (data as { content: string }).content;
    bufferStreamEvent(stream, event, data);
    for (const sock of stream.sockets) {
      if (sock.connected && sock !== except) {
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
): Array<{ sessionId: string; firstPrompt: string; provider: EngineProvider }> {
  // provider: the engine the stream runs on — a record-less waiting row shows it
  // (RU-09.1.2 v2 verify21 신규-B, #48).
  const out: Array<{ sessionId: string; firstPrompt: string; provider: EngineProvider }> = [];
  for (const [sessionId, stream] of activeStreams.entries()) {
    if (stream.status !== 'running') continue;
    const slug = stream.projectSlug ?? sessionProjectMap.get(sessionId);
    // Key comparison, not raw ===: stream.projectSlug is encoded from the
    // client-sent working directory, whose drive-letter casing on Windows can
    // differ from the registered slug for the same project.
    if (!slug || projectSlugKey(slug) !== projectSlugKey(projectSlug)) continue;
    out.push({ sessionId, firstPrompt: stream.firstPrompt ?? '', provider: stream.provider ?? 'claude' });
  }
  return out;
}

/**
 * Get active (running) session counts grouped by project slug (in-memory, no I/O).
 * Map keys are projectSlugKey-folded — look up with projectSlugKey(slug).
 */
export function getActiveSessionCountsByProject(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [sessionId, stream] of activeStreams.entries()) {
    if (stream.status !== 'running') continue;
    // Prefer the synchronously-captured stream.projectSlug — sessionProjectMap is
    // populated async and misses streams that just started (same as meta lookup).
    const slug = stream.projectSlug ?? sessionProjectMap.get(sessionId);
    if (slug) {
      const key = projectSlugKey(slug);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Story BS-35 (AC7): what of this project is in flight right now — turns running, parked on a
 * permission prompt, or still finishing, and queued chain items. In-memory only, synchronous:
 * the relocation reads it in the same tick it enters the window.
 *
 * "Still finishing" (SR-A v2 #22): a turn reads 'completed' from the moment its engine is done,
 * yet stays registered through its turn-end flush (up to the JSONL stability ceiling) and only
 * then writes its unread mark into the project's `.hammoc` folder. A move started in that gap
 * raced the write — losing the mark, or recreating `.hammoc` at the old location. The stream
 * leaves the map in the same synchronous step that starts the write, and the write itself is
 * tracked as a guarded request (emitStreamChange), so the two together leave no gap.
 */
export function getProjectRelocationActivity(projectSlug: string): { activeTurns: number; chainItems: number } {
  const key = projectSlugKey(projectSlug);
  const inProject = (sessionId: string, fallbackSlug?: string): boolean => {
    const slug = sessionProjectMap.get(sessionId) ?? fallbackSlug;
    return slug !== undefined && projectSlugKey(slug) === key;
  };
  let activeTurns = 0;
  for (const [sessionId, stream] of activeStreams.entries()) {
    const slug = stream.projectSlug ?? sessionProjectMap.get(sessionId);
    if (slug && projectSlugKey(slug) === key) activeTurns++;
  }
  // A file rewind rewrites project files like a turn (SR-B v2 #11).
  for (const [sessionId, workingDirectory] of sessionRewinds.entries()) {
    if (!activeStreams.has(sessionId) && inProject(sessionId, encodeClaudeProjectSlug(workingDirectory))) activeTurns++;
  }
  let chainItems = 0;
  for (const [sessionId, items] of chainState.entries()) {
    for (const item of items) {
      if (item.status !== 'pending' && item.status !== 'sending') continue;
      if (inProject(sessionId, item.workingDirectory ? encodeClaudeProjectSlug(item.workingDirectory) : undefined)) {
        chainItems++;
      }
    }
  }
  return { activeTurns, chainItems };
}

/** Story BS-35: the project a session was last seen in (undefined when unknown). */
export function getSessionProjectSlug(sessionId: string): string | undefined {
  return sessionProjectMap.get(sessionId) ?? activeStreams.get(sessionId)?.projectSlug;
}

/** Story BS-35: sessions holding a resident engine registered for these projects. */
export function listProjectResidentSessions(projectSlugs: string[]): string[] {
  return engineResidency.sessionsForProjects(projectSlugs);
}

/**
 * Story BS-35 (AC11): shut down these projects' idle resident engines before their
 * folder moves; `skipped` = engines still generating (the relocation refuses the move).
 */
export async function recycleProjectResidentEngines(projectSlugs: string[]): Promise<{ recycled: string[]; skipped: string[] }> {
  return engineResidency.recycleIdleForProjects(projectSlugs, 'relocation');
}

/**
 * How long a delete waits for the turns it stopped to end — a project delete (RU-09.1.1 v2
 * #30) and a confirmed delete of a conversation waiting for an answer (RU-09.1.2 v2 #46).
 */
const STOPPED_TURN_END_WAIT_MS = 30_000;

/**
 * Stop these conversations on the Stop button's route (stopSessionTurn — parked cards
 * refused, the turn marked a user stop, queued messages dropped) and wait until the turns it
 * stopped have ended, the turn-end permission-memory writes included. What a turn writes as
 * it ends — its transcript or rollout, its permission memory — has landed when this returns,
 * so a delete that follows does not have it land after the records are gone (RU-09.1.1 v2
 * #30). The session index write a turn end fires without awaiting is not waited for here: it
 * queues on the project's index lock in the step that fires it, and the project delete removes
 * the record folder under that lock (RU-09.1.1 v2 #84). The streams are taken in the same synchronous step that starts the stops and waited
 * out by identity (a provisional stream key is re-keyed to the real id meanwhile).
 * `unfinished` = the given keys whose turn outlasted the wait. Shared by the project delete
 * and the single-conversation delete (RU-09.1.2 v2 #46).
 */
export async function stopConversationsAndAwaitTurnEnd(
  sessionIds: Iterable<string>,
  waitMs: number = STOPPED_TURN_END_WAIT_MS,
): Promise<{ stoppedTurns: number; unfinished: string[] }> {
  const streams = new Map<string, ActiveStream>();
  const ids = [...new Set(sessionIds)];
  for (const sessionId of ids) {
    const stream = activeStreams.get(sessionId);
    if (stream) streams.set(sessionId, stream);
  }
  let stoppedTurns = 0;
  for (const sessionId of ids) {
    if (stopSessionTurn(sessionId).hadRunningStream) stoppedTurns++;
  }
  const deadline = Date.now() + waitMs;
  const stillOn = () => {
    const current = new Set(activeStreams.values());
    return [...streams.entries()].filter(([, stream]) => current.has(stream)).map(([id]) => id);
  };
  while (stillOn().length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  const unfinished = stillOn();
  // A turn end starts its permission write in the step that drops the stream (see
  // persistSessionPermissionMode), so every one of them is in this set by now.
  await Promise.all([...permissionModeWrites]);
  return { stoppedTurns, unfinished };
}

/**
 * RU-09.1.1 v2 #27·#30 (owner answer ⓐ, 2026-11-06): a project delete stops what is still
 * answering there instead of refusing. Each conversation of the project with a turn or a
 * queue is stopped on the Stop button's route (stopSessionTurn — its queued messages go
 * too, the project is going), then the delete waits for those turns to end, the turn-end
 * permission writes included, and closes every resident engine of the project, generating
 * or not (a detached follow-up has no stream to stop). What a turn or an engine writes as
 * it ends — its transcript, its permission memory, its MCP-call log lines — lands before the
 * delete removes the records, never after. The turn-end session index writes are kept in order
 * by the index lock the record folder removal runs under, not by this wait (#84). A turn that
 * outlasts the wait is closed with its engine all the same.
 */
export async function stopProjectConversations(projectSlug: string): Promise<{ stoppedTurns: number; closedEngines: number }> {
  const key = projectSlugKey(projectSlug);
  const sessions = new Set<string>();
  for (const [streamKey, stream] of activeStreams.entries()) {
    const slug = stream.projectSlug ?? sessionProjectMap.get(streamKey);
    if (slug && projectSlugKey(slug) === key) sessions.add(streamKey);
  }
  for (const [sessionId, items] of chainState.entries()) {
    const workingDirectory = items.find((item) => item.workingDirectory)?.workingDirectory;
    const slug = sessionProjectMap.get(sessionId) ?? (workingDirectory ? encodeClaudeProjectSlug(workingDirectory) : undefined);
    if (items.length > 0 && slug && projectSlugKey(slug) === key) sessions.add(sessionId);
  }
  const { stoppedTurns, unfinished } = await stopConversationsAndAwaitTurnEnd(sessions);
  if (unfinished.length > 0) log.warn(`Project ${projectSlug} delete: a stopped turn did not end within ${STOPPED_TURN_END_WAIT_MS}ms — closing its engine`);
  const closed = await engineResidency.closeForProjects([projectSlug], 'project-delete');
  return { stoppedTurns, closedEngines: closed.length };
}

/**
 * Story BS-35 (AC14/AC16): point the session → project map at the slug a session's
 * records now live under. `placeOf` answers, per session, which of the two slugs to use
 * (after a success: always the new one; after a failed move: wherever the transcript is).
 */
export function relocateSessionProjectMap(fromSlug: string, toSlug: string, placeOf?: (sessionId: string) => string): void {
  const keys = new Set([projectSlugKey(fromSlug), projectSlugKey(toSlug)]);
  for (const [sessionId, slug] of [...sessionProjectMap.entries()]) {
    if (!keys.has(projectSlugKey(slug))) continue;
    sessionProjectMap.set(sessionId, placeOf ? placeOf(sessionId) : toSlug);
  }
}

/** Check if a specific session has a running active stream */
export function isSessionStreaming(sessionId: string): boolean {
  const stream = activeStreams.get(sessionId);
  return !!stream && stream.status === 'running';
}

/**
 * ISSUE-196 follow-up: some Codex conversation is running a turn here — the engine may be
 * writing its history index, which the image cleanup's index rewrite locks for its whole run.
 */
export function isAnyCodexStreamRunning(): boolean {
  for (const stream of activeStreams.values()) {
    if (stream.status === 'running' && stream.provider === 'codex') return true;
  }
  return false;
}

/**
 * RU-09.1.2 v2 #46: a running turn parked on a card that waits for a person's answer — a
 * question, a plan approval or a tool approval, any card on the turn (the decision list's
 * source, listPendingInteractions). Such a turn is not generating; it goes on only once
 * someone answers. Narrower than {@link isSessionStreaming}, which also counts it.
 */
export function isSessionAwaitingAnswer(sessionId: string): boolean {
  const stream = activeStreams.get(sessionId);
  return !!stream && stream.status === 'running' && stream.pendingPermissions.size > 0;
}

/**
 * Project-scoped streaming check (RU-05 #1 / SR-B #4): a running stream
 * counts only when it belongs to the given project. The bare
 * {@link isSessionStreaming} is project-BLIND, so "same project only"
 * existence ladders that used it let a cross-project session id pass while
 * that session was running — and the caller then planted chain items /
 * reservations carrying ITS OWN project's working directory onto the other
 * project's session. Key-folded comparison (drive-letter casing, the
 * getActiveStreamMetaByProject rule); an unknowable project reads false —
 * the sessions-index leg of the ladder still covers same-project sessions.
 */
export function isSessionStreamingInProject(sessionId: string, projectSlug: string): boolean {
  return streamBelongsToProject(activeStreams.get(sessionId), sessionProjectMap.get(sessionId), projectSlug);
}

/** Pure core of {@link isSessionStreamingInProject} — separated so the
 * judgment itself is unit-testable (the verify round found the registrar
 * suites fake the whole function, leaving the body's project comparison
 * with no test at all). */
export function streamBelongsToProject(
  stream: { status: string; projectSlug?: string } | undefined,
  mappedSlug: string | undefined,
  projectSlug: string,
): boolean {
  if (!stream || stream.status !== 'running') return false;
  const slug = stream.projectSlug ?? mappedSlug;
  return !!slug && projectSlugKey(slug) === projectSlugKey(projectSlug);
}

// Story 46.1: settled-probe tuning. EPSILON absorbs filesystem timestamp
// granularity when comparing transcript mtime against the ledger's endedAt.
// The NO_RECORD window is the conservative fallback for sessions with no
// ledger record (e.g. after a server restart) — deliberately a SMALL dedicated
// constant, not the residency idleTimeoutMs (minutes): it only bounds
// notification delay, and a restart kills worker engines with the server so
// the real risk is low.
const SETTLED_MTIME_EPSILON_MS = 1000;
const SETTLED_NO_RECORD_WINDOW_MS = 30_000;

/**
 * How long to wait before re-asking a transcript that could not be read as a
 * stable snapshot. Long enough for an in-flight append to land (the turn-end
 * file-stability poll works in ~500ms steps), short enough that a completion
 * report is never perceptibly late. The no-record window computes its own,
 * longer delay from how much of the window is left.
 */
const SETTLED_UNREADABLE_RETRY_MS = 1000;

/**
 * Chunk size for {@link lastTranscriptActivityMs}'s backward scan, and the
 * total it is willing to scan before giving up. One chunk usually spans the
 * trailing metadata lines plus the last conversation record, but a single
 * JSONL record can exceed it (huge tool results), so the scan keeps stepping
 * backward — bounded, because an unreadable answer keeps the settled guard ON
 * and an unbounded scan of a corrupt file would be worse than that.
 */
const TRANSCRIPT_SCAN_CHUNK_BYTES = 64 * 1024;
const TRANSCRIPT_SCAN_MAX_BYTES = 4 * 1024 * 1024;

/**
 * What {@link lastTranscriptActivityMs} needs to prove it read ONE unchanging
 * file: identity plus extent. `dev`/`ino` are the decisive pair — size and
 * mtime alone are forgeable by an atomic replacement that happens to match
 * both (measured on Windows/Node 22: swapping in a same-size same-mtime file
 * passed every size/mtime comparison while the inode differed). They are
 * absent only where the filesystem reports no usable inode, which is why the
 * extent fields stay part of the comparison rather than being replaced by it.
 */
interface TranscriptSnapshot {
  size: number;
  mtimeMs: number;
  dev?: bigint;
  ino?: bigint;
}

/**
 * Snapshot a descriptor or path with bigint stats, so a 64-bit inode survives
 * intact (default number stats lose precision on large NTFS file indices).
 * Bigint stats are available on every Node this package supports (>=18), so a
 * throw here is a real stat failure, not a capability gap — null, and the
 * caller reports indeterminate. Inode 0 (filesystems that do not number files)
 * is normalized to "no identity available".
 */
function readTranscriptSnapshot(target: number | string): TranscriptSnapshot | null {
  try {
    const s = (typeof target === 'number'
      ? fstatSync(target, { bigint: true } as never)
      : statSync(target, { bigint: true } as never)) as unknown as {
      size: bigint | number; mtimeMs: bigint | number; dev?: bigint; ino?: bigint;
    };
    const hasIdentity = typeof s.ino === 'bigint' && s.ino !== 0n;
    return {
      size: Number(s.size),
      mtimeMs: Number(s.mtimeMs),
      ...(hasIdentity ? { ino: s.ino, dev: typeof s.dev === 'bigint' ? s.dev : undefined } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Same file, same extent?
 *
 * Identity availability must MATCH: if one side can name the file and the
 * other cannot, the pair is not comparable, and silently degrading to
 * size/mtime would re-open the very hole identity was added to close (a
 * same-size same-mtime replacement passes every extent check). Mismatched
 * availability is therefore a NO — the caller turns that into indeterminate,
 * which keeps the settled guard on.
 *
 * Extent is required on top of identity: an unchanged file still has to be
 * unchanged in LENGTH for the bytes already read to remain the whole story.
 */
function sameTranscriptSnapshot(a: TranscriptSnapshot, b: TranscriptSnapshot): boolean {
  const aIdentified = a.ino !== undefined;
  const bIdentified = b.ino !== undefined;
  if (aIdentified !== bIdentified) return false;
  if (aIdentified && (a.ino !== b.ino || a.dev !== b.dev)) return false;
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/**
 * Wall-clock ms of a transcript's last TIMESTAMPED record, or null when the
 * answer is unknowable (unreadable file, no timestamped record in scan range,
 * or a torn final line). Callers treat null as "keep the guard on".
 *
 * Why timestamps and not the file's mtime (2026-08-21 incident): not every
 * write to a transcript is conversation. When the residency sweep reaps an
 * idle engine — roughly ten minutes after the turn ended — the engine appends
 * a `{"type":"last-prompt", …}` farewell line on its way out. That line
 * carries NO timestamp, but it does bump mtime past the recorded turn end,
 * which pinned every reaped session permanently "unsettled" and stopped
 * completion watches from ever firing (a three-worker watch sat until its
 * two-hour TTL and then reported 1 of 3 settled). Real conversation records
 * all carry `timestamp`, so asking for the last timestamped one separates
 * actual activity from housekeeping.
 *
 * Hazards of reading a live append-only file, and their handling:
 *  · The file's LAST non-empty line may be a record mid-append (torn JSON).
 *    That is activity happening RIGHT NOW — report null (indeterminate) so the
 *    guard stays on. Skipping it to an older timestamp would declare a session
 *    settled in the very moment it is writing.
 *  · A chunk boundary cuts a line at the scan window's START. That torn head
 *    is a scan artifact, not file state — carry it into the next (earlier)
 *    chunk, where the line completes.
 *  · The snapshot must be COMPLETE and STABLE, or the answer is unknowable:
 *    the descriptor is opened first and fstat'd for the baseline (a path stat
 *    taken before the open can describe a different file than the one read);
 *    every chunk is positional-read to the FULL requested range (a legally
 *    short read spliced against the carry would fabricate adjacency across
 *    bytes never read, letting an older timestamp masquerade as the newest);
 *    and a timestamp is returned only after re-verifying identity AND extent
 *    on both the descriptor and the path (see {@link TranscriptSnapshot} for
 *    why inode, not size/mtime, is what proves identity). Growth is live
 *    activity — the very thing being probed; shrink or replacement means the
 *    stitched bytes span two file states.
 *
 * Reads backward in chunks, synchronously — this sits on the settled probe,
 * which callers hit at turn-end chokepoints, and only when mtime already looks
 * suspicious; real transcripts resolve within the first chunk or two.
 */
function lastTranscriptActivityMs(projectSlug: string, sessionId: string): number | null {
  try {
    return transcriptActivityMs(sessionService.getSessionFilePath(projectSlug, sessionId));
  } catch {
    return null;
  }
}

/**
 * {@link lastTranscriptActivityMs} on a transcript file — a Claude transcript or a Codex rollout,
 * both of whose conversation records carry `timestamp`. `beforeMs`: the last timestamped record
 * written before that time, skipping the later ones (RU-09.1.1 v2 #52 — the conversation under
 * what a closing engine wrote).
 */
export function transcriptActivityMs(filePath: string, beforeMs?: number): number | null {
  return scanTimestampedRecords(filePath, (_record, at) => (beforeMs !== undefined && at >= beforeMs ? undefined : { done: at }));
}

/**
 * The backward scan behind {@link transcriptActivityMs}: `visit` sees each timestamped record,
 * newest first, until it answers `{ done }` — that answer is returned once the snapshot is proven
 * stable. Null when it never answers, or the file cannot be read as one snapshot (see there).
 */
function scanTimestampedRecords<T>(filePath: string, visit: (record: Record<string, unknown>, at: number) => { done: T } | undefined): T | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const baseline = readTranscriptSnapshot(fd);
    if (!baseline) return null;
    const size = baseline.size;
    if (size <= 0) return null;

    let end = size; // exclusive upper bound of the unscanned region
    let carry = ''; // torn head of the previously scanned (later) chunk
    // True until the file's newest non-empty line has been classified — the
    // torn-append rule applies to that line alone.
    let newestUnseen = true;
    while (end > 0) {
      const start = Math.max(0, end - TRANSCRIPT_SCAN_CHUNK_BYTES);
      const length = end - start;
      const buf = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < length) {
        const n = readSync(fd, buf, filled, length - filled, start + filled);
        if (n <= 0) return null; // EOF inside the snapshot range — file changed under us
        filled += n;
      }
      const lines = (buf.toString('utf-8') + carry).split('\n');
      // Unless this chunk starts at BOF, lines[0] may be cut mid-record — defer
      // it to the next iteration via carry.
      const firstComplete = start > 0 ? 1 : 0;
      for (let i = lines.length - 1; i >= firstComplete; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let record: Record<string, unknown> | null;
        try {
          record = JSON.parse(line);
        } catch {
          if (newestUnseen) return null; // torn final line — append in progress
          continue; // mid-file oddity: keep looking for a timestamped record
        }
        newestUnseen = false;
        if (!record || typeof record !== 'object' || typeof record.timestamp !== 'string') continue;
        const parsed = Date.parse(record.timestamp);
        if (Number.isNaN(parsed)) continue;
        const answer = visit(record, parsed);
        if (answer === undefined) continue;
        // Snapshot stability check before trusting the answer. The path side
        // covers replacement: an atomic rename leaves the descriptor's file
        // untouched, so only comparing the PATH's identity to the baseline
        // reveals that the name now points somewhere else.
        const fdNow = readTranscriptSnapshot(fd);
        const pathNow = readTranscriptSnapshot(filePath);
        if (!fdNow || !pathNow) return null;
        if (!sameTranscriptSnapshot(baseline, fdNow) || !sameTranscriptSnapshot(baseline, pathNow)) {
          return null;
        }
        return answer.done;
      }
      carry = start > 0 ? lines[0] : '';
      end = start;
      if (size - end >= TRANSCRIPT_SCAN_MAX_BYTES) return null;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

/**
 * Story 46.1: single predicate for "this session truly has nothing left to do"
 * — the gate Epic 46's completion notifications (46.2) fire through.
 *
 * CONTRACT:
 *  (a) settled is a STATE, not an event — ask any number of times, at any
 *      time, and it answers the current state. This property is what makes a
 *      circular watch (A watches B, B watches A) harmless rather than a
 *      deadlock source.
 *  (b) Zero side effects — read-only queries (including the stat probe);
 *      no ledger, stream, or chain state is mutated.
 *  (c) NOT a polling actor — callers are the turn-end chokepoints (46.2);
 *      this function creates no timers and no pollers.
 *
 * Predicate, in fixed order (stat last, only when 1+2 pass — the residency
 * sweep's "stat only what policy already judged idle" ordering):
 *  1. an active 'running' stream → not settled.
 *  2. chain backlog: 'pending' or 'sending' items → not settled. 'failed' is
 *     deliberately NOT backlog — it is a record (kept in memory only because
 *     disk persistence may have failed), not schedulable work; counting it
 *     would wait forever on a failed worker. Failures reach consumers via
 *     getSessionFinalState instead.
 *  3. transcript-mtime ground truth — the defense against the DETACHED
 *     follow-up blind spot (a background auto-resume writes JSONL with no
 *     'running' stream; the residency sweep reaped one mid-generation in
 *     production, 2026-07-13).
 *
 * ⚠ mtime pitfall — why step 3 compares against the LEDGER, not a recency
 * window: the 46.2 call site is the turn-end chokepoint, i.e. the very moment
 * the last turn finished writing the transcript. A "modified in the last N
 * seconds" check would therefore ALWAYS see a fresh mtime and report
 * not-settled, structurally suppressing (or delaying by the window size) the
 * completion it exists to enable. Instead: the record is stamped AFTER the
 * JSONL flush, so a normally-ended session has mtime ≤ endedAt, and only
 * `mtime > endedAt + ε` means "still writing after the recorded end" =
 * detached activity. Do NOT "simplify" this back to a recency window.
 */
export function isSessionSettled(
  sessionId: string,
  opts?: { projectSlug?: string; stampsWaitedOn?: ReadonlyMap<string, number> },
): boolean {
  return probeSessionSettled(sessionId, opts).verdict === 'settled';
}

/**
 * The verdict behind {@link isSessionSettled}, with the two ways of NOT being
 * settled kept apart:
 *  · `busy` — observed work: a running stream, chain backlog, or transcript
 *    activity after the recorded turn end. Whatever is working will reach a
 *    turn-end chokepoint and re-trigger evaluation on its own.
 *  · `indeterminate` — the answer is not knowable YET: the transcript could
 *    not be read as one stable snapshot (torn final line, mid-scan change), or
 *    no ledger record exists and the conservative recency window has not
 *    elapsed. Nothing is known to be working, and NOTHING re-asks on its own —
 *    the 30s sweep only takes TTL-EXPIRED watches, so a live watch stuck here
 *    waits out the full TTL (30 min by default). `retryAfterMs` is how long
 *    until the answer could differ; {@link scheduleIndeterminateRetry} turns it
 *    into the one re-ask that closes the gap.
 * Callers that only need the boolean keep using isSessionSettled.
 */
export type SessionSettledProbe =
  | { verdict: 'settled' | 'busy' }
  | {
      verdict: 'indeterminate';
      retryAfterMs: number;
      /**
       * The transcript mtime this verdict rests on, when the obstacle is the
       * no-record recency window. A retry armed on it may treat the SAME value,
       * seen again after the wait, as proof of quietness (see `stampsWaitedOn`).
       * Absent for an unreadable snapshot — that obstacle is not about elapsed
       * time, so waiting grants no credit.
       */
      stampWaitedOn?: number;
    };

/**
 * Last-modified time (epoch ms) of a session's transcript, or null if absent/unreadable.
 *
 * This used to double as the residency registry's "still generating" probe. Story BS-20
 * moved that consumer to a RECORD-based verdict ({@link residentSessionTailState}), and
 * the two questions were never the same one: residency asked "is the engine producing
 * right now", which a timestamp cannot answer, while the settled probe below asks
 * whether anything was written AFTER a specific recorded turn end — a comparison of two
 * timestamps, where the mtime is exactly the right input.
 */
function sessionTranscriptMtimeMs(projectSlug: string, sessionId: string): number | null {
  try {
    return statSync(sessionService.getSessionFilePath(projectSlug, sessionId)).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * RU-09.1.1 v2 verify47 #39: whether a transcript's last write (`mtimeMs`) is Hammoc's own, for
 * a relocation's recent-write check. Every turn Hammoc runs — either engine, from the screen,
 * MCP, a runner or a queue — ends through the turn-end ledger after its flush, so a write at or
 * before that end is the turn's (the housekeeping Hammoc does to the transcript right before a
 * turn included). A later write is someone resuming the session outside Hammoc, unless — as the
 * settled probe reads it — the only later line is an engine's farewell (`claudeSlug`: a Claude
 * transcript's folder). An engine Hammoc still holds is no exception (#52): a terminal resume of
 * its session writes the same conversation lines a resident engine would. What tells them apart
 * is how the later lines start (#81): a terminal resume starts with a prompt a person typed, while
 * the engine's own follow-up outside a turn — a background task finishing after the person stopped
 * the turn — starts with the `<task-notification>` the engine inserts, and is Hammoc's.
 *
 * A turn Hammoc is still running has no ledger record yet (or only its session's previous turn),
 * so the ledger alone would call its writes outside (verify97 #86). While the session is in the
 * running-turn map every line of it is that turn's — the same reading a shutdown gives it
 * ({@link closingTranscriptWrites} `closing`); once the turn ends the ledger takes over.
 */
export function isHammocTranscriptWrite(sessionId: string, mtimeMs: number, claudeSlug?: string): boolean {
  if (activeStreams.has(sessionId)) return true;
  const record = getTurnOutcome(sessionId);
  if (!record) return false;
  const turnEnd = record.endedAt + SETTLED_MTIME_EPSILON_MS;
  if (mtimeMs <= turnEnd) return true;
  if (!claudeSlug) return false;
  const activityMs = lastTranscriptActivityMs(claudeSlug, sessionId);
  if (activityMs !== null && activityMs <= turnEnd) return true;
  try {
    return onlyEngineFollowUpSince(sessionService.getSessionFilePath(claudeSlug, sessionId), turnEnd);
  } catch {
    return false;
  }
}

/** How a Claude transcript's user record began: a person's prompt, the engine's task notification, or a tool result. */
function userRecordOrigin(record: Record<string, unknown>): 'prompt' | 'notification' | 'tool-result' {
  const content = (record.message as { content?: unknown } | undefined)?.content;
  if (typeof content === 'string') return parseTaskNotification(content) ? 'notification' : 'prompt';
  if (!Array.isArray(content) || content.length === 0) return 'prompt';
  const blocks = content as Array<{ type?: unknown; text?: unknown }>;
  if (blocks.every((b) => b?.type === 'tool_result')) return 'tool-result';
  const text = blocks.find((b) => b?.type === 'text');
  return typeof text?.text === 'string' && parseTaskNotification(text.text) ? 'notification' : 'prompt';
}

/**
 * RU-09.1.1 v2 #81: whether every conversation record a Claude transcript has after `sinceMs` is
 * the engine's own follow-up — a task notification it inserted and what followed it, with no
 * prompt a person typed among them. False when it cannot tell (the file cannot be read as one
 * snapshot, nothing at or before `sinceMs` within the scan) — the write then stays outside.
 */
export function onlyEngineFollowUpSince(filePath: string, sinceMs: number): boolean {
  let notified = false;
  const answer = scanTimestampedRecords(filePath, (record, at) => {
    if (at <= sinceMs) return { done: notified };
    if (record.type !== 'user') return undefined;
    const origin = userRecordOrigin(record);
    if (origin === 'prompt') return { done: false };
    if (origin === 'notification') notified = true;
    return undefined;
  });
  return answer === true;
}

/**
 * RU-09.1.1 v2 #42: at shutdown, the writes {@link isHammocTranscriptWrite} would answer for and
 * the turn ledger, gone with this process, will not — a running turn's session (`closing`, every
 * line of it the turn's), an idle resident engine's (`resident`, only the lines it writes as it
 * closes — #52), and the ledger's sessions written since `sinceMs`.
 *
 * A ledger session's window ends where the live judgment puts Hammoc's last write (#88): its
 * transcript's last write when {@link isHammocTranscriptWrite} calls that Hammoc's — the farewell
 * line of an engine that closed before the shutdown (pushed out of residency, reaped idle), the
 * engine's own follow-up after its turn (#81) — however long ago the turn itself ended; otherwise
 * its turn end, for a turn ended since `sinceMs` (a terminal resume after it stays outside — #52).
 * A session with no Claude transcript (a Codex rollout) is judged by its turn end alone, as live.
 */
export function closingTranscriptWrites(sinceMs: number): { closing: string[]; resident: string[]; ended: Array<{ sessionId: string; until: number }> } {
  const closing = [...activeStreams.keys()];
  const ended: Array<{ sessionId: string; until: number }> = [];
  // Every ledger session (its size is bounded), not only the turns ended in the window.
  for (const r of turnsEndedSince(0)) {
    const turnEnd = r.endedAt + SETTLED_MTIME_EPSILON_MS;
    const mtimeMs = r.projectSlug ? sessionTranscriptMtimeMs(r.projectSlug, r.sessionId) : null;
    if (mtimeMs !== null && mtimeMs > turnEnd && mtimeMs >= sinceMs && isHammocTranscriptWrite(r.sessionId, mtimeMs, r.projectSlug)) {
      ended.push({ sessionId: r.sessionId, until: mtimeMs + SETTLED_MTIME_EPSILON_MS });
    } else if (r.endedAt >= sinceMs) {
      ended.push({ sessionId: r.sessionId, until: turnEnd });
    }
  }
  return {
    closing,
    resident: engineResidency.sessions().filter((id) => !activeStreams.has(id)),
    ended,
  };
}

export function probeSessionSettled(
  sessionId: string,
  opts?: { projectSlug?: string; stampsWaitedOn?: ReadonlyMap<string, number> },
): SessionSettledProbe {
  // 1. Active running stream.
  if (isSessionStreaming(sessionId)) return { verdict: 'busy' };

  // 2. Chain backlog (pending/sending only — see contract note on 'failed').
  const chainItems = chainState.get(sessionId);
  if (chainItems && chainItems.some((item) => item.status === 'pending' || item.status === 'sending')) {
    return { verdict: 'busy' };
  }

  // 3. mtime ground-truth probe. Slug resolution: caller-provided (a 46.2
  // watch entry knows its project) → live map (mid-lifecycle) → ledger record
  // (idle sessions — the finally already cleaned sessionProjectMap). No slug
  // or no readable file → pass unprotected (same null handling as the
  // residency sweep: a truly idle or file-less session must not hang
  // not-settled forever).
  const record = getTurnOutcome(sessionId);
  const slug = opts?.projectSlug ?? sessionProjectMap.get(sessionId) ?? record?.projectSlug;
  if (!slug) return { verdict: 'settled' };
  const mtimeMs = sessionTranscriptMtimeMs(slug, sessionId);
  if (mtimeMs === null) return { verdict: 'settled' };
  if (record) {
    // Writes NEWER than the recorded turn end = detached follow-up activity…
    if (mtimeMs <= record.endedAt + SETTLED_MTIME_EPSILON_MS) return { verdict: 'settled' };
    // …unless the write was housekeeping rather than conversation. Ask the
    // transcript for its last timestamped record before concluding the session
    // is still working (see lastTranscriptActivityMs for the reaped-engine
    // farewell line this exists to see through). Unreadable ⇒ keep the guard,
    // and come back once an in-flight append has had time to land.
    const activityMs = lastTranscriptActivityMs(slug, sessionId);
    if (activityMs === null) {
      return { verdict: 'indeterminate', retryAfterMs: SETTLED_UNREADABLE_RETRY_MS };
    }
    return activityMs <= record.endedAt + SETTLED_MTIME_EPSILON_MS
      ? { verdict: 'settled' }
      : { verdict: 'busy' };
  }
  // No record (never observed a turn end, e.g. server restarted): conservative
  // small recency window. Inside the window the answer is not knowable yet —
  // and the window does NOT re-ask itself, so carry the exact remaining time
  // as the retry delay (a 1s general retry would land far too early).
  //
  // `stampsWaitedOn` is the caller's evidence that it ALREADY held this exact
  // session on this exact mtime for a full window (a retry passes what it
  // armed on). An unchanged stamp across that wait IS quietness — including
  // for a stamp ahead of the wall clock, which is otherwise unusable as a time
  // reference (measured from it, the window restarts at every probe and the
  // session never settles). Keyed by session AND stamp value, so a target that
  // was rewritten meanwhile, or one the retry never waited on, gets no credit.
  if (opts?.stampsWaitedOn?.get(sessionId) === mtimeMs) return { verdict: 'settled' };
  const quietFor = Date.now() - mtimeMs;
  if (quietFor >= SETTLED_NO_RECORD_WINDOW_MS) return { verdict: 'settled' };
  return {
    verdict: 'indeterminate',
    // A future stamp tells us nothing about elapsed quiet — wait a whole window.
    retryAfterMs: quietFor < 0
      ? SETTLED_NO_RECORD_WINDOW_MS + SETTLED_MTIME_EPSILON_MS
      : SETTLED_NO_RECORD_WINDOW_MS - quietFor + SETTLED_MTIME_EPSILON_MS,
    stampWaitedOn: mtimeMs,
  };
}

/**
 * Story 46.1: per-session final state — the raw material for 46.2's completion
 * report notes (chain-wake note · TTL partial-state note). Server-local type;
 * shared promotion is deferred until 46.2 fixes the note schema.
 */
export interface SessionFinalState {
  sessionId: string;
  settled: boolean;
  /** 'unknown' = the server never observed this session's turn end (e.g. the
   *  ledger is memory-only and the server restarted). Reported honestly —
   *  self-contained notes must carry "don't know" as a state too. */
  outcome: SessionTurnOutcome | 'unknown';
  endedAt?: number;
  errorSummary?: string;
  chainFailures: PromptChainItem[];
}

/**
 * Story 46.1: compose the distinguishing state Epic 46's success criteria
 * require — completed ('success') / failed ('error' + errorSummary +
 * chainFailures) / timeout / aborted. `settled` rides along so one call
 * answers both "done?" and "how did it end?".
 *
 * chainFailures = disk-persisted failures (read under the per-session failure
 * lock, like every other reader in this module — an unlocked read can catch
 * the persist's read-modify-write mid-flight) ∪ memory-resident 'failed' items
 * (kept in chainState only when disk persistence itself failed), deduped by id.
 * A disk read failure degrades to the memory half with a log — a disk fault
 * must not kill state queries.
 *
 * Consumers (46.2, not wired in this story): chain-wake completion notes and
 * TTL partial-state notes.
 */
export async function getSessionFinalState(
  sessionId: string,
  opts?: { projectSlug?: string; settled?: boolean },
): Promise<SessionFinalState> {
  // `settled` may be supplied by a caller that ALREADY decided it (the fire
  // paths decide whether to fire from exactly this predicate). Re-deriving it
  // here would ask the same question a second time, across an await — and the
  // two answers can differ, which is how a watch fired on "all settled" once
  // reported PARTIAL. See composeAndPushWatchNote.
  const settled = opts?.settled ?? isSessionSettled(sessionId, opts);
  const record = getTurnOutcome(sessionId);

  let diskFailures: PromptChainItem[] = [];
  try {
    diskFailures = (await withChainFailureLock(sessionId, () => projectService.readChainFailures(sessionId))).map(toPublicChainItem);
  } catch (err) {
    log.error(`getSessionFinalState: failed to read persisted chain failures for ${sessionId}:`, err);
  }
  const diskIds = new Set(diskFailures.map((f) => f.id));
  const memoryFailed = (chainState.get(sessionId) ?? [])
    .filter((item) => item.status === 'failed' && !diskIds.has(item.id))
    .map(toPublicChainItem);

  return {
    sessionId,
    settled,
    outcome: record?.outcome ?? 'unknown',
    ...(record ? { endedAt: record.endedAt } : {}),
    ...(record?.errorSummary !== undefined ? { errorSummary: record.errorSummary } : {}),
    chainFailures: [...diskFailures, ...memoryFailed],
  };
}

// Story 46.2 (AC6) timer, retained for its 55.1 tenant: 30s cadence,
// duplicate-start guarded, unref'd so it never keeps the process alive
// (engineResidencyRegistry's household pattern). The 46.2 session-watch
// sweep leg retired in 55.5; the runner-instance watch sweep rides this tick.
let watchSweepTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Story 40.3: live permission mode of a session's active stream (undefined when the
 * session has no active stream or its engine is not yet attached). MCP tool calls are
 * always mid-turn, so for them the stream exists and this reads the engine's verified
 * mode — the clamp's session-mode source. Callers treat undefined as 'default' (fail-closed).
 */
export function getSessionPermissionMode(sessionId: string): PermissionMode | undefined {
  return streamPermissionMode(activeStreams.get(sessionId));
}

/**
 * The Codex policy cap a conversation hands to work its tool calls leave behind (chained
 * or scheduled prompts that may run on Codex): a Codex conversation's own approval ×
 * sandbox policy, a Claude conversation's mode mapped narrow (codexCapForMode). An
 * unresolvable session gets the most asking cap.
 */
export function getSessionCodexPolicyCap(sessionId: string): CodexPolicyCap {
  return streamCodexPolicyCap(activeStreams.get(sessionId));
}

/**
 * Story 64.1: the live resident engine still holding a session that has no stream. `peek`,
 * not `get` — reading must neither extend residency nor evict a dead entry (a dead one is
 * simply treated as absent; `get` on the next send drops it).
 */
function liveResidentEngine(sessionId: string): ChatEngine | undefined {
  const engine = engineResidency.peek(sessionId);
  return engine?.isLive?.() ? engine : undefined;
}

/**
 * Story 61.1: the ceiling a Hammoc MCP tool judges its CALLING session against — the engine
 * plus the two existing readings above, bundled with no judgment of its own. An absent
 * `provider` is Claude (the ActiveStream contract); a Claude stream without an engine reads
 * `default`.
 * Story 64.1: no stream ⇒ the resident engine's live mode (a background task or follow-up
 * generation after the turn ended calls on it). Only the Claude SDK engine stays resident,
 * so that ceiling is a Claude one. Neither ⇒ unknown (refused, never guessed wider). The
 * shared getSessionPermissionMode keeps its "no stream ⇒ undefined" meaning for the
 * consumers that fall back to the project's mode.
 */
export function getSessionCeiling(sessionId: string): McpCallCeiling {
  const stream = activeStreams.get(sessionId);
  if (!stream) {
    const resident = liveResidentEngine(sessionId);
    if (!resident) return UNKNOWN_CEILING;
    const mode = resident.getPermissionMode();
    return { provider: 'claude', mode, codex: codexCapForMode(mode) };
  }
  return {
    provider: stream.provider ?? 'claude',
    mode: getSessionPermissionMode(sessionId) ?? 'default',
    codex: getSessionCodexPolicyCap(sessionId),
  };
}

/**
 * Story 64.1: the calling session's mode for the existing Hammoc tools (chain / snippet inject
 * clamps, schedule clamps, launch run levels) — getSessionCeiling's mode, so they judge the
 * same ceiling the grade gate does. undefined = unknown (refused, never read as Ask).
 */
export function getCallerPermissionMode(sessionId: string): PermissionMode | undefined {
  const ceiling = getSessionCeiling(sessionId);
  return ceiling.provider === 'unknown' ? undefined : ceiling.mode;
}

function streamCodexPolicyCap(stream: ActiveStream | undefined): CodexPolicyCap {
  if (stream?.provider === 'codex' && stream.codexApprovalPolicy && stream.codexSandboxPolicy) {
    return { approvalPolicy: stream.codexApprovalPolicy, sandboxPolicy: stream.codexSandboxPolicy };
  }
  return codexCapForMode(streamPermissionMode(stream));
}

function streamPermissionMode(stream: ActiveStream | undefined): PermissionMode | undefined {
  // BS-38: a codex session's real control is its approval × sandbox policy, not the
  // Claude-axis mode its engine stores — derive the cap here only. The engine's own
  // getPermissionMode() stays untouched (canUseTool's Bypass branches read it too).
  if (stream?.provider === 'codex' && stream.chatService) {
    return codexPermissionCap(stream.codexApprovalPolicy, stream.codexSandboxPolicy);
  }
  return stream?.chatService?.getPermissionMode();
}

/**
 * Settle a runner launch's run-level approval card: an approval names the level the
 * person picked, which the launch tool then takes (utils/runLevelGrants). An approval
 * without a level — e.g. from a channel that only knows allow/deny — is refused.
 */
function settleRunLevelChoice(
  sessionId: string,
  toolName: string,
  input: Record<string, unknown>,
  userResponse: { approved: boolean; response?: unknown },
): PermissionResult {
  if (userResponse.approved && isRunLevel(userResponse.response)) {
    // Bound to this call — only it claims the pick on arrival (SR-B v2 #23).
    grantRunLevel(sessionId, userResponse.response, Date.now(), runLevelGrantCall(toolName, input));
    return { behavior: 'allow', updatedInput: input };
  }
  return {
    behavior: 'deny',
    message: userResponse.approved
      ? 'The script run needs a permission level (Auto or Bypass) picked on the approval card in Hammoc.'
      : 'User denied permission',
    interrupt: !userResponse.approved,
  };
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

/**
 * Get pending AskUserQuestion counts grouped by project slug (in-memory, no I/O).
 * Map keys are projectSlugKey-folded — look up with projectSlugKey(slug).
 */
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
      if (slug) {
        const key = projectSlugKey(slug);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  return counts;
}

/**
 * One approval or question card waiting for a person's answer (Story 60.3),
 * with its card body, engine, conversation label and runner ownership
 * (Story 60.4). `firstPrompt` is the stream's raw first prompt here — the
 * decisions list folds and cuts it (buildDecisionList).
 */
export type PendingInteractionSummary = PendingDecision;

/**
 * Every approval and question card waiting for a person's answer, across all
 * projects (in-memory, no I/O) — the single source of "what awaits a person":
 * hammoc_overview (Story 60.3) and the decisions panel (Story 60.4) both read
 * only this. The stream rule is getPendingQuestionCountsByProject's; the
 * project rule is getActiveSessionCountsByProject's — a card whose project is
 * unknown is skipped. Unattended and run-level runner turns deny instead of
 * parking, so their requests never appear here.
 */
export function listPendingInteractions(): PendingInteractionSummary[] {
  const out: PendingInteractionSummary[] = [];
  for (const [sessionId, stream] of activeStreams.entries()) {
    if (stream.status !== 'running') continue;
    const slug = stream.projectSlug ?? sessionProjectMap.get(sessionId);
    if (!slug) continue;
    if (stream.pendingPermissions.size === 0) continue;
    // Ownership is the conversation's (a person's turn on a runner-held session
    // counts too); a failed lookup drops only this mark, never the list.
    let runnerOwned = false;
    try { runnerOwned = getSessionRunnerOwner(sessionId) !== undefined; } catch { /* mark omitted */ }
    for (const [requestId, p] of stream.pendingPermissions) {
      const precedingMessage = precedingMessageOf(stream.buffer, requestId);
      out.push({
        projectSlug: slug,
        sessionId,
        requestId,
        interactionType: p.interactionType,
        toolName: p.toolName,
        requestedAt: p.requestedAt,
        provider: stream.provider ?? 'claude',
        request: p.request,
        ...(precedingMessage ? { precedingMessage } : {}),
        ...(stream.firstPrompt ? { firstPrompt: stream.firstPrompt } : {}),
        ...(runnerOwned ? { runnerOwned: true } : {}),
      });
    }
  }
  // Story 64.2: open human confirmation cards wait for a person too — stream or not.
  for (const card of humanConfirmationLedger.listOpen()) {
    let runnerOwned = false;
    try { runnerOwned = getSessionRunnerOwner(card.callerSessionId) !== undefined; } catch { /* mark omitted */ }
    out.push({
      projectSlug: card.callerProjectSlug,
      sessionId: card.callerSessionId,
      requestId: card.id,
      interactionType: 'confirmation',
      toolName: card.action === 'runner-resume' ? 'hammoc_runner_resume' : card.content.toolName,
      requestedAt: card.createdAt,
      card,
      ...(card.content.callerTitle ? { firstPrompt: card.content.callerTitle } : {}),
      ...(runnerOwned ? { runnerOwned: true } : {}),
    });
  }
  return out;
}

/**
 * Story 66.6: listPendingInteractions folded by project (projectSlugKey keys) — how many cards
 * wait in each, with the first card's slug spelling (a project card's refresh is sent under it).
 */
function pendingInteractionsByProject(): Map<string, { projectSlug: string; count: number }> {
  const byProject = new Map<string, { projectSlug: string; count: number }>();
  for (const item of listPendingInteractions()) {
    const key = projectSlugKey(item.projectSlug);
    const entry = byProject.get(key);
    if (entry) entry.count++;
    else byProject.set(key, { projectSlug: item.projectSlug, count: 1 });
  }
  return byProject;
}

/**
 * Story 66.6: the cards waiting for a person's answer (questions, tool approvals, confirmation
 * cards — one per card) by project, counted off listPendingInteractions itself so a project card
 * and Hami's decisions per project are one number (in-memory, no I/O). Map keys are
 * projectSlugKey-folded — look up with projectSlugKey(slug).
 */
export function getPendingInteractionCountsByProject(): Map<string, number> {
  return new Map([...pendingInteractionsByProject()].map(([key, { count }]) => [key, count]));
}

/**
 * The assistant's text block right above a parked card in the chat — the last block this
 * turn wrote before the card's `permission:request`, by collectTurnTextBlocks' block rule
 * (blocks the chat drops skipped). Undefined when the turn wrote none before it.
 */
function precedingMessageOf(buffer: ActiveStream['buffer'], requestId: string): string | undefined {
  let cardAt = buffer.length;
  for (let i = buffer.length - 1; i >= 0; i--) {
    const { event, data } = buffer[i];
    if (event === 'permission:request' && (data as { id?: string }).id === requestId) {
      cardAt = i;
      break;
    }
  }
  return collectTurnTextBlocks(buffer, 0, cardAt).filter((block) => !isDiscardedByReload(block)).at(-1)?.trim();
}

/** Story 60.4 (SM decision 3): the decisions list's bounds. */
export const DECISION_LIST_LIMIT = 50;
const DECISION_FIRST_PROMPT_CHARS = 120;
/** The Hami news preview's cap — the same kind of quote, the rest one click away. */
const DECISION_PRECEDING_MESSAGE_CHARS = 4000;
const DECISIONS_DEBOUNCE_MS = 200;

/**
 * Story 60.4: shape the pending list for the decisions panel — oldest wait
 * first, at most DECISION_LIST_LIMIT items (the rest counted in `omitted`),
 * the conversation label folded and cut like hammoc_overview's, the message
 * above a card cut like the Hami news preview. Card bodies are never cut:
 * they are what the person decides on.
 */
export function buildDecisionList(items: PendingInteractionSummary[]): DecisionListEvent {
  const sorted = [...items].sort((a, b) => a.requestedAt - b.requestedAt);
  const kept = sorted.slice(0, DECISION_LIST_LIMIT).map((item) => {
    const shaped = item.firstPrompt ? { ...item, firstPrompt: foldConversationLabel(item.firstPrompt) } : item;
    return shaped.interactionType !== 'confirmation' && (shaped.precedingMessage?.length ?? 0) > DECISION_PRECEDING_MESSAGE_CHARS
      ? { ...shaped, precedingMessage: `${cutFlat(shaped.precedingMessage!, DECISION_PRECEDING_MESSAGE_CHARS)}…`, precedingMessageTruncated: true as const }
      : shaped;
  });
  return { items: kept, omitted: sorted.length - kept.length };
}

/** A conversation's first prompt as a one-line label: whitespace folded, cut
 * to 120 chars — the decisions panel's and the representative row's rule. */
export function foldConversationLabel(firstPrompt: string): string {
  const folded = firstPrompt.replace(/\s+/g, ' ').trim();
  return folded.length <= DECISION_FIRST_PROMPT_CHARS
    ? folded
    : `${cutFlat(folded, DECISION_FIRST_PROMPT_CHARS)}…`;
}

let decisionsDebounceTimer: ReturnType<typeof setTimeout> | null = null;

/** RU-09.1.2 v2 #46: the conversations the session lists last heard as awaiting an answer. */
const awaitingAnswerSessions = new Set<string>();

/**
 * RU-09.1.2 v2 #46: tell the session lists which conversations now wait for a person's
 * answer (isSessionAwaitingAnswer) — the row whose delete asks "stop and delete?" instead
 * of being refused. Run on every card change (notifyDecisionsChanged), sending only the
 * rows that flipped; a turn end clears the mark with its stream-change.
 */
function syncAwaitingAnswerMarks(): void {
  const now = new Set<string>();
  for (const sessionId of activeStreams.keys()) {
    if (isSessionAwaitingAnswer(sessionId)) now.add(sessionId);
  }
  const flips: Array<[string, boolean]> = [];
  for (const sessionId of now) if (!awaitingAnswerSessions.has(sessionId)) flips.push([sessionId, true]);
  for (const sessionId of awaitingAnswerSessions) if (!now.has(sessionId)) flips.push([sessionId, false]);
  awaitingAnswerSessions.clear();
  for (const sessionId of now) awaitingAnswerSessions.add(sessionId);
  if (!io) return;
  for (const [sessionId, awaitingAnswer] of flips) {
    const projectSlug = activeStreams.get(sessionId)?.projectSlug ?? sessionProjectMap.get(sessionId);
    if (projectSlug) io.to(`project:${projectSlug}`).emit('session:awaiting-change', { sessionId, awaitingAnswer, projectSlug });
  }
}

/** Story 66.6: each project's waiting-card count as the dashboard was last told it (folded key). */
const dashboardCardCounts = new Map<string, { projectSlug: string; count: number }>();
let dashboardCardSyncQueued = false;

/**
 * Story 66.6 (SM decision 3): a card change re-draws the project cards whose waiting-card count
 * changed — the debounced `dashboard:status-change`, which reads the count afresh — and no others.
 * Compared once the caller's synchronous stretch is over: three callers announce a replaced or
 * re-keyed stream's cards before they put the new stream in the map, and the comparison (and the
 * count it keeps for the next one) must be of the state after the change.
 */
function queueDashboardCardSync(): void {
  if (dashboardCardSyncQueued) return;
  dashboardCardSyncQueued = true;
  queueMicrotask(() => {
    dashboardCardSyncQueued = false;
    try {
      const now = pendingInteractionsByProject();
      for (const [key, entry] of now) {
        if (dashboardCardCounts.get(key)?.count !== entry.count) triggerDashboardStatusChange(entry.projectSlug);
      }
      for (const [key, entry] of dashboardCardCounts) {
        if (!now.has(key)) triggerDashboardStatusChange(entry.projectSlug);
      }
      dashboardCardCounts.clear();
      for (const [key, entry] of now) dashboardCardCounts.set(key, entry);
    } catch (err) {
      log.warn(`project card refresh after a card change failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

/**
 * Story 60.4: the pending list changed — after a short debounce, send the
 * whole list to the `decisions` room. Nobody subscribed ⇒ nothing is built.
 * Story 66.6: the project cards whose waiting-card count changed are re-drawn too.
 */
function notifyDecisionsChanged(): void {
  notifyRepresentativeSummaryChanged(); // Story 60.5: the row counts the same cards
  syncAwaitingAnswerMarks();
  queueDashboardCardSync();
  if (decisionsDebounceTimer) clearTimeout(decisionsDebounceTimer);
  decisionsDebounceTimer = setTimeout(() => {
    decisionsDebounceTimer = null;
    if (!io?.sockets.adapter.rooms.get('decisions')?.size) return;
    io.to('decisions').emit('decisions:list', buildDecisionList(listPendingInteractions()));
  }, DECISIONS_DEBOUNCE_MS);
}

/**
 * Running streams across all projects, with their turn start and captured
 * first prompt (in-memory, no I/O — getActiveStreamMetaByProject's rule
 * without the project filter; Story 60.3 hammoc_overview). A stream whose
 * project is unknown is skipped.
 */
export function listRunningStreams(): Array<{ sessionId: string; projectSlug: string; startedAt: number; firstPrompt?: string }> {
  const out: Array<{ sessionId: string; projectSlug: string; startedAt: number; firstPrompt?: string }> = [];
  for (const [sessionId, stream] of activeStreams.entries()) {
    if (stream.status !== 'running') continue;
    const slug = stream.projectSlug ?? sessionProjectMap.get(sessionId);
    if (!slug) continue;
    out.push({
      sessionId,
      projectSlug: slug,
      startedAt: stream.startedAt,
      ...(stream.firstPrompt ? { firstPrompt: stream.firstPrompt } : {}),
    });
  }
  return out;
}

// ── Story BS-53: safe restart ───────────────────────────────────────────────────────────

/** A queued item as the safe restart writes it down and the next server puts it back. */
export type RestartChainItem = InternalChainItem;

/** A running turn as the safe-restart plan sees it. */
export interface RestartTurnView {
  sessionId: string;
  projectSlug: string;
  startedAt: number;
  firstPrompt?: string;
  /** Parked on a card that waits for a person's answer. */
  awaitingAnswer: boolean;
  /** A script run holds the conversation — its run pauses at the turn's end. */
  runnerHeld: boolean;
  /** The permission mode the conversation runs under (Claude), for its continue turn. */
  permissionMode?: PermissionMode;
}

/** Every running turn (any project) — the plan waits until there are none. */
export function listTurnsForRestart(): RestartTurnView[] {
  const out: RestartTurnView[] = [];
  for (const [sessionId, stream] of activeStreams.entries()) {
    if (stream.status !== 'running') continue;
    const permissionMode = getSessionPermissionMode(sessionId);
    out.push({
      sessionId,
      projectSlug: stream.projectSlug ?? sessionProjectMap.get(sessionId) ?? '',
      startedAt: stream.startedAt,
      ...(stream.firstPrompt ? { firstPrompt: stream.firstPrompt } : {}),
      awaitingAnswer: stream.pendingPermissions.size > 0,
      runnerHeld: !!stream.runnerTurn || sharedSessionOwnershipLedger.isOwned(sessionId),
      ...(permissionMode ? { permissionMode } : {}),
    });
  }
  return out;
}

/**
 * Hold (or release) every queued item for a safe restart. Releasing re-arms the drain of every
 * conversation with an item that may run now — the hold kept them all parked.
 */
export function setRestartHold(on: boolean, lang = 'en'): void {
  if (restartHold === on) return;
  restartHold = on;
  log.info(`[CHAIN-DRAIN] safe-restart hold ${on ? 'on — queued items wait' : 'off — queued items drain again'}`);
  if (on) return;
  for (const sessionId of chainState.keys()) {
    if (!activeStreams.has(sessionId) && hasRunnableChainItem(sessionId)) scheduleChainDrain(sessionId, lang);
  }
}

/** How many queued items wait (a read — nothing leaves the queue). */
export function heldChainItemCount(): number {
  let count = 0;
  for (const items of chainState.values()) count += items.filter((item) => item.status === 'pending').length;
  return count;
}

/**
 * The queued items to carry over a restart, per conversation — the waiting ones only (an item
 * being sent belongs to the running turn). A read: the restart that follows ends this process,
 * and the queue lives in memory only.
 */
export function takeHeldChainItems(): Array<{ sessionId: string; items: RestartChainItem[] }> {
  const out: Array<{ sessionId: string; items: RestartChainItem[] }> = [];
  for (const [sessionId, items] of chainState.entries()) {
    const waiting = items.filter((item) => item.status === 'pending');
    if (waiting.length > 0) out.push({ sessionId, items: waiting.map((item) => ({ ...item })) });
  }
  return out;
}

/**
 * The next server puts a conversation's queue back: an optional "continue" turn first (the
 * conversation was asked to stop for the restart), then the items it had waiting, ahead of
 * anything queued since boot. The continue turn carries on work a person asked for, so it is
 * queued as a report — it takes turns like a person's item and is never an interjection.
 */
export function restoreChainItemsAfterRestart(
  sessionId: string,
  carried: { continuation?: { content: string; workingDirectory: string; permissionMode?: PermissionMode }; items: RestartChainItem[] },
  lang = 'en',
): number {
  const restored: InternalChainItem[] = [];
  if (carried.continuation) {
    restored.push({
      id: generateChainItemId(),
      content: carried.continuation.content,
      status: 'pending',
      createdAt: Date.now(),
      workingDirectory: carried.continuation.workingDirectory,
      ...(carried.continuation.permissionMode ? { permissionMode: carried.continuation.permissionMode } : {}),
      origin: 'report',
    });
  }
  for (const item of carried.items) restored.push({ ...item, status: 'pending' });
  if (restored.length === 0) return 0;
  chainState.set(sessionId, [...restored, ...(chainState.get(sessionId) ?? [])]);
  log.info(`[CHAIN-DRAIN] restored after a safe restart: sessionId=${sessionId}, items=${restored.length}${carried.continuation ? ' (continue turn first)' : ''}`);
  void broadcastChainUpdate(sessionId);
  if (!activeStreams.has(sessionId)) scheduleChainDrain(sessionId, lang);
  return restored.length;
}

/** Stop one running turn for a safe restart — its queue stays (stopSessionTurn clears it). */
export function stopTurnForRestart(sessionId: string): boolean {
  const stream = activeStreams.get(sessionId);
  return !!stream && stopRunningStream(stream);
}

/** Get session IDs that have active socket connections for a given project */
export function getJoinedSessionIdsByProject(projectSlug: string): Set<string> {
  const sessionIds = new Set<string>();
  for (const [socketId, slug] of socketProjectRoom.entries()) {
    if (projectSlugKey(slug) !== projectSlugKey(projectSlug)) continue;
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


/**
 * Story BS-19 (AC7 / AC8) — what THIS turn said, reconstructed from the live stream
 * buffer, so the turn-end reload can be checked for gaps.
 *
 * Background: at turn end the server re-reads the session record and the client
 * REPLACES its whole message list with the result. That contract is right — it is
 * what stops duplicate and ghost bubbles — but the engine does not write
 * direct-dispatch command output (`/recap`, `/goal`, …) to the record at all, so for
 * that one family "replace" means "delete an answer the user is looking at".
 *
 * Returns the text blocks this turn produced, keyed by their block id.
 *
 * Two axes decide the window, and getting either wrong leaks into ordinary chat:
 *   - TIME: auto-compaction sends `/compact` and then re-sends the original message
 *     through the SAME callbacks, so one broadcast can close TWO engine turns. The
 *     window is what the LAST completion event closes, i.e. everything after the
 *     completion event before it.
 *   - UNIT: a text BLOCK, not the turn. Live chunks carry one stable id per block
 *     and the reload splits a message into one entry per block, so the two line up
 *     block-wise. Concatenating the turn into one string (which is exactly what the
 *     buffer's own `accumulatedText` would give) makes every tool-using turn — most
 *     turns — mismatch and grow a duplicate bubble.
 */
function collectTurnTextBlocks(buffer: ActiveStream['buffer'], from: number, to: number): string[] {
  const byBlock = new Map<string, string>();
  const order: string[] = [];
  for (let i = from; i < to; i++) {
    const entry = buffer[i];
    if (entry.event !== 'message:chunk') continue;
    const data = entry.data as { messageId?: string; content?: string };
    const key = data.messageId ?? '';
    if (!byBlock.has(key)) order.push(key);
    byBlock.set(key, (byBlock.get(key) ?? '') + (data.content ?? ''));
  }
  return order.map((key) => byBlock.get(key) ?? '');
}

/**
 * Where the turn text a reload can show begins within `[from, to)`: right after the last
 * compaction boundary there, else `from`. An auto-compaction inside a turn starts a new
 * epoch and a Claude reload shows only the newest one — the text streamed before the boundary
 * is recorded in the epoch before it, so compared with the list it reads as missing and
 * was put back in the wrong place. The 'start' notice is no boundary (nothing streams
 * while compaction runs).
 */
function afterLastCompactBoundary(buffer: ActiveStream['buffer'], from: number, to: number): number {
  for (let i = to - 1; i >= from; i--) {
    const entry = buffer[i];
    if (entry.event === 'system:compact' && (entry.data as CompactMetadata | undefined)?.phase !== 'start') return i + 1;
  }
  return from;
}

/** Index of the last buffer entry matching `event`, or -1. */
function lastIndexOfEvent(buffer: ActiveStream['buffer'], event: string, before?: number): number {
  for (let i = (before ?? buffer.length) - 1; i >= 0; i--) {
    if (buffer[i].event === event) return i;
  }
  return -1;
}

/**
 * The floor the comparison stands on: text the reload parser DISCARDS can never be
 * matched by any comparison rule, so without this every one of them would become a
 * synthesized bubble. Blank blocks are an everyday case (the client's own comment
 * calls them out "e.g. before thinking blocks"), and "No response requested." is what
 * the harness emits for an empty assistant turn — today the client scrubs both out of
 * the live segment, but a synthesized entry renders as HISTORY and never meets that
 * filter. Same predicate as the parser, reused rather than re-derived.
 */
function isDiscardedByReload(text: string): boolean {
  const trimmed = text.trim();
  return !trimmed || trimmed === '(no content)' || isInterruptFillerText(text);
}

/**
 * Which of this turn's blocks does the reload list NOT contain?
 *
 * Compared against THIS TURN's assistant entries only (written at or after the
 * stream's start — the same bound the stderr cause uses), never the whole list: the
 * reload is the entire conversation, so an earlier answer with the same text would
 * otherwise "match" a direct-dispatch result the record never got, and the result
 * would vanish (RU-01.2.1 v2 verify34 #50). An entry whose time cannot be read counts
 * as this turn — dropping it would leave an ordinary turn's text unmatched and grow
 * a duplicate bubble on every turn, the wider failure of the two.
 *
 * Matched by count: each record entry pairs with one block, so two equal blocks
 * against one record entry leave one missing. Not a byte-for-byte compare: the parser
 * trims and blanks `<local-command-*>` wrappers, so equal-after-trim is the rule.
 */
function blocksMissingFromReload(reloaded: HistoryMessage[], blocks: string[], sinceMs: number): string[] {
  const available = new Map<string, number>();
  for (const m of reloaded) {
    if (m.type !== 'assistant') continue;
    if (Date.parse(m.timestamp) < sinceMs) continue;
    const key = m.content.trim();
    available.set(key, (available.get(key) ?? 0) + 1);
  }
  return blocks.filter((block) => {
    const key = block.trim();
    const left = available.get(key) ?? 0;
    if (left === 0) return true;
    available.set(key, left - 1);
    return false;
  });
}

interface TurnRescue {
  /** Text blocks this turn produced that the reload does not contain. */
  missingBlocks: string[];
  /** True when the turn completed successfully but produced nothing at all. */
  emptyResult: boolean;
}

/**
 * Story BS-19 — decide what (if anything) has to be added to the reload list.
 *
 * The exclusions live here, in ONE early-return block, and cover BOTH outputs.
 * Splitting them (gating only the notice, or only the synthesized message) leaves the
 * other one leaking into every conversation, which is how each of them was found.
 */
function rescueTurnOutput(stream: ActiveStream | undefined, reloaded: HistoryMessage[]): TurnRescue | null {
  if (!stream) return null;
  // Provider axis. "Absent ⇒ claude" is the type contract, so the test is
  // "is it codex", never "is it claude" — the latter dies on every stream that
  // leaves the field unset, and the fixtures that would catch that leave it unset too.
  if (stream.provider === 'codex') return null;
  // Transmission axis — orthogonal to the above. The PTY path streams a
  // screen-scraped PROVISIONAL body and then the record-derived CANONICAL body into
  // the same buffer, so "this turn's text" can never equal a reload entry. Same
  // polarity rule for the same reason: a headless stream never sets this.
  if (stream.engineMode === 'cli') return null;
  // Stopped turns. A cancelled turn's partial output is missing from the record for
  // exactly the reason a direct-dispatch result is, so the two are indistinguishable
  // here — without this, every cancelled turn's abandoned text would come back.
  // There are THREE stop signals, not one: a hard abort, Story 38.3's turn-only
  // interrupt (Stop on an SDK session — the abort signal stays UNSET), and Story
  // 38.7's inactivity timeout. The latter two still emit a completion event carrying
  // the accumulated partial text, so the completion gate below does not catch them.
  if (stream.abortController.signal.aborted || stream.userInterrupted || stream.timedOut) return null;

  const buffer = stream.buffer;
  const lastComplete = lastIndexOfEvent(buffer, 'message:complete');
  // No completion event ⇒ the turn DIED (engine error, auth expiry, process death);
  // a turn that ended on an error result has one, and is caught just below.
  // Such a turn satisfies "empty body, no assistant text" word for word, and its
  // partial text is missing from the record word for word — both outputs would fire
  // on top of the error card the client already shows.
  if (lastComplete === -1) return null;

  const windowStart = lastIndexOfEvent(buffer, 'message:complete', lastComplete) + 1;
  // A turn that ended on an error RESULT (a denied or auto-denied tool, max turns, a
  // budget cap) DOES emit a completion event — its result:error comes first, in the
  // same window. The client already shows that error card, so the same rule as a dead
  // turn: neither output (RU-01.2.1 v2 verify2 #33 — reachable since #7 made the
  // completion event reach the buffer).
  if (lastIndexOfEvent(buffer, 'result:error', lastComplete) >= windowStart) return null;
  const completion = buffer[lastComplete].data as { content?: string };

  // A real compaction ends exactly like a silent failure — success, empty body, zero
  // assistant text (measured 2026-08-12: pre 29682 → post 2620 tokens, body 0 chars).
  // It is hidden from the palette but alive as a favorites chip, so users do press it.
  const compacted = lastIndexOfEvent(buffer, 'system:compact', lastComplete) >= windowStart;

  const blocks = collectTurnTextBlocks(buffer, afterLastCompactBoundary(buffer, windowStart, lastComplete), lastComplete)
    .filter((text) => !isDiscardedByReload(text));

  return {
    missingBlocks: blocksMissingFromReload(reloaded, blocks, stream.startedAt),
    emptyResult: !compacted && blocks.length === 0 && !(completion.content ?? '').trim(),
  };
}

/** Build the synthesized history entry. Same shape the reload parser produces —
 * no new message type: a fresh id, an ISO timestamp, and NO parentId (there is no
 * branch to hang it off, since the record has no such message). */
function synthesizedAssistantMessage(content: string): HistoryMessage {
  return {
    id: `bs19-${randomUUID()}`,
    type: 'assistant',
    content,
    timestamp: new Date().toISOString(),
  };
}

const LOCAL_STDERR_OPEN = '<local-command-stderr>';
const LOCAL_STDERR_CLOSE = '</local-command-stderr>';

/**
 * The reason a command produced nothing, if the harness left one.
 *
 * It is read off the RELOAD LIST, not the stream buffer. The harness delivers it as
 * a user-role text message, and the stream parser's user branch drops that kind of
 * text without emitting any signal, so it never reaches the buffer at all. It does
 * survive into the session record (measured 2026-08-12), and the reload's
 * command-tag cleanup blanks `<local-command-stdout>` / `<local-command-caveat>`
 * but passes stderr through untouched.
 *
 * Bounded to records from THIS turn — an older failure's message is still in the
 * list and would otherwise be quoted as the cause of an unrelated one.
 */
function extractLocalCommandStderr(reloaded: HistoryMessage[], sinceMs: number): string | null {
  for (let i = reloaded.length - 1; i >= 0; i--) {
    const m = reloaded[i];
    if (m.type !== 'user') continue;
    if (Date.parse(m.timestamp) < sinceMs) break;
    const open = m.content.indexOf(LOCAL_STDERR_OPEN);
    if (open === -1) continue;
    const rest = m.content.slice(open + LOCAL_STDERR_OPEN.length);
    const close = rest.indexOf(LOCAL_STDERR_CLOSE);
    const body = (close === -1 ? rest : rest.slice(0, close)).trim();
    if (body) return body;
  }
  return null;
}

/**
 * AC8's notice: the command reported success but produced no output at all.
 * Server-built, so the wording comes from the SERVER translation resources — the
 * client's bundle is a separate file set and a key put there would not resolve here.
 */
function emptyCommandResultNotice(reloaded: HistoryMessage[], sinceMs: number, lang: string): string {
  const t = i18next.getFixedT(lang);
  const notice = t('ws.commandResult.empty');
  const cause = extractLocalCommandStderr(reloaded, sinceMs);
  return cause ? `${notice}\n\n\`\`\`\n${cause}\n\`\`\`` : notice;
}

/**
 * RU-08 v2 #43: the stopped turn as the store keeps it — the text blocks it showed live, by
 * the rescue's own rule (whole buffer: a stopped turn has no completion window to bound
 * it; blocks the reload discards left out). A screen-scraped CLI stream's text is a
 * provisional body no record entry matches (rescueTurnOutput skips it for that reason), so
 * only the stop itself is kept for it.
 */
function stoppedTurnRecord(stream: ActiveStream): StoppedTurnRecord {
  // A Codex reload is one linear transcript across compactions — its pre-compact text stays shown.
  const end = stream.buffer.length;
  const from = stream.provider === 'codex' ? 0 : afterLastCompactBoundary(stream.buffer, 0, end);
  const texts = stream.engineMode === 'cli' ? [] : collectTurnTextBlocks(stream.buffer, from, end)
    .filter((text) => !isDiscardedByReload(text));
  return {
    startedAt: new Date(stream.startedAt).toISOString(),
    endedAt: new Date().toISOString(),
    ...(texts.length > 0 && { texts }),
  };
}

/**
 * "A person stopped this turn" — the turn record's own rule (classifyTurnOutcome), not
 * the abort signal alone: Story 38.3's interrupt stop (Stop on a resident SDK engine,
 * a chain item's removal / clear) leaves the signal unset, so its turn ended without
 * the "stopped" card the other engines' stops get; and a timeout is no person's stop
 * (it has its own error card) even where it hard-aborts (RU-01.2.1 v2 verify2 #31).
 */
function isPersonStop(stream: ActiveStream): boolean {
  return classifyTurnOutcome({
    sendSuccess: false,
    userInterrupted: !!stream.userInterrupted,
    timedOut: !!stream.timedOut,
    aborted: stream.abortController.signal.aborted,
    abortReason: stream.abortController.signal.reason,
  }) === 'aborted';
}

/**
 * RU-08 v2 #43 · #44 · #45 (owner answer Q65 ⓑ): keep the stopped turn for the reloads, once
 * per stream. Two places learn the turn is over: its own turn end, and — when a person
 * re-sends before the stop finished — the chat:send that replaces it (whose old turn end
 * then skips the whole turn-end work, verify43). `endedAt` is taken now, before the
 * replacement's message is recorded, so the span ends ahead of that message.
 */
function rememberStoppedTurn(sessionId: string, stream: ActiveStream): Promise<void> {
  if (stream.stoppedTurnRemembered) return Promise.resolve();
  stream.stoppedTurnRemembered = true;
  return stoppedTurnStore.remember(sessionId, stoppedTurnRecord(stream));
}

async function completeBufferAndBroadcast(sessionId: string, projectSlug: string | null | undefined, stream?: ActiveStream, lang?: string): Promise<void> {
  const aborted = !!stream && isPersonStop(stream);
  const stopped: TurnStop | undefined = aborted && stream ? { by: stream.stopRequestedBy, since: stream.startedAt } : undefined;
  const usage = stream?.deferredUsage;

  // Story 47.2: the single turn-end chokepoint every path reaches (chat:send finally,
  // spawn finally, chain drain finally, finalizeStream for the headless path) — so
  // the stop reach deadline is disarmed here, once, instead of at each `status =
  // 'completed'` assignment.
  settleStopReachTimer(stream);

  // Guard: if a new stream has taken over during async polling, skip emit
  // to prevent overwriting the newer stream's client state with stale data.
  const isStreamReplaced = () => stream && activeStreams.has(sessionId) && activeStreams.get(sessionId) !== stream;

  // RU-08 v2 #43 · #44 · #45 (owner answer Q65 ⓑ): the record the screens are rebuilt from
  // does not always say a person stopped this turn (a closed engine, a turn the model never
  // took) or hold what it showed (a Codex record writes only finished answers). Kept before
  // the reload below, which reads it back (the store runs a session's operations in order).
  if (aborted && stream) await rememberStoppedTurn(sessionId, stream);

  if (projectSlug) {
    try {
      const reload = newReloadTiming();
      const { messages, stableWaitMs, stable } = await pollFileStabilityThenReload(sessionId, projectSlug, reload, stream?.provider);
      if (isStreamReplaced()) {
        log.info(`completeBufferAndBroadcast: stream replaced during JSONL polling, skipping emit for ${sessionId}`);
        sessionBufferManager.setStreaming(sessionId, false);
        return;
      }
      // Story BS-19: the ONLY place the rescue is applied — the two paths below do
      // not reload at all (they broadcast the session buffer as-is), so nothing is
      // being deleted there and adding to them would duplicate live text.
      //
      // Append to the returned array and STOP. The reload plants that very array in
      // the session buffer by reference and hands it back, so calling addMessage as
      // well would put the same entry in twice.
      const rescueStartedAt = performance.now();
      const rescue = rescueTurnOutput(stream, messages);
      if (rescue) {
        for (const block of rescue.missingBlocks) {
          messages.push(synthesizedAssistantMessage(block));
        }
        if (rescue.emptyResult) {
          messages.push(
            synthesizedAssistantMessage(
              emptyCommandResultNotice(messages, stream!.startedAt, lang ?? 'en'),
            ),
          );
        }
      }
      const rescueMs = performance.now() - rescueStartedAt;
      sessionBufferManager.setStreaming(sessionId, false);
      const sendStartedAt = performance.now();
      const sent = emitCompleteMessages(sessionId, messages, { usage, ...(aborted && { aborted: true }) }, stopped);
      logTurnCost('turn-end', sessionId, {
        stableWait: stableWaitMs, stable, ...reloadStages(reload), rescue: rescueMs,
        fullSockets: sent.fullSockets, diffSockets: sent.diffSockets, diff: sent.diffMs,
        send: performance.now() - sendStartedAt,
      }, {
        ...(sent.fullSockets > 0 && { fullBytes: sent.full }),
        ...(sent.diff && { diffBytes: sent.diff }),
      });
    } catch (err) {
      log.error(`completeBufferAndBroadcast: failed for ${sessionId}:`, err);
      if (stream) stream.bufferUnconfirmed = true;
      if (isStreamReplaced()) {
        log.info(`completeBufferAndBroadcast: stream replaced (error path), skipping emit for ${sessionId}`);
        sessionBufferManager.setStreaming(sessionId, false);
        return;
      }
      sessionBufferManager.setStreaming(sessionId, false);
      emitFullCompleteMessages(sessionId, { usage, ...(aborted && { aborted: true }) }, stopped);
    }
  } else {
    if (stream) stream.bufferUnconfirmed = true;
    sessionBufferManager.setStreaming(sessionId, false);
    emitFullCompleteMessages(sessionId, { usage, ...(aborted && { aborted: true }) }, stopped);
  }
}

type CompleteMessagesExtras = { usage?: ChatUsage; aborted?: boolean };

/** A person's stop of the turn ending: who asked for it (absent: no socket did), and when the turn started (ms). */
type TurnStop = { by?: string; since: number };

/**
 * Index of the stopped turn's own stop card in `messages`, or -1: the last turn's card (a
 * `system`/`abort` message after the last person's message — the client's rule, utils/abortCard
 * lastTurnAbortIndex) dated within the turn. The date keeps a buffer sent as-is (a reload that
 * failed — it predates the turn) from passing off an earlier stopped turn's card as this one's.
 */
function stoppedTurnCardIndex(messages: readonly HistoryMessage[], since: number): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.type === 'user') return -1;
    if (m.type === 'system' && m.subtype === 'abort') return Date.parse(m.timestamp) >= since ? i : -1;
  }
  return -1;
}

/**
 * RU-08 v2 #47 (owner answer Q70 ⓑ): the "stopped" flag and the turn's stop card never go
 * out in one list. Every screen version adds its own "canceled by user" card on the flag
 * when the list holds none, and only the current one also knows to rewrite a card the list
 * holds — so an older (1.9.0) tab got two. With the card in the list:
 *  - the socket that asked for the stop gets the list WITHOUT that card, with the flag
 *    (its own card stands for it, as before). That list is not the canonical, so it is
 *    stamped for that socket alone (stampSocketSend — like the branch-switch reply): its
 *    next turn end is a full send, never a diff against an edition it does not hold;
 *  - every other socket gets the canonical (full or diff) WITHOUT the flag — the card speaks
 *    for itself (a person's stop, RU-08 v2 #46).
 * With no card in the list (a reload that failed, a store write that failed) the flag goes
 * to every socket, as before. Sends the stopper's payload; returns who was served and the
 * extras the others get.
 */
function sendStopperList(
  sessionId: string,
  messages: HistoryMessage[],
  extras: CompleteMessagesExtras,
  stopped: TurnStop | undefined,
  memberIds: readonly string[],
): { others: CompleteMessagesExtras; stopper?: string } {
  if (!extras.aborted || !stopped) return { others: extras };
  const cardAt = stoppedTurnCardIndex(messages, stopped.since);
  if (cardAt < 0) return { others: extras };
  const others: CompleteMessagesExtras = { ...extras };
  delete others.aborted;
  const stoppedBy = stopped.by;
  if (!stoppedBy || !memberIds.includes(stoppedBy)) return { others };
  const withoutCard = [...messages.slice(0, cardAt), ...messages.slice(cardAt + 1)];
  const edition = sessionBufferManager.stampSocketSend(sessionId, stoppedBy, withoutCard);
  io.to(stoppedBy).emit('stream:complete-messages', {
    sessionId, messages: withoutCard, ...(edition !== undefined && { edition }), ...extras,
  });
  return { others, stopper: stoppedBy };
}

/**
 * Story 57.2: the turn-end send, decided per socket. A socket that declared diff
 * support in its handshake AND holds the previous canonical edition gets a diff
 * (previous -> this canonical); every other room member gets the full canonical
 * with its edition. Every member still receives exactly one stream:complete-messages,
 * under the same event name (the client's stop watchdog is armed on that name).
 * The diff is computed only when at least one socket will receive it.
 */
function emitCompleteMessages(
  sessionId: string,
  messages: HistoryMessage[],
  turnExtras: CompleteMessagesExtras,
  stopped?: TurnStop,
): { full: StreamCompleteMessagesPayload; fullSockets: number; diff?: StreamCompleteMessagesPayload; diffSockets: number; diffMs: number } {
  const room = `session:${sessionId}`;
  const roomIds = [...(io.sockets.adapter.rooms.get(room) ?? [])];
  const { others: extras, stopper } = sendStopperList(sessionId, messages, turnExtras, stopped, roomIds);
  const memberIds = roomIds.filter((id) => id !== stopper);
  const roomButStopper = stopper ? io.to(room).except(stopper) : io.to(room);
  const previous = sessionBufferManager.lastSent(sessionId);
  const diffIds = previous
    ? memberIds.filter((id) => io.sockets.sockets.get(id)?.data.messagesDiff
      && sessionBufferManager.socketEdition(sessionId, id) === previous.edition)
    : [];
  const edition = sessionBufferManager.stampSend(sessionId, messages, memberIds);
  const full: StreamCompleteMessagesPayload = { sessionId, messages, ...(edition !== undefined && { edition }), ...extras };
  if (!previous || edition === undefined || diffIds.length === 0) {
    roomButStopper.emit('stream:complete-messages', full);
    return { full, fullSockets: roomIds.length, diffSockets: 0, diffMs: 0 };
  }
  const diffStartedAt = performance.now();
  const splice = computeMessagesDiff(previous.messages, messages);
  const diffMs = performance.now() - diffStartedAt;
  const diff: StreamCompleteMessagesPayload = {
    sessionId, diff: { fromEdition: previous.edition, toEdition: edition, ...splice }, ...extras,
  };
  const fullSockets = roomIds.length - diffIds.length;
  if (memberIds.length > diffIds.length) roomButStopper.except(diffIds).emit('stream:complete-messages', full);
  io.to(diffIds).emit('stream:complete-messages', diff);
  return { full, fullSockets, diff, diffSockets: diffIds.length, diffMs };
}

/**
 * Story 57.2: the reload-failure and no-project paths - no diff is built; the
 * buffer's content goes out whole with its edition, as before plus the number.
 */
function emitFullCompleteMessages(sessionId: string, turnExtras: CompleteMessagesExtras, stopped?: TurnStop): void {
  const room = `session:${sessionId}`;
  const messages = sessionBufferManager.get(sessionId)?.messages ?? [];
  const roomIds = [...(io.sockets.adapter.rooms.get(room) ?? [])];
  const { others: extras, stopper } = sendStopperList(sessionId, messages, turnExtras, stopped, roomIds);
  const edition = sessionBufferManager.stampSend(sessionId, messages, roomIds.filter((id) => id !== stopper));
  (stopper ? io.to(room).except(stopper) : io.to(room)).emit('stream:complete-messages', {
    sessionId, messages, ...(edition !== undefined && { edition }), ...extras,
  });
}

/**
 * Story 57.2: deliver the session BUFFER's canonical to one socket as
 * stream:history, stamped with its edition (and that socket's record updated).
 * Every join / resync site that sends the buffer goes through here; the
 * branch-switch reply does not - it is an explicit selection, not the buffer.
 * Returns the payload that went out (the turn-cost line reports its size).
 */
function emitBufferHistory(socket: Socket, payload: StreamHistoryPayload, atMost?: number): StreamHistoryPayload {
  const edition = sessionBufferManager.stampSend(payload.sessionId, payload.messages, [socket.id]);
  const sent = withHistoryWindow(socket, payload, edition, atMost);
  socket.emit('stream:history', sent);
  return sent;
}

/** Story 66.4 (AC 10, SM decision 9): how often a socket waiting for a history read hears how far it got. */
export const HISTORY_PROGRESS_INTERVAL_MS = 2000;

/**
 * Story 66.4 (AC 10): while `socket` waits for `read`, a `session:history-progress` every
 * interval — only when the read moved on since the last look, never on the clock alone: a read
 * that stalls (or an event loop that stops) goes quiet, and the screen's watchdog runs out as
 * before. Ends when the returned stop is called (the read settled), or once the socket left the
 * conversation or its connection.
 */
function watchHistoryProgress(socket: Socket, sessionId: string, read: FirstLoad): () => void {
  const bytesRead = (): number => read.progress.bytesRead + (read.progress.copyBytesRead ?? 0);
  let last = bytesRead();
  const timer = setInterval(() => {
    if (!socket.connected || socketSessionRoom.get(socket.id) !== sessionId) {
      clearInterval(timer);
      return;
    }
    const now = bytesRead();
    if (now <= last) return;
    last = now;
    socket.emit('session:history-progress', { sessionId, bytesRead: now });
  }, HISTORY_PROGRESS_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * RU-01.1.2 v2 #2: the buffer's canonical was replaced outside a turn end (a large
 * Codex transcript's background full read landed after the first entry answered
 * from its tail window). Every socket viewing the session gets the new canonical
 * in the resync reply's shape, so scrolling up reaches the older turns. The
 * replaced canonical is the end of the new one: the window reaches back to where
 * it starts, so whatever part of it a screen shows stays inside the reply.
 */
function pushReplacedCanonical(sessionId: string, previous: HistoryMessage[]): void {
  const buf = sessionBufferManager.get(sessionId);
  if (!buf) return;
  const heldFrom = Math.max(0, buf.messages.length - previous.length);
  for (const id of io.sockets.adapter.rooms.get(`session:${sessionId}`) ?? []) {
    const socket = io.sockets.sockets.get(id);
    if (socket?.connected) emitBufferHistory(socket, { sessionId, messages: buf.messages }, heldFrom);
  }
}

/**
 * Story 57.3: the send shape of a stamped canonical. A socket that declared
 * history-window support gets only the last window (aligned to a turn-group
 * start) plus where it starts and a summary of what precedes it; earlier pages
 * come from stream:load-prefix against the socket's record. The edition always
 * names the WHOLE array - the window is a send shape, never a canonical. No
 * edition (no buffer) -> no record to page from -> the whole array, as before.
 * `atMost` widens the window back to a client's current window start.
 */
function withHistoryWindow(
  socket: Socket,
  payload: StreamHistoryPayload,
  edition: number | undefined,
  atMost?: number,
): StreamHistoryPayload {
  if (edition === undefined) return payload;
  if (!socket.data.historyWindow) return { ...payload, edition };
  const cut = cutHistoryWindow(payload.messages, { atMost });
  if (cut.windowStart === 0) return { ...payload, edition };
  return { ...payload, edition, messages: cut.messages, windowStart: cut.windowStart, prefix: cut.prefix };
}

/**
 * Poll until the JSONL file size stabilizes (3 consecutive checks unchanged),
 * then reload the buffer from the confirmed JSONL data.
 * Used for both normal completion and abort — SDK writes asynchronously
 * after returning from sendMessageWithCallbacks.
 */
const FILE_POLL_INTERVAL_MS = 100;
/** Exported for Story 47.2's deadline arithmetic assertion — STOP_REACH_DEADLINE_MS is
 *  derived from the client watchdog MINUS this flush ceiling, and the test derives it
 *  from here rather than repeating the literal. */
export const FILE_POLL_TIMEOUT_MS = 5000;
const FILE_POLL_STABLE_COUNT = 3;

async function pollFileStabilityThenReload(
  sessionId: string,
  projectSlug: string,
  timing: ReloadTiming,
  provider: EngineProvider = 'claude',
): Promise<{ messages: HistoryMessage[]; stableWaitMs: number; stable: boolean }> {
  const svc = new SessionService();
  // Resolve once: Codex transcripts live in its native rollout store, not the
  // Claude project directory. A missing path still uses the bounded flush wait;
  // an unreadable store retains the locator's error rather than proving absence.
  const filePath = provider === 'codex'
    ? await svc.getCodexRolloutPath(projectSlug, sessionId)
    : svc.getSessionFilePath(projectSlug, sessionId);

  const getFileSize = (): number => {
    try { return filePath && existsSync(filePath) ? statSync(filePath).size : -1; } catch { return -1; }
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

  // Elapsed/stability ride the caller's single turn-cost line (Story 57.1).
  const stableWaitMs = Date.now() - startedAt;
  const messages = await sessionBufferManager.reloadFromJSONL(sessionId, projectSlug, undefined, timing);
  return { messages, stableWaitMs, stable: stableCount >= FILE_POLL_STABLE_COUNT };
}

/**
 * Story 57.1 — turn-cost instrumentation (the epic's stage baseline; 57.5 re-measures
 * through the same lines). One structured line per turn end / session join. Nothing
 * here reaches the wire.
 */
function newReloadTiming(): ReloadTiming {
  return { readParseMs: 0, bytesRead: 0, copyBytesRead: 0, cache: 'none', treeTransformMs: 0, records: 0, messages: 0 };
}

function reloadStages(t: ReloadTiming): Record<string, number | string> {
  return {
    // Story 66.2: `bytesRead` stays the transcript's bytes; the on-disk copy's are `copyBytesRead`.
    readParse: t.readParseMs, bytesRead: t.bytesRead, copyBytesRead: t.copyBytesRead, cache: t.cache,
    treeTransform: t.treeTransformMs, records: t.records, messages: t.messages,
  };
}

const TIMING_FIELDS = new Set(['stableWait', 'readParse', 'treeTransform', 'rescue', 'diff', 'send']);

/** `payloads`: log field name -> payload whose serialized size it reports (debug only). */
function logTurnCost(
  event: 'turn-end' | 'join-reload' | 'join-buffer',
  sessionId: string,
  stages: Record<string, number | boolean | string>,
  payloads: Record<string, unknown>,
): void {
  // Runs after the emit inside the callers' try blocks — a throw here must not
  // turn a delivered turn into the error-path fallback re-emit.
  try {
    const parts = Object.entries(stages).map(([k, v]) =>
      TIMING_FIELDS.has(k) && typeof v === 'number' ? `${k}=${v.toFixed(1)}ms` : `${k}=${v}`,
    );
    // Serialized size only at debug: stringifying a whole history is itself a
    // conversation-length-proportional cost the epic exists to remove.
    if (getEffectiveLogLevel() >= LogLevel.DEBUG) {
      for (const [field, payload] of Object.entries(payloads)) {
        parts.push(`${field}=${Buffer.byteLength(JSON.stringify(payload))}`);
      }
    }
    log.info(`turnCost: event=${event} session=${sessionId} ${parts.join(' ')}`);
    // Story 66.3: a join's reload stages ride its slow-request line too — the same values.
    if (event !== 'turn-end') {
      for (const [k, v] of Object.entries(stages)) {
        if (TIMING_FIELDS.has(k) && typeof v === 'number') markRequestStage(`history.${k}`, v);
      }
    }
  } catch { /* instrumentation is best-effort */ }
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
 *
 * Story 47.2 (AC3): `keepRunning` is REQUIRED here even though the poller's own option is
 * optional. The defect this story fixed was not a missing check — the poller has always
 * re-checked every iteration — but a browser call site that never handed one over, and the
 * interrupt route deliberately leaves the abort signal unset, so a hold with no
 * `keepRunning` ignores the Stop button for the full 30 minute cap. As an optional
 * parameter that regression is invisible: deleting a closure at any of the three call sites
 * is neither a type error nor a red test. Required, the compiler is the guard.
 */
async function waitForBackgroundTasks(
  tracker: import('../utils/backgroundTaskTracker.js').BackgroundTaskTracker,
  sessionId: string,
  projectSlug: string | null | undefined,
  abortSignal: AbortSignal | undefined,
  callbacks: import('@hammoc/shared').StreamCallbacks | undefined,
  keepRunning: () => boolean,
  /**
   * SR-A v2 #2: whether a permission / question card is parked on this turn — the silence
   * budget stands still while it is (see BackgroundWaitOptions.humanWaitPending). Required for
   * the same reason as `keepRunning`: a call site that forgot it would quietly bring back the
   * denial nobody made.
   */
  humanWaitPending: () => boolean,
  /**
   * Story 47.3 (AC3): this session's resolved ledger-hold watchdog, so the poller
   * net is bounded by the same number the stream-side hold used. REQUIRED for the
   * same reason `keepRunning` is — as an optional parameter, a call site that
   * forgets it silently falls back to the default while the user's preference says
   * otherwise, and that regression is neither a type error nor a red test.
   * `undefined` is a legitimate value (no preference resolved for this turn), but
   * it has to be said out loud.
   */
  timeoutMs: number | undefined,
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
    keepRunning,
    humanWaitPending,
    callbacks,
    ...(timeoutMs !== undefined && { timeoutMs }),
    // The poller logs its own exit line ("background wait interrupted") — this prefix is
    // what ties that line back to the session's stop event, so keep the id fragment.
    logPrefix: `[BG-WAIT ${sessionId.slice(0, 8)}]`,
  });
}

// ── Story 53.1: real-server turn observation (contract ⑥ / AC4) ─────────────
// Every ActiveStream lifetime is registered as an in-flight turn on the shared
// ownership ledger under its REAL session id — ALL turns, owned or not: the
// ledger's waitForIdle consumer is precisely the UNOWNED-session load path
// (contract ②), and noteTurn itself forwards owned sessions' external turns to
// the owner's hook (contract ④). Streams born under a provisional key
// ('pending-<socketid>' / 'mcp-spawn-<uuid>') register at rekey time, when the
// engine confirms the real id.
const PROVISIONAL_STREAM_KEY_RE = /^(pending-|mcp-spawn-)/;
function noteStreamTurn(stream: ActiveStream): void {
  if (PROVISIONAL_STREAM_KEY_RE.test(stream.sessionId)) return;
  if (!stream.turnObservation) {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    stream.turnObservation = { promise, resolve, notedIds: new Set() };
  }
  const obs = stream.turnObservation;
  if (obs.notedIds.has(stream.sessionId)) return;
  obs.notedIds.add(stream.sessionId);
  sharedSessionOwnershipLedger.noteTurn(stream.sessionId, obs.promise);
}
/** Settle the stream's ledger registration(s). Called at every turn-end finally
 *  (covers replaced streams, whose cleanupStream is skipped) AND inside
 *  cleanupStream as the safety net — double-resolve is a no-op. */
function settleStreamTurn(stream: ActiveStream | undefined): void {
  stream?.turnObservation?.resolve();
  // A park cannot outlive its turn. A Codex async question is the one park a turn
  // can end around (Codex cancels / fails / exits while it waits) — left parked it
  // would never be answered and would pin the session "alive" for the residency sweep.
  // A card raised here from outside the turn (an ended turn's follow-up) is not this turn's:
  // it is raised again on the next live stream rather than refused (SR-A v2 verify5 신규-A).
  if (stream) {
    for (const pending of stream.pendingPermissions.values()) {
      if (pending.outOfTurn) pending.outOfTurn.hostEnded = true;
    }
    settleStreamPermissions(stream, stream.sessionId);
  }
}
// Denial-message owner identity (53.1 SM Decision 2) now lives in
// runnerOwnerSurface.sessionOwnerLabel — Story 53.2 unified the resolution
// ladder across every contract-⑥ denial assembler and the client surface.

/** Clean up a stream from activeStreams immediately.
 *  Story 27.1: SessionBufferManager retains the messages; no completedBuffer needed. */
function cleanupStream(streamKey: string, expectedStream?: ActiveStream) {
  const current = activeStreams.get(streamKey);

  // Identity guard: if caller specifies the expected stream but a replacement has
  // taken over, don't delete activeStreams (would remove the new stream).
  const replaced = expectedStream && current !== expectedStream;

  // Story 53.1 safety net: whichever stream this cleanup is about (the caller's
  // expected stream, else the current one) has ended its turn — settle its
  // ledger registration even when the map entry was already replaced.
  settleStreamTurn(expectedStream ?? current);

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
    scriptRunnerHub.notifySessionChange(streamKey);
    for (const [sockId, sessId] of socketToSession.entries()) {
      if (sessId === streamKey) socketToSession.delete(sockId);
    }
    // SR-A v2 #7: the leave / disconnect seams drop a session's buffer only while no stream
    // is active, so a turn its last viewer walked away from (or a runner / chain / schedule
    // turn nobody watched) kept the whole conversation in memory for the server's lifetime
    // — and the next visit served that copy instead of re-reading the transcript. The turn
    // end is that seam's missing half: same rule, applied once the stream is gone — unless the
    // turn end could not re-read the transcript, when the buffer is the only copy of the output.
    // Story 66.2: let go rather than dropped — kept a few minutes for a screen coming back, which
    // gets it only while the transcript is as this turn end read it (the CLI screen still goes).
    const room = io?.sockets.adapter.rooms.get(`session:${streamKey}`);
    if ((!room || room.size === 0) && !(expectedStream ?? current)?.bufferUnconfirmed) {
      sessionBufferManager.release(streamKey);
      deleteCliScreen(streamKey);
    }
    // RU-01.2.1 v2 #57: a turn that ended here took the engine over from any earlier stopped
    // turn's follow-up watch (a follow-up's own card stream is part of that follow-up); a
    // turn a person stopped over pending background tasks arms the next one.
    const ended = expectedStream ?? current;
    if (ended && !ended.followUpCards) followUpWatches.delete(streamKey);
    if (ended) watchStoppedTurnFollowUp(ended);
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
  // Story 47.2 (AC1): read liveness ONCE as three values and derive the boolean from it.
  // The log needs to tell `absent` (CLI/Codex — no isLive member) from `live`, while the
  // decision only needs "not dead"; computing them separately is exactly the two-sources-
  // of-one-truth shape this epic exists to remove. Convention is the residency
  // registry's: only an explicit false is dead, absence means live.
  const liveness: 'live' | 'dead' | 'absent' =
    svc?.isLive === undefined ? 'absent' : (svc.isLive() ? 'live' : 'dead');
  const canInterrupt = !!svc?.interrupt;
  // Story BS-32: steers the engine has not taken off its queue yet. An interrupt
  // would hand them the engine's next turn; closing the engine first drops them.
  const queuedSteers = svc?.queuedSteerCount?.() ?? 0;
  const strategy = resolveStopStrategy({
    engineMode: stream.engineMode,
    canInterrupt,
    engineAlive: liveness !== 'dead',
    hasQueuedSteers: queuedSteers > 0,
  });
  log.info(`[STOP] decision: session=${stream.sessionId}, reason=${reason}, strategy=${strategy}, liveness=${liveness}, canInterrupt=${canInterrupt}, engineMode=${stream.engineMode ?? 'none'}, queuedSteers=${queuedSteers}`);
  if (strategy === 'abort' && queuedSteers > 0) {
    // The 47.2 hard stop, taken up front: a hard abort alone does not reach a
    // resident query, so the engine is closed too — before it can take them.
    promoteToHardStop(stream, reason, 'queued-steers', `queuedSteers=${queuedSteers}`);
  } else if (strategy === 'interrupt') {
    const requestedAt = Date.now();
    Promise.resolve(svc!.interrupt!()).catch((err) => {
      promoteToHardStop(stream, reason, 'interrupt-threw', `err=${err instanceof Error ? err.message : String(err)}`);
    });
    // Story 47.2 (AC2): fire-and-forget is not enough — an interrupt that returns
    // silently (no live query to interrupt) or never answers leaves the turn running
    // forever, and no exception means the catch above never fires. Ask the only question
    // the server can answer from its own state — "is this turn over?" — at a deadline,
    // and promote if it is not. That makes throw / silent-return / no-answer converge on
    // the same ending without interpreting anything the SDK returns.
    //
    // Applies to ALL FOUR requestTurnStop callers (Stop button, chain item removal, chain
    // clear, inactivity timeout): the first three set `userInterrupted` and the last sets
    // `timedOut` BEFORE calling, so promotion and the background-wait exit (AC3) mean the
    // same thing on every one of them — a chain cancel ends exactly like a Stop press and
    // needs no branch of its own.
    if (stream.stopReachTimer) clearTimeout(stream.stopReachTimer);
    stream.stopReachTimer = setTimeout(() => {
      stream.stopReachTimer = undefined;
      // Identity guard: a stop is very often followed immediately by a new send, which
      // builds a NEW ActiveStream for the same session. Without this the deadline would
      // hard-stop the turn the user just started — worse than the bug being fixed. Same
      // idiom as cleanupStream's `replaced` check.
      if (activeStreams.get(stream.sessionId) !== stream) return;
      if (stream.status !== 'running') return;
      promoteToHardStop(stream, reason, 'deadline', `elapsedMs=${Date.now() - requestedAt}`);
    }, STOP_REACH_DEADLINE_MS);
  } else {
    stream.abortController.abort(reason);
  }
}

/**
 * Story 47.2 (AC2): the hard stop a failed/unreachable interrupt is promoted to.
 *
 * Extracted from the interrupt catch block, not newly invented — a hard abort ALONE does
 * not reach a resident live query (38.7: the per-turn controller was never wired to it
 * and processStream does not poll the signal), so the abort must be paired with closing
 * the engine via the registry. That unsticks the parked stream and makes the next send
 * resume fresh from the JSONL (the crash-reconnect path), which is why over-promotion
 * costs an engine restart rather than the conversation.
 */
function promoteToHardStop(stream: ActiveStream, reason: string, cause: string, detail: string): void {
  log.warn(`[STOP] promoted to hard stop: session=${stream.sessionId}, reason=${reason}, cause=${cause}, ${detail}`);
  // Disarm the deadline HERE rather than leaving it to the turn end, and without the
  // "reached in time" line — this stop is being promoted right now, so that line would be
  // the opposite of what happened, in the exact log the C-07-05 scenario reads as its only
  // evidence about the deadline value. Reaching this with the timer still armed is the
  // interrupt-threw route's case (the deadline route nulls its own handle before calling);
  // left armed it would also promote a second time if the abort does not end the turn.
  if (stream.stopReachTimer) {
    clearTimeout(stream.stopReachTimer);
    stream.stopReachTimer = undefined;
  }
  stream.abortController.abort(reason);
  // Close only THIS turn's engine. A late interrupt rejection can land after a new
  // send replaced this stopping stream and registered its own resident engine under
  // the same session id — the registry asks nothing about identity, so an unguarded
  // remove closed the new turn's engine (same idiom as the turn-end reconciliation).
  const own = stream.chatService;
  if (own && engineResidency.peek(stream.sessionId) === own) {
    void engineResidency.remove(stream.sessionId);
  }
}

/**
 * Story 47.2 (AC5): disarm the reach deadline at turn end and record that the interrupt
 * DID reach in time.
 *
 * The info line has to be emitted here rather than in the timer callback: on a healthy
 * stop the turn ends first and takes the timer with it, so the callback never runs at
 * all. Without this line "no promotion warn" would be indistinguishable from "the
 * promotion logging is broken", and the C-07-05 scenario would lose the only signal that
 * watches whether STOP_REACH_DEADLINE_MS is long enough for a real interrupt.
 *
 * The timer's own guards stay authoritative (it re-checks stream identity and status), so
 * a missed clear can never mis-fire — this is hygiene plus evidence, not correctness.
 */
function settleStopReachTimer(stream?: ActiveStream): void {
  if (!stream?.stopReachTimer) return;
  clearTimeout(stream.stopReachTimer);
  stream.stopReachTimer = undefined;
  log.info(`[STOP] reached in time: session=${stream.sessionId}, turn ended before the ${STOP_REACH_DEADLINE_MS}ms deadline — no promotion needed`);
}

/** What a stop request found and did — the MCP session-stop tool reports this verbatim. */
export interface StopSessionTurnResult {
  /** True when a running turn existed and the stop was routed to it (interrupt/abort). */
  hadRunningStream: boolean;
  /** Pending prompt-chain items cleared by this stop (the chat:abort chain-clear mirror). */
  chainCleared: number;
}

/**
 * The UI Stop button's operative core, extracted from the `chat:abort` socket handler so
 * the MCP session-stop tool and the socket path share ONE stop route (no MCP-only process
 * kill). Semantics are exactly chat:abort's: notify viewers, settle parked permissions,
 * mark the turn user-interrupted (its interrupt error result is suppressed), route to
 * interrupt (SDK, turn-only) or hard abort (CLI / boot window) via requestTurnStop, and
 * clear any pending prompt chain. Background-wait loops exit through the same
 * `userInterrupted` flag (`shouldContinueBackgroundWait`), so queued/background work
 * follows the existing Stop meaning too. Safe on a session with no running turn — the
 * chain clear still applies (chat:abort behavior) and `hadRunningStream: false` reports it.
 *
 * The stop reason is FIXED to 'user-abort' on purpose: the abort signal's reason string is
 * a classifier key downstream — handleChatSend's abort catch, onError's suppress list, and
 * the chain-drain cancel classifier all treat exactly 'user-abort' as "intentional stop,
 * end quietly". A novel reason (e.g. 'mcp-stop') would fall through those as an ERROR
 * (error broadcast + Telegram notify + chain items recorded as failures) on every
 * abort-strategy engine (codex / CLI / hard-stop promotion). Caller attribution belongs in
 * the caller's own log line, not on this signal.
 */
export function stopSessionTurn(sessionId: string): StopSessionTurnResult {
  const stream = activeStreams.get(sessionId);
  const hadRunningStream = !!stream && stopRunningStream(stream);

  // Also clear any pending prompt chain — the caller expects everything to stop.
  // Always bump generation to invalidate any in-flight drain timers,
  // even if chainState is already empty (stale timer edge case).
  const gen = (chainDrainGeneration.get(sessionId) || 0) + 1;
  chainDrainGeneration.set(sessionId, gen);
  const chainItems = chainState.get(sessionId);
  let chainCleared = 0;
  // Nothing is left waiting for a person to continue (RU-01.2.1 v2 #53).
  releaseChainHalt(sessionId, 'the turn was stopped and the chain cleared');
  if (chainItems && chainItems.length > 0) {
    chainCleared = chainItems.filter((item) => item.status === 'pending').length;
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
  return { hadRunningStream, chainCleared };
}

/** The Stop path's turn half: stop ONE stream's turn if it is still running
 * (false = it was not). Touches nothing else on the session — the chain clear
 * is stopSessionTurn's, so a runner stopping its own turn (ISSUE-161) leaves
 * the user's queued messages alone. Exported for the runner's resume legs
 * (RU-14.3 v2 #12): a host stop of a claimed turn takes this same path — an
 * interrupt that lets the engine write its partial answer — instead of
 * aborting the turn's engine query outright. */
export function stopRunningStream(stream: ActiveStream): boolean {
  if (stream.status !== 'running') return false;
  const sessionId = stream.sessionId;
  // Emit stop notification to all connected viewers BEFORE triggering the stop.
  // This ensures passive viewers (who didn't initiate it) also receive a
  // completion signal, preventing them from being stuck in isStreaming=true.
  for (const sock of stream.sockets) {
    sock.emit('stream:detached', { sessionId, reason: 'user-abort' });
  }
  // Settle any parked permission/AskUserQuestion first so canUseTool unblocks
  // and nothing leaks — for both engines. Story 38.3 AC1 / 38.7: then mark the
  // turn as a user stop (its interrupt error result is suppressed) and route to
  // interrupt (SDK, turn-only — the session survives so it can continue) or a
  // hard abort (CLI / boot window). On a resident SDK engine this is the ONLY
  // way to reach the reused live query.
  stopTurnOverCards(stream, 'user-abort');
  return true;
}

/**
 * The Claude permission mode a stream may surface (stream:status) or persist
 * (session ledger). A codex stream has no such axis — its engine stores the
 * field inert (Story 41.3) — so for it this is undefined, never the inert value.
 * A pick the running engine refused and deferred to the next turn is the conversation's
 * mode, not the engine's (ActiveStream.deferredPermissionMode — RU-01.2.1 v2 verify36 #51).
 */
function claudePermissionModeOf(stream: ActiveStream): PermissionMode | undefined {
  if (stream.provider === 'codex') return undefined;
  return stream.deferredPermissionMode ?? stream.chatService?.getPermissionMode();
}

/**
 * A send's EXPLICIT Claude model / effort pick (the client flags it — the bare `model` field
 * also carries default-chain resolutions). Every turn entry puts it on the stream in the same
 * synchronous step that registers the stream, so a join never sees the stream without it:
 * the headless entries await a buffer hydration between registration and handleChatSend
 * (RU-03.2.1 v2 verify7 신규-진행중모델), and handleChatSend sets the same value again.
 */
function explicitClaudeSelectionOf(data: { model?: string; modelExplicit?: boolean; modelDefault?: boolean; effort?: ThinkingEffort; effortExplicit?: boolean; effortDefault?: boolean }): SessionSelection | undefined {
  // RU-01.2.1 v2 #58 (G-3 r10-95 ⓒ, the Claude side of RU-08 #48): an axis the person sent at
  // "Default" is a pick too — it clears the recorded one (`null`) so this turn and the next
  // follow the default chain. An axis the turn says nothing about (a turn the server opened
  // on its own) leaves the record alone, and the turn follows it.
  const model = data.modelExplicit && data.model ? data.model : data.modelDefault === true ? null : undefined;
  const effort = data.effortExplicit && data.effort ? data.effort : data.effortDefault === true ? null : undefined;
  return model !== undefined || effort !== undefined
    ? { ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) }
    : undefined;
}

/**
 * The conversation's explicit Claude model / effort pick for a join reply — newest first:
 * the live turn's own pick (held from send acceptance), a parked pick (not yet folded in by
 * its turn end), then the index record. The screen resets the selector on every
 * conversation switch and relies on the join reply to restore this, so every join branch
 * carries it — idle, running and just-ended alike (RU-03.2.1 v2 verify5 신규-진행중모델:
 * only the idle branch did, so a fork or a conversation re-entered mid-turn sent its next
 * turn on the default model; verify6: before session init the running branch read the
 * older record pick back).
 */
function claudeSelectionForJoin(
  entry: import('@hammoc/shared').SessionIndexEntry | null | undefined,
  parked: SessionSelection | undefined,
  liveStream?: ActiveStream,
): { claudeModel?: string; claudeEffort?: ThinkingEffort } {
  if (entry?.provider === 'codex') return {};
  const turnPick = liveStream?.claudeSelection;
  // #58: a newer "Default" (null) stops the lookup — the older pick it cleared is not restored.
  const newest = <T>(...layers: (T | null | undefined)[]): T | undefined => {
    for (const layer of layers) if (layer !== undefined) return layer ?? undefined;
    return undefined;
  };
  const claudeModel = newest(turnPick?.model, parked?.model, entry?.claudeModel);
  const claudeEffort = newest(turnPick?.effort, parked?.effort, entry?.claudeEffort);
  return { ...(claudeModel ? { claudeModel } : {}), ...(claudeEffort ? { claudeEffort } : {}) };
}

/**
 * The mode a turn end writes to the conversation's permission memory — the one rule
 * every turn-end path shares. A runner turn's mode is the instance's (its run level,
 * clamped to the ceiling), not the session's: persisting it would overwrite the mode
 * the user picked for their next message, or hand a conversation a runner created a
 * wide mode nobody chose there (RU-01.2.1 v2 #21 — the spawn leg wrote it). A turn another
 * conversation's tool call opened or queued runs at that conversation's ceiling — the same
 * (RU-05.3 v2 #2, ActiveStream.foreignPermissionMode). So does a runner turn's snippet
 * tail drained as an ordinary turn — it replays the runner's mode (ActiveStream.runnerSettings).
 */
function turnEndPermissionModeToPersist(stream: ActiveStream): PermissionMode | undefined {
  return stream.runnerTurn || stream.runnerSettings || stream.foreignPermissionMode ? undefined : claudePermissionModeOf(stream);
}

/**
 * The Codex counterpart of turnEndPermissionModeToPersist: only a turn whose two policy
 * axes came from this conversation's own controls (a person's send carries both) speaks
 * for the conversation's approval/sandbox settings. Any other turn — a foreign cap, a
 * runner turn or its snippet tail, empty axes filled from the project defaults — records
 * and broadcasts the conversation's pair instead (codexConversationPolicy.ts; RU-01.2.1 v2
 * #36, verify5, verify6).
 */
function codexPolicyIsConversations(stream: ActiveStream, data: { codexApprovalPolicy?: CodexApprovalPolicy; codexSandboxPolicy?: CodexSandboxPolicy; codexPolicyCap?: CodexPolicyCap }): boolean {
  return !stream.runnerTurn && !stream.runnerSettings && !stream.foreignPermissionMode && !data.codexPolicyCap
    && !!data.codexApprovalPolicy && !!data.codexSandboxPolicy;
}

/**
 * Permission-memory writes in flight. Every turn end starts its write in the synchronous
 * step that drops its stream (cleanupStream), so a project delete that saw the stream go
 * finds the write here and waits for it — the write would otherwise land in the folder the
 * delete is removing, and recreate it (RU-09.1.1 v2 #30).
 */
const permissionModeWrites = new Set<Promise<void>>();

/**
 * Persist the stream's final permission mode to .hammoc/session-permissions.json.
 * Returns a promise that resolves when persistence is complete (or fails silently).
 * Must be called before sessionProjectMap.delete() for the given sessionId.
 */
function persistSessionPermissionMode(sessionId: string, mode: PermissionMode, fallbackSlug?: string, reason?: string): Promise<void> {
  const write = writeSessionPermissionMode(sessionId, mode, fallbackSlug, reason);
  permissionModeWrites.add(write);
  const settle = () => { permissionModeWrites.delete(write); };
  write.then(settle, settle);
  return write;
}

async function writeSessionPermissionMode(sessionId: string, mode: PermissionMode, fallbackSlug?: string, reason?: string): Promise<void> {
  const slug = sessionProjectMap.get(sessionId) || fallbackSlug;
  if (!slug) {
    log.info(`[PERM-TRACE] ledger-write SKIPPED (no slug): session=${sessionId}, mode=${mode}, reason=${reason ?? 'unknown'}`);
    return;
  }
  log.info(`[PERM-TRACE] ledger-write: session=${sessionId}, mode=${mode}, reason=${reason ?? 'unknown'}, slug=${slug}`);
  try {
    const projectPath = await projectService.resolveProjectPath(slug);
    if (projectPath) {
      await projectService.updateSessionPermission(projectPath, sessionId, mode);
    }
  } catch (err) {
    log.error('Failed to persist session permission mode:', err);
  }
}

export type ApplySessionPermissionModeResult =
  | {
      ok: true; appliedMode: PermissionMode; diverged: boolean; engineApplied: boolean;
      /** The live engine refused this widening pick: the conversation's mode is now
       * `appliedMode`, the engine stays on `engineMode` until the next turn creates a fresh
       * one (the send's resident-refusal rule). `turnRunning`: the refusing engine is the
       * running turn's — the rest of that turn runs on `engineMode` (RU-01.2.1 v2 verify36 #51). */
      deferred?: { engineMode: PermissionMode; reason: string; turnRunning: boolean };
    }
  /** `stillJudged` answered false — nothing was applied. */
  | { ok: false; changedMeanwhile: true };

/** The tail of each conversation's mode change in progress — the next one starts after it. */
const sessionPermissionChanges = new Map<string, Promise<void>>();

/**
 * RU-01.2.1 v2 #56 (G-3 r10-5): the chip and Shift+Tab are a one-button cycle, so reaching a
 * mode walks through the ones in between (Ask → Edits → Plan → Auto → Bypass). A cycle step
 * that would widen the conversation (or enter / leave Plan) waits this long and applies only
 * if no later change for the conversation arrived meanwhile — the modes passed on the way
 * never reach the engine, the waiting items or the record. A step that narrows on the
 * approval axis lands at once (a person stepping back from a wide mode must not wait).
 */
export const PERMISSION_CYCLE_SETTLE_MS = 700;

/** The cycle step settling per conversation; any later change replaces or clears it (#56). */
const settlingCycleSteps = new Map<string, symbol>();

/**
 * #56: the mode the conversation runs on right now — a running (non-runner) turn's engine,
 * else a resident engine between turns, else the waiting chain items' mode. undefined when
 * nothing will run on it soon (a cycle step then simply settles).
 */
function conversationRunningPermissionMode(sessionId: string): PermissionMode | undefined {
  const stream = activeStreams.get(sessionId);
  if (stream?.chatService && stream.status === 'running' && !stream.runnerTurn) return stream.chatService.getPermissionMode();
  if (!stream && !sharedSessionOwnershipLedger.isOwned(sessionId)) {
    const resident = liveResidentEngine(sessionId);
    if (resident) return resident.getPermissionMode();
  }
  return chainState.get(sessionId)?.find((item) => item.status === 'pending' || item.status === 'sending')?.permissionMode;
}

/** #56: whether a cycle step lands at once — only an approval-axis narrowing (or no change). */
function cycleStepLandsNow(sessionId: string, requested: PermissionMode): boolean {
  if (requested === 'plan') return false; // Plan is "narrowest" to the clamp, but a passing Plan would hold the turn
  const current = conversationRunningPermissionMode(sessionId);
  return current !== undefined && clampPermissionMode(current, requested).ok;
}

/** #56: the toast names the mode the running answer finishes on — the chip's own label. */
const PERMISSION_MODE_CHIP_LABEL: Record<PermissionMode, string> = {
  default: 'Ask', acceptEdits: 'Edits', plan: 'Plan', auto: 'Auto', bypassPermissions: 'Bypass', dontAsk: 'dontAsk',
};

/**
 * Story 61.5: the permission selector's change, minus the broadcast — apply to the running
 * engine (never a runner turn), sync the waiting chain items and the runner watches the
 * session registered, and write the per-session memory. `permission:mode-change` and
 * hammoc_session_permission_mode both run this.
 * RU-01.2.1 v2 verify36 #51: a live engine refusing the mode is "this engine cannot switch"
 * (an SDK engine not launched for Bypass), not "this conversation cannot use it" — the next
 * send replaces a refusing resident engine with a fresh one created in the pick (verify2 #32).
 * So a refused WIDENING pick is still the conversation's mode: synced, persisted and reported
 * as `deferred` (the running turn, if any, keeps the engine's narrower mode and records the
 * pick at its end). A refused pick no wider than the engine's mode cannot be deferred — the
 * live engine would stay wider than every screen shows — so it is the Story 37.5 landing
 * case: the conversation stays on the engine's mode (diverged), and every screen, the
 * sender's included, is told that mode.
 * Story 64.1: with no stream, a live resident engine of a session no runner holds takes the
 * change as well (getSessionCeiling reads it for calls made after the turn ended).
 * RU-05.3 v2 #5: one change per conversation at a time, each after the previous one landed;
 * `stillJudged` runs first in that turn — a change judged against values that moved since
 * (a person's change landed meanwhile) applies nothing.
 * RU-01.2.1 v2 #56: the chip is a cycle button, so it has passing values. A settled cycle step
 * (`settledCycleStep`) applies only if it is still the conversation's latest change; every
 * other change — a person's, a plan approval's, a tool's — supersedes a step still settling.
 */
export function applySessionPermissionMode(
  sessionId: string,
  mode: PermissionMode,
  opts: { projectSlug?: string; reason: string; stillJudged?: () => Promise<boolean>; settledCycleStep?: symbol },
): Promise<ApplySessionPermissionModeResult> {
  if (opts.settledCycleStep === undefined) settlingCycleSteps.delete(sessionId);
  const run = (sessionPermissionChanges.get(sessionId) ?? Promise.resolve()).then(async (): Promise<ApplySessionPermissionModeResult> => {
    if (opts.settledCycleStep !== undefined) {
      if (settlingCycleSteps.get(sessionId) !== opts.settledCycleStep) return { ok: false, changedMeanwhile: true };
      settlingCycleSteps.delete(sessionId);
    }
    if (opts.stillJudged && !(await opts.stillJudged())) return { ok: false, changedMeanwhile: true };
    return applySessionPermissionModeNow(sessionId, mode, opts);
  });
  const tail = run.then(() => undefined, () => undefined);
  sessionPermissionChanges.set(sessionId, tail);
  void tail.then(() => {
    if (sessionPermissionChanges.get(sessionId) === tail) sessionPermissionChanges.delete(sessionId);
  });
  return run;
}

async function applySessionPermissionModeNow(
  sessionId: string,
  mode: PermissionMode,
  opts: { projectSlug?: string; reason: string },
): Promise<ApplySessionPermissionModeResult> {
  const stream = activeStreams.get(sessionId);
  // Story 37.5: the CLI engine's setPermissionMode runs a live Shift+Tab closed loop and may
  // LAND on a different mode than requested (fail-safe / off-cycle). setPermissionMode returns
  // void (signature unchanged), so we read the *verified* applied mode back via
  // getPermissionMode() and broadcast/persist THAT — not the inbound request value. Without the
  // read-back the requested mode would be broadcast even on a fail-safe (the live screen never
  // reached it), silently violating AC3 ("verified, not assumed"). SDK mode: getPermissionMode()
  // == requested, so the read-back is a harmless no-op there.
  let effectiveMode = mode;
  let modeDiverged = false; // verified mode differed from the request (CLI fail-safe / off-cycle)
  let engineApplied = false;
  let deferred: { engineMode: PermissionMode; reason: string; turnRunning: boolean } | undefined;

  // 1) Update the engine's permission mode — only when stream is actively running,
  // and never on a runner turn (the instance ceiling would be bypassed live).
  if (stream?.chatService && stream.status === 'running' && !stream.runnerTurn) {
    const engine = stream.chatService;
    try {
      await engine.setPermissionMode(mode);
      effectiveMode = engine.getPermissionMode(); // verified (closed-loop) mode
      modeDiverged = effectiveMode !== mode;
      engineApplied = true;
      stream.deferredPermissionMode = undefined; // the engine now holds the conversation's mode
      log.info(
        `[PERM-TRACE] engine-apply: requested "${mode}", applied "${effectiveMode}" for session ${sessionId}${modeDiverged ? ' (DIVERGED)' : ''}`,
      );
    } catch (err) {
      log.error('Failed to change permission mode:', err);
      // #51: a wider pick waits for the next turn's engine; a narrower one cannot wait.
      const engineMode = engine.getPermissionMode();
      if (!clampPermissionMode(engineMode, mode).ok) {
        deferred = { engineMode, reason: err instanceof Error ? err.message : String(err), turnRunning: true };
        stream.deferredPermissionMode = mode;
      } else {
        effectiveMode = engineMode;
        modeDiverged = effectiveMode !== mode;
        stream.deferredPermissionMode = undefined;
      }
    }
  } else if (!stream && !sharedSessionOwnershipLedger.isOwned(sessionId)) {
    // Story 64.1: between turns a resident engine can still generate (background task,
    // follow-up) and Hammoc tools judge those calls by its live mode — so the person's
    // change reaches it too, or a lowered mode would be read wider. A runner-held session
    // is left alone for the same ceiling reason as above. engineApplied stays false: it
    // means "the running turn took it".
    const resident = liveResidentEngine(sessionId);
    if (resident) {
      try {
        await resident.setPermissionMode(mode);
        effectiveMode = resident.getPermissionMode();
        modeDiverged = effectiveMode !== mode;
        log.info(
          `[PERM-TRACE] resident-apply: requested "${mode}", applied "${effectiveMode}" for session ${sessionId}${modeDiverged ? ' (DIVERGED)' : ''}`,
        );
      } catch (err) {
        log.error('Failed to change the resident engine permission mode:', err);
        // #51: the next send replaces this engine with one created in the wider pick; until
        // then the ceiling reads this engine's (narrower) mode. A narrower pick cannot wait.
        const engineMode = resident.getPermissionMode();
        if (!clampPermissionMode(engineMode, mode).ok) {
          deferred = { engineMode, reason: err instanceof Error ? err.message : String(err), turnRunning: false };
        } else {
          effectiveMode = engineMode;
          modeDiverged = effectiveMode !== mode;
        }
      }
    }
  }

  // Update pending chain items so the next drain uses the new mode. Use the verified mode so a
  // CLI fail-safe also corrects the next-spawn posture (== request on every non-CLI/non-diverged
  // path). Outside the running-stream block because mode can change between turns
  // (e.g., during the 1s chain drain delay when no stream is active).
  // A machine item keeps its caller's ceiling (permissionCap): the change narrows it
  // freely but never widens it past what the conversation that queued it may run.
  const chainItems = chainState.get(sessionId);
  if (chainItems) {
    for (const item of chainItems) {
      if (item.status === 'pending' || item.status === 'sending') {
        item.permissionMode = item.permissionCap && !clampPermissionMode(item.permissionCap, effectiveMode).ok
          ? item.permissionCap
          : effectiveMode;
      }
    }
  }
  // SR-B verify 신규-2: runner-watch entries registered by this session are
  // the pre-item stage of the same pipeline — sync them like the pending
  // items above, or a report arriving after engine eviction still runs
  // under the stale registration-time mode (the push-time re-clamp only
  // sees a LIVE mode, and an idle session has none).
  updateRunnerWatchRegistrantMode(sessionId, effectiveMode);

  // 2) Always persist per-session permission mode (read back on join only when
  // the sessionPermissionMemory preference is ON)
  // Use projectSlug from the caller as fallback when sessionProjectMap entry is gone (stream ended)
  await persistSessionPermissionMode(sessionId, effectiveMode, opts.projectSlug, opts.reason);
  return { ok: true, appliedMode: effectiveMode, diverged: modeDiverged, engineApplied, ...(deferred ? { deferred } : {}) };
}

/** Story 61.5: tell every viewer of a session its permission mode changed (a tool's change —
 * no sending socket to leave out). */
export function broadcastSessionPermissionMode(sessionId: string, mode: PermissionMode): void {
  if (!io) return;
  io.to(`session:${sessionId}`).emit('permission:mode-change', { mode, sessionId });
}

/** Story 61.6: why a steer did not reach the running turn (chat:steer's steer:unavailable
 * reasons, plus the consent refusal only a tool caller asks for). */
export type SteerSessionTurnResult =
  | { ok: true; steerId?: string }
  | { ok: false; reason: 'no-active-turn' | 'interjection-unrecorded' | 'steer-failed' }
  | { ok: false; reason: 'consent-required'; label: string; running: boolean };

/**
 * Mid-turn steering — inject a message into the RUNNING turn instead of starting a new one.
 * The engine folds it in at its next generation boundary (SDK prompt-queue push / Codex
 * turn/steer). chat:steer and hammoc_session_steer both run this (Story 61.6); on a miss the
 * caller re-routes the same text to the queue, so the message is never dropped nor doubled.
 *
 * Story 59.2: a runner turn is steered like any other (ISSUE-166 — the run stops after that
 * step and asks again on the person's resume). In a conversation a run holds the steer is
 * recorded as an interjection first; its id is the cause a later drop withdraws, so the engine
 * must plant that same id. `source` names who steered (a person by default — then a runner
 * turn reads as the person's, 59.2 `interjectedTurn`; another conversation's AI does not);
 * `requireConsent` refuses, recording nothing, while a step of that run is in progress there
 * (Story 60.2 — a tool caller without `interruptRun`).
 */
export async function steerSessionTurn(
  sessionId: string,
  content: string,
  opts: { steerId?: string; source?: RunnerInterjectionSource; requireConsent?: boolean } = {},
): Promise<SteerSessionTurnResult> {
  const stream = activeStreams.get(sessionId);
  const turnLive = (): boolean => !!stream
    && activeStreams.get(sessionId) === stream
    && stream.status === 'running'
    && !(stream.userInterrupted || stream.timedOut || stream.abortController.signal.aborted)
    && !!stream.chatService?.steer;
  if (!stream || !turnLive()) return { ok: false, reason: 'no-active-turn' };
  const source: RunnerInterjectionSource = opts.source ?? { by: 'person', via: 'direct' };
  let causeId = opts.steerId;
  if (sharedSessionOwnershipLedger.isOwned(sessionId)) {
    causeId = opts.steerId ?? randomUUID();
    const recorded = await recordInterjectionCause(sessionId, causeId, source, opts.requireConsent);
    if (!recorded.ok) {
      return recorded.consentRequired
        ? { ok: false, reason: 'consent-required', ...recorded.consentRequired }
        : { ok: false, reason: 'interjection-unrecorded' };
    }
    // The turn may have ended during the record — the caller re-routes the
    // text (chain / send), which records again under its own id. This cause
    // leaves: the steer put nothing in, and when the re-route is refused too
    // (a full queue) a cause left here stopped the run for a message that never
    // went in (SR-B v2 #13 — 59.4 decision 6; the re-route's own record carries it).
    if (!turnLive()) {
      withdrawInterjections(sessionId, [causeId]);
      return { ok: false, reason: 'no-active-turn' };
    }
  }
  // Story BS-32: the client's id rides along so each tab can recognize its
  // own steer in user:steered / steer:dropped without the server exposing
  // socket identity. The engine returns the id it actually planted.
  let steerId: string | undefined;
  try {
    steerId = (await stream.chatService!.steer!(content, causeId)) || causeId;
  } catch (err) {
    log.warn(`chat:steer failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    // Not taken: the cause leaves, as above (SR-B v2 #13).
    if (causeId !== undefined && sharedSessionOwnershipLedger.isOwned(sessionId)) withdrawInterjections(sessionId, [causeId]);
    return { ok: false, reason: 'steer-failed' };
  }
  if (stream.runnerTurn && source.by === 'person') stream.interjectedTurn = true;
  // Only after the engine accepted it: broadcast as an in-turn user message
  // (dedicated event — the client renders it INSIDE the streaming area, at
  // the position it was injected, not above the partial response the way a
  // turn-opening user:message would land). createStreamEmit also buffers it,
  // so reconnect replay preserves the position; the turn-end JSONL reload
  // then owns the authoritative ordering.
  createStreamEmit(stream)('user:steered', {
    sessionId,
    content,
    timestamp: new Date().toISOString(),
    ...(steerId ? { steerId } : {}),
  });
  const answeredQuestion = settleAnsweredCodexQuestions(stream, content);
  // verify45 신규-A: a person's message in this turn — the engine fallback carries it on.
  if (source.by === 'person' && !answeredQuestion) {
    (stream.turnPersonSteers ??= []).push({ ...(steerId ? { id: steerId } : {}), content });
  }
  log.info(`chat:steer delivered on ${sessionId} (${content.length} chars)`);
  return { ok: true, ...(steerId ? { steerId } : {}) };
}

/** Story 61.6: the outcome of a file rewind (or its preview, `dryRun`). */
export type RewindSessionFilesResult =
  | { kind: 'relocating' }
  | { kind: 'streaming' }
  /** Another rewind of the same conversation is running (SR-B v2 #11). */
  | { kind: 'rewinding' }
  /**
   * `preview` — the dry run `previewFirst` ran right before the apply, under the same mark:
   * the SDK's real rewind answers no file stats (only `skippedLinks`), so this is what was put
   * back (RU-05.3 v2 #9). Absent when the preview refused (then `result` is that refusal and
   * nothing was applied).
   *
   * `stillChanged` — after an apply that skipped files for link safety (`skippedLinks > 0`), the
   * paths a dry run taken right after it, under the same mark, still lists as differing from the
   * message: the files NOT put back. The skip count alone cannot say that — the SDK also counts
   * tracked files that did not change but have a link at their path (RU-03.1 v2 verify9 신규-A).
   * Absent when nothing was skipped, or when that dry run failed (then what was left is unknown).
   */
  | { kind: 'done'; result: RewindFilesResult; preview?: RewindFilesResult; stillChanged?: string[] };

/**
 * Rewind (or preview rewinding) the files a conversation changed to how they were at one of
 * its messages — session:rewind-files and the MCP rewind tools both run this (Story 61.6).
 * `previewFirst` (apply only) dry-runs first in the same mark, for a caller that reports what
 * the apply changed without a preview of its own. Throws what the engine throws.
 */
export async function rewindSessionFiles(opts: {
  sessionId: string;
  workingDirectory: string;
  messageUuid: string;
  dryRun: boolean;
  previewFirst?: boolean;
}): Promise<RewindSessionFilesResult> {
  const { sessionId, workingDirectory, messageUuid, dryRun, previewFirst } = opts;
  // Story BS-35 (AC10): a file rewind spins up a throwaway engine in the project
  // folder and rewrites project files — not while the project is being relocated.
  if (relocationGate.blocksPath(workingDirectory)) return { kind: 'relocating' };

  log.info(`session:rewind-files sessionId=${sessionId}, messageUuid=${messageUuid}, dryRun=${dryRun}`);

  // Standalone rewind is a ChatEngine operation (Story 32.3) — the SDK mechanism
  // (throwaway resume query with a message-less input + close) lives behind the seam in
  // ChatService.rewindFiles. Callers keep only their transport concerns.
  //
  // A rewind restores project files — while a turn is streaming it would race
  // the in-flight generation's own file writes (and the standalone path would
  // spin a SECOND live query on the same session's JSONL). The UI already
  // disables the button during streaming; this is the server-side guard for
  // late tabs / raced clicks. Reject instead of proceeding with a throwaway.
  if (activeStreams.get(sessionId)?.status === 'running') return { kind: 'streaming' };
  if (sessionRewinds.has(sessionId)) return { kind: 'rewinding' };
  // SR-B v2 #11: the checks above ran once and the rewind then took seconds with nothing
  // marking the conversation — a turn, a runner step, a drained item or a relocation could
  // start on it mid-rewind. Marked now, in the same tick as the checks, until it ends.
  sessionRewinds.set(sessionId, workingDirectory);
  try {
    // Story 38.7: if a LIVE resident engine holds this session, rewind INLINE on
    // its persistent query (ChatService.rewindFiles reuses currentQuery) — no
    // second live query on the same session's JSONL. Otherwise use a fresh
    // throwaway engine (the standalone path).
    const resident = engineResidency.get(sessionId);
    const engine = resident ?? createChatEngine('claude', await projectService.getEffectiveEngineMode(workingDirectory), { workingDirectory });
    let preview: RewindFilesResult | undefined;
    if (!dryRun && previewFirst) {
      preview = await engine.rewindFiles({ sessionId, messageUuid, dryRun: true });
      if (!preview.canRewind) return { kind: 'done', result: preview };
    }
    const result = await engine.rewindFiles({ sessionId, messageUuid, dryRun });
    let stillChanged: string[] | undefined;
    if (!dryRun && result.canRewind && (result.skippedLinks ?? 0) > 0) {
      // The apply is done — a failing check must not turn it into a failed rewind.
      try {
        const after = await engine.rewindFiles({ sessionId, messageUuid, dryRun: true });
        if (after.canRewind) stillChanged = after.filesChanged ?? [];
        // RU-03.1 v2 verify10 신규-A: the check bypasses the entry log above — say it ran.
        log.info(`session:rewind-files post-apply check sessionId=${sessionId}, stillChanged=${stillChanged ? stillChanged.length : 'unknown'}`);
      } catch (err) {
        log.warn(`session:rewind-files post-apply check failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { kind: 'done', result, ...(preview ? { preview } : {}), ...(stillChanged ? { stillChanged } : {}) };
  } finally {
    sessionRewinds.delete(sessionId);
    // Items queued meanwhile waited for the rewind (the drain defers on it).
    if (!activeStreams.has(sessionId) && hasRunnableChainItem(sessionId)) scheduleChainDrain(sessionId, 'en');
  }
}

/** Story 61.6: the outcome of summarizing a conversation after one of its messages. */
export type SummarizeSessionFromResult =
  | { ok: true; summary: string; messageCount: number }
  | { ok: false; kind: 'relocating' | 'codex' | 'not-found' | 'too-few' };

/**
 * RU-01.2.1 v2 #47: what one tool call's input / one tool result may add to a summary's input.
 * A call is a line, a result an excerpt — the tool work stays a size proportional to the number
 * of calls, so one large file read cannot push the earlier conversation out of the
 * summarizer's input budget (summarizeService drops the oldest entries past it).
 */
export const SUMMARY_TOOL_INPUT_MAX_CHARS = 300;
export const SUMMARY_TOOL_RESULT_MAX_CHARS = 1_000;
/** The question card is the person's decision — its question and answer are kept whole
 *  (their size is bounded by the card itself: a few questions, a few options each). */
const SUMMARY_UNCAPPED_TOOLS = new Set(['AskUserQuestion']);

function capSummaryText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [${text.length - max} more characters cut]`;
}

/** Tool output is outside text (files, command output, web pages): it must not close the
 *  marker it sits in or the conversation block of the summarizer's prompt. */
function neutralizeSummaryMarkup(text: string): string {
  return text.replace(/<(\/?)(tool_call|tool_result|conversation)\b/gi, '‹$1$2');
}

/** What a summary reads (extractSummarizeMessages). `textMessageCount` counts only the
 *  person's and the AI's text messages — the "at least 2 exchanges" threshold, which tool
 *  records must not inflate. */
export interface SummarizeExtraction {
  messages: SummarizeMessage[];
  textMessageCount: number;
}

/**
 * The person's and the AI's messages a summary reads — session:generate-summary,
 * hammoc_session_summarize_from and hammoc_session_summarize all use this one extraction.
 * It reads the conversation the chat view shows: the message tree (with the post-compact
 * parenting repair), the newest-leaf branch, in timestamp order — never the transcript's line
 * order, which still holds every branch an edit or a summary restart abandoned (the file is
 * append-only). With `afterUuid`, only what follows that message on the branch through it
 * (newest below it) — the target itself excluded; null when no such message is in the tree.
 *
 * Text blocks, and (RU-01.2.1 v2 #47) the tool work: each tool call as a capped
 * `<tool_call>` line inside the AI's message, each tool result as a capped `<tool_result>`
 * entry of its own (role `tool` — it sits in a user-role record, but it is not what the person
 * said) named after the call that produced it, wrappers and engine reminders stripped, images
 * as a count only. Thinking blocks stay out (the model's reasoning, not the conversation).
 * Records left empty are dropped.
 */
export function extractSummarizeMessages(rawMessages: RawJSONLMessage[], afterUuid?: string): SummarizeExtraction | null {
  const tree = buildRawMessageTree(rawMessages);
  repairPostCompactParenting(tree);
  let selections = getDefaultRawBranchSelections(tree.roots);
  if (afterUuid !== undefined) {
    const toTarget = findBranchSelectionsForUuid(tree.roots, afterUuid);
    if (!toTarget) return null;
    selections = { ...selections, ...toTarget };
  }
  const branch = getActiveRawBranch(tree.roots, selections).messages;
  sortHistoryMessagesByTimestamp(branch, (m) => ({ id: m.uuid, parent: m.parentUuid }));
  let from = 0;
  if (afterUuid !== undefined) {
    const targetIdx = branch.findIndex((m) => m.uuid === afterUuid);
    if (targetIdx === -1) return null;
    from = targetIdx + 1;
  }
  type Block = { type: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean };
  const blocksOf = (m: RawJSONLMessage): Block[] | string | undefined => m.message?.content as Block[] | string | undefined;

  // A result names the call that produced it (the export's tool_use_id lookup).
  const toolNames = new Map<string, string>();
  for (const m of branch) {
    const content = blocksOf(m);
    if (m.type !== 'assistant' || !Array.isArray(content)) continue;
    for (const b of content) if (b.type === 'tool_use' && b.id && b.name) toolNames.set(b.id, b.name);
  }

  const toolCallLine = (b: Block): string => {
    const name = b.name ?? 'unknown';
    const input = b.input === undefined ? '' : JSON.stringify(b.input) ?? '';
    const shown = SUMMARY_UNCAPPED_TOOLS.has(name) ? input : capSummaryText(input, SUMMARY_TOOL_INPUT_MAX_CHARS);
    return `<tool_call name="${name}">${neutralizeSummaryMarkup(shown)}</tool_call>`;
  };
  const toolResultLine = (b: Block): string => {
    const name = (b.tool_use_id && toolNames.get(b.tool_use_id)) || 'unknown';
    let text = '';
    let images = 0;
    if (typeof b.content === 'string') text = b.content;
    else if (Array.isArray(b.content)) {
      const parts: string[] = [];
      for (const c of b.content as Block[]) {
        if (c.type === 'text' && c.text) parts.push(c.text);
        else if (c.type === 'image') images++;
      }
      text = parts.join('\n');
    }
    text = sanitizeToolResultContent(text);
    const shown = SUMMARY_UNCAPPED_TOOLS.has(name) ? text : capSummaryText(text, SUMMARY_TOOL_RESULT_MAX_CHARS);
    const imageNote = images > 0 ? `${shown ? ' ' : ''}[${images} image(s) not included]` : '';
    return `<tool_result name="${name}"${b.is_error ? ' error="true"' : ''}>${neutralizeSummaryMarkup(shown)}${imageNote}</tool_result>`;
  };

  const messages: SummarizeMessage[] = [];
  let textMessageCount = 0;
  for (const m of branch.slice(from)) {
    if ((m.type !== 'user' && m.type !== 'assistant') || !m.message) continue;
    const content = blocksOf(m);
    const role = m.message.role as 'user' | 'assistant';
    if (typeof content === 'string') {
      if (content.length > 0) {
        messages.push({ role, content });
        textMessageCount++;
      }
      continue;
    }
    if (!Array.isArray(content)) continue;
    if (role === 'assistant') {
      const lines: string[] = [];
      let hasText = false;
      for (const b of content) {
        if (b.type === 'text' && b.text) {
          lines.push(b.text);
          hasText = true;
        } else if (b.type === 'tool_use') lines.push(toolCallLine(b));
      }
      if (lines.length === 0) continue;
      messages.push({ role, content: lines.join('\n') });
      if (hasText) textMessageCount++;
      continue;
    }
    // A user-role record: the person's text, and the results of the AI's tool calls — kept
    // apart, in block order, so a file's content or a command's output never reads as
    // something the person said.
    const segments: Array<{ role: 'user' | 'tool'; parts: string[] }> = [];
    for (const b of content) {
      const piece = b.type === 'text' && b.text
        ? { role: 'user' as const, line: b.text }
        : b.type === 'tool_result'
          ? { role: 'tool' as const, line: toolResultLine(b) }
          : null;
      if (!piece) continue;
      const last = segments[segments.length - 1];
      if (last?.role === piece.role) last.parts.push(piece.line);
      else segments.push({ role: piece.role, parts: [piece.line] });
    }
    for (const seg of segments) {
      messages.push({ role: seg.role, content: seg.parts.join('\n') });
      if (seg.role === 'user') textMessageCount++;
    }
  }
  return { messages, textMessageCount };
}

/**
 * Summarize what a conversation said AFTER one of its messages (the person's and the AI's
 * messages and the AI's tool work on the branch the chat view shows — extractSummarizeMessages) —
 * session:generate-summary and hammoc_session_summarize_from both run this (Story 61.6).
 * `signal` cancels the summary (session:cancel-summary / a cancelled tool call). Throws what
 * the summarizer throws.
 *
 * The summary becomes the person's message that replaces the target on a new branch (the edit
 * form's draft, or hammoc_session_edit_branch's content). RU-01.2.1 v2 #47: it starts with a
 * fixed header, in `lang`, saying it summarizes what followed this point and stands in for
 * those messages — without it the new branch's model read a list of things it had not done
 * and took it for another conversation's summary. Added here so both continue paths carry it
 * and the person sees, in the draft, the text the model will receive.
 */
export async function summarizeSessionFrom(
  projectSlug: string,
  sessionId: string,
  messageUuid: string,
  opts: { signal: AbortSignal; lang: string },
): Promise<SummarizeSessionFromResult> {
  // Story BS-35 (AC10): the summary engine runs with the project folder as its cwd.
  if (relocationGate.blocksSlug(projectSlug)) return { ok: false, kind: 'relocating' };

  const sessionService = new SessionService();
  // Story 41.3 (Task 9.4): summary generation parses the Claude session
  // JSONL — codex sessions have none. Clear not-supported error, no crash.
  if ((await sessionService.getSessionProvider(projectSlug, sessionId)) === 'codex') return { ok: false, kind: 'codex' };

  const filePath = sessionService.getSessionFilePath(projectSlug, sessionId);
  const rawMessages = await parseJSONLFile(filePath);

  // Messages AFTER the target (not including it), on the branch the chat view shows
  const extracted = extractSummarizeMessages(rawMessages, messageUuid);
  if (!extracted) return { ok: false, kind: 'not-found' };
  const afterMessages = extracted.messages;

  // Min message guard: need at least 2 pairs (4 text messages — tool records do not count)
  if (extracted.textMessageCount < 4) return { ok: false, kind: 'too-few' };

  // Resolve project originalPath for Agent SDK cwd
  let cwd: string | undefined;
  try {
    cwd = await projectService.resolveOriginalPath(projectSlug);
  } catch (err) {
    log.warn(`Failed to resolve originalPath for ${projectSlug}, summarize will proceed without cwd:`, err);
  }

  log.info(`session:generate-summary sessionId=${sessionId}, messageUuid=${messageUuid}, targetMessages=${extracted.textMessageCount}, entries=${afterMessages.length}`);

  const summary = await summarize(afterMessages, {
    signal: opts.signal,
    locale: opts.lang !== 'en' ? opts.lang : undefined,
    cwd,
  });
  const header = i18next.getFixedT(opts.lang)('ws.summary.continuationHeader');
  return { ok: true, summary: `${header}

${summary}`, messageCount: extracted.textMessageCount };
}

/**
 * Create a headless ActiveStream (no attached socket) for headless execution
 * (runner product engine; the queue executor was its original consumer).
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
    chainWaitingAtStart: waitingChainItems(sessionId),
  };
  // Story 60.4: a replaced stream's parked cards leave the pending list.
  if (activeStreams.get(sessionId)?.pendingPermissions.size) notifyDecisionsChanged();
  activeStreams.set(sessionId, stream);
  // Story 53.1: headless turns (chain drain, runner, spawn) observe the same
  // ledger window as browser sends (provisional 'mcp-spawn-*' keys defer to rekey).
  noteStreamTurn(stream);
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
 * Load an EXISTING session's history into its buffer before a headless turn
 * on it starts. A mid-stream join delivers the buffer as the history and the
 * raw event replay as the current turn, so a buffer createHeadlessStream made
 * empty (server restart, or the last viewer left and the buffer was dropped)
 * showed the running turn with nothing before it until the turn ended. Call
 * after createHeadlessStream (the active stream keeps the buffer from being
 * destroyed) and before the turn writes the transcript, so the buffer holds
 * exactly the prior turns. Best effort: on failure the turn-end reload still
 * restores the full history.
 * Story 66.4 (AC 9, SM decision 8): through the buffer manager's first-read gate — a buffer
 * made empty and not read yet (`unread`), or one this turn took over from retention (Story 66.2:
 * checked against the transcript first, read again when it moved on). A screen joining while
 * this reads waits for the same read and gets the history from it; a join's read already in
 * flight is the one this waits for. Read up to the turn's start, so a read still running when
 * the turn writes holds the prior turns only. A failure leaves the buffer unread — the next
 * join reads again.
 */
export async function hydrateSessionBuffer(sessionId: string, projectSlug: string | null | undefined): Promise<void> {
  if (!projectSlug) return;
  const read = sessionBufferManager.fillOnce(sessionId, projectSlug, { before: activeStreams.get(sessionId)?.startedAt });
  try {
    await read?.done;
  } catch (err) {
    log.warn(`hydrateSessionBuffer: failed to load history for ${sessionId}:`, err);
  }
}

/**
 * canUseTool for a RUNNER-driven headless RESUME turn (2026-10 unattended-
 * mode change). The spawn leg goes through handleChatSend and rides its full
 * chat canUseTool; the resume leg drives ChatService directly and had NONE —
 * under `dontAsk` that was fine (the engine denies internally, 54.1
 * measured), but a runner turn on the project's effective mode (Ask/Auto)
 * must surface its approvals like any chat turn. This is the chat closure's
 * CORE — MCP read-free gate, Bypass auto-approvals, AskUserQuestion answer
 * mapping, the pendingPermissions park — without its chat-only layers (the
 * inactivity-timer pause: the runner leg has no inactivity timer; the
 * runner's own turn clock pauses through stream.onPermissionPark instead).
 * Viewers joining the session answer through the ordinary
 * `permission:respond` path; the ownership gate admits exactly the parked
 * request's response (contract ③).
 */
export function createRunnerCanUseTool(
  stream: ActiveStream,
  emit: ReturnType<typeof createStreamEmit>,
  /** `standalone`: the card has no tool card on this stream to attach to; `outOfTurn`: it is
   * an ended turn's follow-up card (both from raiseOutOfTurnRequest). */
  opts?: { standalone?: boolean; outOfTurn?: OutOfTurnCard },
): (...args: Parameters<CanUseTool>) => Promise<PermissionResult> {
  return async (toolName, input, options): Promise<PermissionResult> => {
    const mcpAllow = mcpReadFreeGate(toolName, input);
    if (mcpAllow) return mcpAllow;

    const mode = () => stream.chatService?.getPermissionMode();
    if (toolName === 'ExitPlanMode' && mode() === 'bypassPermissions') {
      return { behavior: 'allow', updatedInput: input };
    }
    if (toolName !== 'AskUserQuestion' && mode() === 'bypassPermissions') {
      try {
        const prefs = await preferencesService.readPreferences();
        if (prefs.autoApproveSafetyChecks ?? true) {
          return { behavior: 'allow', updatedInput: input };
        }
      } catch { /* fall through to the parked flow */ }
    }

    // Story 58.2: nobody will answer an unattended stream — deny where it would park.
    if (stream.unattended) {
      return { behavior: 'deny', message: UNATTENDED_DENY_MESSAGE, interrupt: false };
    }

    const isAskUserQuestion = toolName === 'AskUserQuestion';
    // A script run with a run level never waits for an approval (questions still wait).
    if (stream.denyApprovals && !isAskUserQuestion) {
      return { behavior: 'deny', message: RUN_LEVEL_DENY_MESSAGE, interrupt: false };
    }
    const runLevelChoice = needsRunLevelChoice(toolName, streamPermissionMode(stream));
    const requestId = options.toolUseID || `perm-${++permissionRequestCounter}`;
    const request = {
      id: requestId,
      sessionId: stream.sessionId,
      toolCall: { id: requestId, name: toolName, input },
      requiresApproval: true,
      standalone: runLevelChoice || opts?.standalone === true,
      ...(runLevelChoice ? { runLevelChoice: true } : {}),
    } as PermissionRequest;
    emit('permission:request', request);
    const outOfTurn = opts?.outOfTurn;
    const notice = () => {
      if (outOfTurn) outOfTurn.noticed = true;
      notificationService.notifyInputRequired(
        stream.sessionId,
        toolName,
        isAskUserQuestion ? formatAskQuestionPrompt(input as Record<string, unknown>) : `${toolName}`,
        conversationNoticeContext(stream),
      );
    };
    // A card raised again (its first stream's turn ended) whose notice already went out sends none.
    const alreadyNoticed = outOfTurn?.noticed === true;
    const notifiedNow = !alreadyNoticed && notificationService.shouldNotify(viewerPresence.countViewing(stream.sessionId));
    if (notifiedNow) notice();
    try {
      const userResponse = await new Promise<{ approved: boolean; response?: string | string[] | Record<string, string | string[]> }>((resolve) => {
        stream.pendingPermissions.set(requestId, {
          resolve,
          interactionType: isAskUserQuestion ? 'question' : 'permission',
          toolName,
          requestedAt: Date.now(),
          request,
          ...(notifiedNow || alreadyNoticed ? {} : { owedNotice: notice }),
          ...(outOfTurn ? { outOfTurn } : {}),
        });
        notifyDecisionsChanged();
        scriptRunnerHub.notifySessionChange(stream.sessionId);
        if (isAskUserQuestion) emitQuestionChange(stream.sessionId, true);
        stream.onPermissionPark?.(requestId);
      });
      if (isAskUserQuestion) return askUserQuestionResult(input, userResponse);
      if (runLevelChoice) return settleRunLevelChoice(stream.sessionId, toolName, input, userResponse);
      if (userResponse.approved) {
        return { behavior: 'allow', updatedInput: input };
      }
      return { behavior: 'deny', message: 'User denied permission', interrupt: true };
    } finally {
      stream.onPermissionSettle?.(requestId);
      scriptRunnerHub.notifySessionChange(stream.sessionId);
    }
  };
}

/**
 * SR-A v2 #2 (owner decision 2026-11-02, Story 65.5 question 6): an approval or question a
 * resident engine raised after its turn's stream was gone — a detached follow-up (a background
 * task's completion) asked for a person. The turn's own callback is bound to that ended stream,
 * where nothing can answer it, so the request is raised on the conversation's live stream
 * instead: the turn that runs there now (a runner step waiting the follow-up out, a send still
 * setting up), or a stream opened for it. Either way it is a card like any turn's — screens
 * viewing the conversation get it at once, later joins replay it, the input-required notice
 * and the runner's rules (unattended, run level, the park hooks) are that stream's, and the
 * person answers it through `permission:respond` / the decisions list. A stream opened here
 * ends once its last card is settled; the follow-up then runs on as before.
 */
async function raiseOutOfTurnRequest(
  origin: ActiveStream,
  engine: ChatEngine,
  projectSlug: string,
  toolName: string,
  input: Record<string, unknown>,
  options: Parameters<CanUseTool>[2],
): Promise<PermissionResult> {
  const sessionId = origin.sessionId;
  const requestId = options.toolUseID;
  const card: OutOfTurnCard = { hostEnded: false, noticed: false };
  for (;;) {
    // A turn end still being written (stream completed, not yet cleaned up) holds the session
    // until it is gone — a card parked there would be settled away with it.
    while (activeStreams.get(sessionId) && activeStreams.get(sessionId)!.status !== 'running' && !options.signal?.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (options.signal?.aborted) {
      return { behavior: 'deny', message: 'The engine stopped before the request could be shown.', interrupt: true };
    }
    // Find-or-open with no await between: concurrent requests share one stream.
    const host = activeStreams.get(sessionId) ?? openFollowUpCardStream(origin, engine, projectSlug);
    if (host.followUpCards) host.followUpCards.inFlight++;
    log.info(`[OUT-OF-TURN] ${toolName} raised after the turn ended on ${sessionId} — ${host.followUpCards ? 'card stream' : 'parked on the live turn'}`);
    card.hostEnded = false;
    // The engine went away (session deleted, project moved, closed) — its card is withdrawn.
    const onEngineGone = () => {
      const pending = requestId ? host.pendingPermissions.get(requestId) : undefined;
      if (!pending) return;
      pending.resolve({ approved: false });
      host.pendingPermissions.delete(requestId);
      notifyDecisionsChanged();
      if (pending.interactionType === 'question') emitQuestionChange(sessionId, sessionHasPendingQuestion(sessionId));
      createStreamEmit(host)('permission:resolved', { requestId, approved: false, interactionType: pending.interactionType, cancelled: true });
    };
    options.signal?.addEventListener('abort', onEngineGone, { once: true });
    let result: PermissionResult;
    try {
      result = await createRunnerCanUseTool(host, createStreamEmit(host), { standalone: true, outOfTurn: card })(toolName, input, options);
    } finally {
      options.signal?.removeEventListener('abort', onEngineGone);
      // A stream a stopped turn's follow-up watch shows is ended by that watch (#57).
      if (host.followUpCards && --host.followUpCards.inFlight === 0 && host.status === 'running' && !host.followUpWatch) {
        void endFollowUpCardStream(host).catch((err) => log.error(`[OUT-OF-TURN] card stream end failed for ${sessionId}:`, err));
      }
      // Parked on a person's turn, the card held its inactivity timer — the turn's own
      // callback re-arms it when its card settles; this one is not that callback.
      host.resumeInactivityTimer?.('permission-resolved');
    }
    // The live turn it rode ended before anyone answered (a send that never reached the
    // engine, a runner step stopped): that settle is the turn's, not a person's refusal —
    // the engine still waits, so the card goes to the next live stream (SR-A v2 verify5 신규-A).
    if (!card.hostEnded) return result;
    log.info(`[OUT-OF-TURN] ${toolName} on ${sessionId} outlived the turn it was raised on — raising it again`);
  }
}

/**
 * Open the stream raiseOutOfTurnRequest parks on when the conversation has none. The follow-up
 * is the ended turn's own work, so the stream keeps that turn's character — a runner's, an
 * unattended or run-level one, a scheduled one — and its engine (Stop on it stops the
 * follow-up). Screens already showing the conversation are told a turn is open (a later join
 * learns it from session:join); the history loads for screens that join while it is empty.
 */
function openFollowUpCardStream(origin: ActiveStream, engine: ChatEngine, projectSlug: string): ActiveStream {
  const sessionId = origin.sessionId;
  const { stream } = createHeadlessStream(sessionId, new AbortController(), projectSlug);
  stream.followUpCards = { inFlight: 0 };
  stream.chatService = engine;
  stream.engineMode = origin.engineMode;
  stream.provider = origin.provider;
  stream.projectSlug = projectSlug;
  if (origin.runnerTurn) stream.runnerTurn = true;
  if (origin.interjectedTurn) stream.interjectedTurn = true;
  if (origin.unattended) stream.unattended = true;
  if (origin.denyApprovals) stream.denyApprovals = true;
  if (origin.scheduledTurn) stream.scheduledTurn = true;
  if (origin.scheduleNotice) stream.scheduleNotice = origin.scheduleNotice;
  // A screen told a turn is open waits for that turn's buffer replay before it draws anything
  // of the turn (its restore marker) — so the status goes out paired with the replay, as on
  // every other path that tells a screen a turn runs (RU-01.2.1 v2 verify32 신규-A / #48).
  for (const sock of stream.sockets) {
    if (!sock.connected) continue;
    sock.emit('stream:status', { active: true, sessionId, permissionMode: claudePermissionModeOf(stream), ...(stream.provider ? { provider: stream.provider } : {}), ...(stream.codexSettings ? { codexSettings: stream.codexSettings } : {}), runnerTurn: stream.runnerTurn === true });
    sock.emit('stream:buffer-replay', { sessionId, events: [...stream.buffer], turnOpen: true, engineMode: stream.engineMode, ...(stream.provider ? { provider: stream.provider } : {}), ...(stream.codexSettings ? { codexSettings: stream.codexSettings } : {}) });
  }
  emitStreamChange(sessionId, true, projectSlug);
  triggerDashboardStatusChange(projectSlug);
  void hydrateSessionBuffer(sessionId, projectSlug);
  return stream;
}

/** The turn end of a card stream (the chat:send finally's, minus what belongs to a sent
 * message: its outcome record, permission memory and session record). The buffer reload
 * hands the screens the follow-up written so far and ends their turn. */
async function endFollowUpCardStream(stream: ActiveStream): Promise<void> {
  stream.status = 'completed';
  settleStreamTurn(stream);
  const sessionId = stream.sessionId;
  if (activeStreams.get(sessionId) !== stream) return;
  const slug = stream.projectSlug ?? sessionProjectMap.get(sessionId) ?? null;
  await completeBufferAndBroadcast(sessionId, slug, stream);
  if (activeStreams.get(sessionId) !== stream && activeStreams.has(sessionId)) return;
  cleanupStream(sessionId, stream);
  emitStreamChange(sessionId, false, slug, stream.startedAt);
  if (slug) triggerDashboardStatusChange(slug);
  sessionProjectMap.delete(sessionId);
  if (chainState.get(sessionId)?.some((item) => item.status === 'pending')) {
    scheduleChainDrain(sessionId, 'en');
  } else {
    cleanupChainIfIdle(sessionId);
  }
}

/** RU-01.2.1 v2 #57: the armed stopped-turn follow-up watch of each conversation (its token). */
const followUpWatches = new Map<string, symbol>();

/**
 * RU-01.2.1 v2 #57 (G-3 r10-88, owner answer Q76 ⓐ): a person's stop ends the turn without
 * waiting on its background tasks (Story 38.3 · 47.2), yet the resident engine still receives
 * their completion notices and answers them on its own — and with no turn open nothing carried
 * that follow-up to the screens, which learned of it only on a reload, and nobody could stop it.
 * So a stopped turn that leaves tasks pending on an engine still resident arms a watch on the
 * transcript tail — the post-turn wait's own reading rules; it never reads the engine's
 * iterator, a read left in flight there is the next turn's (RU-01.1.1 v2 #13-②). The watch
 * holds no turn: no stream, the input and the queue stay free. At the first completion notice
 * it opens the conversation's follow-up stream (the one an out-of-turn card opens: the stopped
 * turn's character, its engine — Stop on it stops the follow-up — and a card the follow-up
 * raises rides it) and re-broadcasts the follow-up live; once the follow-up ends, the stream
 * ends with the canonical list — with tasks still pending the watch goes on, and the next
 * notice opens the next follow-up's stream (verify56 신규-A: the stop does not come back as a
 * hold on the remaining tasks). A new turn on the conversation, the engine
 * going away (closed, evicted — a delete or a move evicts it) or the silence budget (the
 * background watchdog) releases it. A stop of that stream arms the next watch (cleanupStream).
 */
function watchStoppedTurnFollowUp(stopped: ActiveStream): void {
  const sessionId = stopped.sessionId;
  const tracker = stopped.backgroundTracker;
  const engine = stopped.chatService;
  if (!stopped.userInterrupted || !tracker?.isWaiting || !engine) return;
  if (engineResidency.peek(sessionId) !== engine) return;
  const projectSlug = stopped.projectSlug ?? sessionProjectMap.get(sessionId);
  if (!projectSlug) return;
  const token = Symbol('follow-up-watch');
  followUpWatches.set(sessionId, token);
  let shown: ActiveStream | undefined;
  /** The stream of the follow-up that ended last, and its ending (verify56 신규-A). */
  let ended: { stream: ActiveStream; ending: Promise<void> } | undefined;
  const keepRunning = (): boolean => {
    if (followUpWatches.get(sessionId) !== token || engineResidency.peek(sessionId) !== engine) return false;
    const live = activeStreams.get(sessionId);
    if (shown) {
      return live === shown && shown.status === 'running'
        && !(shown.userInterrupted || shown.timedOut || shown.abortController.signal.aborted);
    }
    // Any turn but a follow-up card's takes the engine over — its turn end reloads the list.
    // The stream this watch is ending is not such a turn.
    return !live || live === ended?.stream || (!!live.followUpCards && live.status === 'running');
  };
  /** End the shown follow-up's stream with the canonical list (a card still parked on it ends
   *  it once settled — raiseOutOfTurnRequest). */
  const endShown = (): void => {
    const host = shown;
    shown = undefined;
    if (!host) return;
    host.followUpWatch = false;
    if (host.status === 'running' && activeStreams.get(sessionId) === host && (host.followUpCards?.inFlight ?? 0) === 0) {
      ended = {
        stream: host,
        ending: endFollowUpCardStream(host).catch((err) => log.error(`[FOLLOW-UP] stream end failed for ${sessionId}:`, err)),
      };
    }
  };
  const open = async (): Promise<import('@hammoc/shared').StreamCallbacks | undefined> => {
    // The next follow-up opens once the previous one's stream has finished ending — its end
    // re-broadcasts the list and tells the screens the turn is over.
    await ended?.ending;
    if (!keepRunning()) return undefined;
    const adopted = activeStreams.get(sessionId);
    const live = adopted === ended?.stream ? undefined : adopted;
    const host = live ?? openFollowUpCardStream(stopped, engine, projectSlug);
    host.followUpWatch = true;
    host.backgroundTracker = tracker;
    host.backgroundWatchdogMs = stopped.backgroundWatchdogMs;
    shown = host;
    log.info(`[FOLLOW-UP] a stopped turn's follow-up began on ${sessionId} — shown on ${live ? 'its card stream' : 'a follow-up stream'}`);
    return buildStreamCallbacks({
      emit: createStreamEmit(host),
      stream: host,
      isResuming: true,
      initialSessionId: sessionId,
      rekeyStream: () => undefined,
      broadcastStreamChange,
      notificationService,
      engineMode: stopped.engineMode,
      provider: stopped.provider,
      backgroundTracker: tracker,
      callerMarksMainEnded: true,
      turnStopped: () => !!host.userInterrupted,
    }).callbacks;
  };
  const filePath = new SessionService().getSessionFilePath(projectSlug, sessionId);
  log.info(`[FOLLOW-UP] watching ${sessionId} for the stopped turn's follow-up (${tracker.pending} background task(s) pending)`);
  void waitForBackgroundTasksAndFollowUp({
    filePath,
    tracker,
    keepRunning,
    humanWaitPending: () => (shown?.pendingPermissions.size ?? 0) > 0,
    onFirstNotification: open,
    // A follow-up that ends while other tasks are still pending ends its stream; the watch
    // goes on and the next notice opens the next one (verify56 신규-A).
    onFollowUpEnd: endShown,
    ...(stopped.backgroundWatchdogMs !== undefined && { timeoutMs: stopped.backgroundWatchdogMs }),
    logPrefix: `[FOLLOW-UP ${sessionId.slice(0, 8)}]`,
  })
    .catch((err) => log.error(`[FOLLOW-UP] watch failed for ${sessionId}:`, err))
    .finally(() => {
      if (followUpWatches.get(sessionId) === token) followUpWatches.delete(sessionId);
      endShown();
    });
}

/**
 * The AskUserQuestion result for a parked question once it settles — shared by the chat
 * and runner `canUseTool`. A settle WITHOUT an answer (Stop, a queue cancel, the turn
 * end: `settleStreamPermissions` resolves every park `{ approved: false }`) is a refusal,
 * never "the user picked an empty answer": answered as an allow with blank answers, a
 * stop the engine had not reached yet let the model carry on as if the person had chosen
 * nothing. Every engine reads a non-allow as "no answer" (SDK: denied, CLI: the modal is
 * cancelled, Codex: nothing is sent). A person's answer always arrives approved.
 */
function askUserQuestionResult(
  input: Record<string, unknown>,
  userResponse: { approved: boolean; response?: string | string[] | Record<string, string | string[]> },
): PermissionResult {
  if (!userResponse.approved) {
    return { behavior: 'deny', message: 'The question was closed without an answer (the turn was stopped).', interrupt: true };
  }
  const questions = Array.isArray(input.questions) ? input.questions as Array<{ question: string }> : [];
  let answers: Record<string, string | string[]>;
  if (typeof userResponse.response === 'object' && !Array.isArray(userResponse.response) && userResponse.response !== null) {
    answers = userResponse.response as Record<string, string | string[]>;
  } else {
    const answer = typeof userResponse.response === 'string'
      ? userResponse.response
      : Array.isArray(userResponse.response) ? userResponse.response.join(', ') : '';
    answers = questions[0] ? { [questions[0].question]: answer } : {};
  }
  log.info(`[canUseTool] AskUserQuestion result: questionCount=${questions.length}, answerCount=${Object.keys(answers).length}, responseType=${typeof userResponse.response}, isArray=${Array.isArray(userResponse.response)}, answerKeys=${JSON.stringify(Object.keys(answers))}`);
  return { behavior: 'allow', updatedInput: { questions, answers } };
}

/**
 * Re-key a stream when SDK assigns a different sessionId than the initial key.
 * Updates activeStreams map and socketToSession references.
 * Returns the key the stream moved off — undefined when nothing moved (the same id,
 * or a replaced stream whose old key belongs to its replacement). The birth notice
 * names it, so a page sitting on that key knows the birth is its own (RU-03.1 v2 #21).
 */
export function rekeyStream(stream: ActiveStream, newSessionId: string): string | undefined {
  if (stream.sessionId === newSessionId) return undefined;
  // For fork streams, reset startedAt to now. The SDK has finished copying
  // history (all with timestamps <= now) and is about to start generating
  // the response. This lets the streamStartedAt JSONL filter correctly
  // distinguish copied history from the streaming response.
  if (stream.isFork) {
    stream.startedAt = Date.now();
  }
  const oldSessionId = stream.sessionId;
  // Ownership: a stopping stream can be replaced on its provisional key (a stop and
  // an immediate re-send — chat:send's stopping-stream replacement), and its late
  // session init still arrives. Everything under the old key — the map entry, the
  // buffer, the sockets, the queue, the resident engine, the MCP token — is then the
  // REPLACEMENT's; moving it would drop the live turn from the active list and drag
  // its viewers to the dead turn's id (RU-01.2.1 v2 #15). The replaced stream only
  // learns its own id, so its turn-end identity checks still read it right.
  if (activeStreams.get(oldSessionId) !== stream) {
    log.info(`[REKEY] replaced stream's late session init ignored: ${oldSessionId} → ${newSessionId} (the key belongs to its replacement)`);
    stream.sessionId = newSessionId;
    return undefined;
  }
  const projectSlug = sessionProjectMap.get(oldSessionId);
  activeStreams.delete(oldSessionId);
  stream.sessionId = newSessionId;
  // Story 60.4: parked cards move to the new id (or a replaced stream's leave).
  if (stream.pendingPermissions.size || activeStreams.get(newSessionId)?.pendingPermissions.size) notifyDecisionsChanged();
  activeStreams.set(newSessionId, stream);
  // Story 53.1: the engine confirmed the real session id — register the turn
  // observation under it (pending/mcp-spawn births register here for the first
  // time; an id-changing rekey adds the new id, and both settle together).
  noteStreamTurn(stream);
  // Story 27.1: Re-key buffer alongside stream
  sessionBufferManager.rekey(oldSessionId, newSessionId);
  if (projectSlug) {
    sessionProjectMap.delete(oldSessionId);
    sessionProjectMap.set(newSessionId, projectSlug);
  }
  // SR-B v2 #10: a non-fork rekey is the same conversation under its confirmed id — a
  // dashboard button's record of it (written under the provisional id) follows, or the
  // dashboard reads the conversation as gone and starts the same step again. A fork is a
  // new conversation; its parent's record stays.
  // Detached: the rekey itself must never wait on, or fail with, a record write.
  if (!stream.isFork) {
    const originSlug = projectSlug ?? stream.projectSlug;
    void Promise.resolve()
      .then(() => projectService.moveSessionOrigin(originSlug, oldSessionId, newSessionId))
      .catch((err) => log.warn(`[REKEY] session origin move failed: ${err instanceof Error ? err.message : String(err)}`));
  }
  for (const sock of stream.sockets) {
    socketToSession.set(sock.id, newSessionId);
    sock.leave(`session:${oldSessionId}`);
    sock.join(`session:${newSessionId}`);
  }
  // Story 63.1: the same sockets' screen reports follow the id, so the gap until
  // the client reports the new id does not read as "nobody is viewing". Every
  // stream socket is sent the new id (session:created / session:forked) and
  // moves to it, so a late report still naming the old id — a fork's parent
  // included — is read as the new id until that socket reports the new one.
  const streamSocketIds = [...stream.sockets].map((sock) => sock.id);
  viewerPresence.rekey(streamSocketIds, oldSessionId, newSessionId);
  // A web fork's provisional key is named by no report — its screens report the PARENT id
  // until they move (SR-A v2 #21). Last, so a late report naming the parent is the one
  // translated.
  if (stream.isFork && stream.forkParentId && stream.forkParentId !== oldSessionId) {
    viewerPresence.rekey(streamSocketIds, stream.forkParentId, newSessionId);
  }
  // A non-fork rekey confirms the identity of the same conversation. Its queued
  // turns and resume marker follow that identity; a fork owns a separate queue.
  // A fork's PROVISIONAL key (web `pending-fork-*`, MCP `mcp-spawn-*`) is that
  // separate queue — what was queued there (its first send's snippet tail) is the
  // fork's and moves with it (RU-01.2.1 v2 #2); a fork keyed by its parent's id
  // leaves the parent's queue where it is.
  // Invalidate timers on both keys so only turn-end can arm the confirmed queue.
  if (!stream.isFork || PROVISIONAL_STREAM_KEY_RE.test(oldSessionId)) {
    const queued = chainState.get(oldSessionId);
    if (queued) {
      const destination = chainState.get(newSessionId) ?? [];
      const existingIds = new Set(destination.map(item => item.id));
      chainState.set(newSessionId, [...destination, ...queued.filter(item => !existingIds.has(item.id))]);
      chainState.delete(oldSessionId);
    }
    // A stop holds the same conversation's waiting items under its confirmed id — left
    // behind, the confirming turn's end would run them (RU-01.2.1 v2 #53).
    const halt = chainHalts.get(oldSessionId);
    if (halt) {
      chainHalts.delete(oldSessionId);
      chainHalts.set(newSessionId, halt);
    }
    const generation = Math.max(chainDrainGeneration.get(oldSessionId) ?? 0, chainDrainGeneration.get(newSessionId) ?? 0);
    chainDrainGeneration.set(oldSessionId, generation + 1);
    chainDrainGeneration.set(newSessionId, generation + 1);
    if (chainResumableSessions.delete(oldSessionId)) chainResumableSessions.add(newSessionId);
    if (queued) broadcastChainUpdate(newSessionId);
    // The same conversation's records filed under the provisional id follow too — a
    // failed item (a Codex first send failing before its thread, RU-01.2.1 v2 #38), and
    // where the engine fallback sent its messages and their earlier target. Detached like
    // the origin move: the rekey never waits on, or fails with, a record write.
    if (UUID_RE.test(oldSessionId) && UUID_RE.test(newSessionId)) void moveChainFailures(oldSessionId, newSessionId);
    void Promise.resolve()
      .then(async () => {
        engineFallbackService.rekeySession(oldSessionId, newSessionId);
        await sessionHandoffStore.move(oldSessionId, newSessionId);
        await stoppedTurnStore.move(oldSessionId, newSessionId);
      })
      .catch((err) => log.warn(`[REKEY] engine fallback records move failed: ${err instanceof Error ? err.message : String(err)}`));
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
  // Story 41.3: codex streams never touch the residency registry (residency:false);
  // engineMode on a codex stream still holds the CLAUDE transmission setting, so the
  // 'sdk' check alone would wrongly rekey/register here.
  if (stream.chatService && stream.engineMode === 'sdk' && stream.provider !== 'codex') {
    if (stream.isFork) {
      void engineResidency.register(newSessionId, stream.chatService, stream.engineMode, stream.projectSlug ?? sessionProjectMap.get(newSessionId) ?? sessionProjectMap.get(oldSessionId));
    } else {
      engineResidency.rekey(oldSessionId, newSessionId);
    }
  }
  // Story 40.1: mirror the MCP session-token mapping onto the SDK-assigned id so a token
  // baked into the resident query keeps resolving after the re-key. Only on a NON-fork
  // re-key (same session, new id) — moving the mapping is correct there (a fork rekey
  // would steal the parent's token).
  // Story 40.5 (40.1 deferral closed): a fork now carries its OWN detached token
  // (minted in handleChatSend's forkSession branch, stashed on stream.hammocMcpToken);
  // rebinding it to the SDK-assigned id here makes the fork's FIRST turn resolve
  // session-scoped tools to the fork session, not the parent. The parent's token and
  // session→token pointer stay untouched on both branches.
  if (!stream.isFork) {
    mcpSessionRegistry.rekey(oldSessionId, newSessionId);
  } else if (stream.hammocMcpToken) {
    mcpSessionRegistry.rebindToken(stream.hammocMcpToken, newSessionId);
  }
  return oldSessionId;
}

/** Result of an MCP-driven session spawn (Story 40.5) — discriminated mirror of the send outcomes. */
export type SpawnSessionTurnResult =
  | { ok: true; sessionId: string; turn: SpawnedTurn }
  /** `movedTo`: a person's turn (personTurn) failed before its id and the engine
   * fallback moved its message — the conversation that answers it now (SR-B v2 #12). */
  | { ok: false; kind: 'engine-error'; message: string; movedTo?: string }
  | { ok: false; kind: 'id-timeout' }
  /** Story BS-35 (AC10/AC12): the project is being relocated — nothing was started. */
  | { ok: false; kind: 'relocating' };

/** The spawned turn ITSELF (ISSUE-161) — a caller that waits on or stops its
 * own turn must not do it by session id, which a later turn on the session
 * (the user's) would answer to. */
export interface SpawnedTurn {
  /** Settles once this turn's end (flush, outcome record, cleanup) is done.
   * `unfinished` = it ended without a turn-ending result (RU-14 10th pass).
   * `stopped` = the session's Stop route ended it (the chat Stop button,
   * `hammoc_session_stop`) — never set by this handle's own stop().
   * `serverClosing` = the server's shutdown was closing the engines when it
   * ended (RU-02 v2 verify12 신규-B) — a result-less end then is that close,
   * not an engine fault. */
  ended: Promise<{ unfinished: boolean; stopped?: boolean; serverClosing?: boolean }>;
  /** Stop this turn if still running — the Stop path minus the session-wide
   * chain clear. */
  stop(): void;
}

// Fork id acquisition: onSessionInit → rekeyStream mutates stream.sessionId IN PLACE, so the
// spawn path (which holds the stream object) polls that mutation — no signature changes.
// 30s covers the CLI TUI boot (~3s) with generous headroom.
const SPAWN_FORK_POLL_MS = 250;
const SPAWN_FORK_ID_TIMEOUT_MS = 30_000;

/** The text of the last error card buffered on a stream — an `error` event or an engine's
 * `result:error` (RU-01.2.1 verify26 신규-B: a turn that ended on an error result alone
 * used to have no summary) — surfaces a failed turn's cause to the MCP caller and the
 * turn-end record. */
function lastBufferedError(stream: ActiveStream): string | undefined {
  for (let i = stream.buffer.length - 1; i >= 0; i--) {
    const card = turnErrorCardOf(stream.buffer[i].event, stream.buffer[i].data);
    const text = card ? [card.result, ...(card.errors ?? [])].filter((s) => typeof s === 'string' && s.trim()).join('\n') : '';
    if (text) return text;
  }
  return undefined;
}

/** BS-46: tell a failed session's viewers what the engine fallback did with its message. */
export function emitEngineFallback(event: EngineFallbackEvent): void {
  io?.to(`session:${event.sessionId}`).emit('session:engine-fallback', event);
}

/**
 * BS-46: a turn failed — if a person sent its message, offer it to the other
 * engine first (engineFallbackService decides: project setting, failure kind,
 * tool use, the other engine's availability), and book the limit auto-resume
 * only when the message did NOT go (the failed conversation must not repeat work
 * done elsewhere). A turn a tool, a schedule, a runner or a report started is
 * never offered (see ActiveStream.personTurn). The offer carries the turn's own
 * permission, so the message never runs wider wherever it goes. Detached: a
 * codex start waits for its thread id, which must not hold up this turn's end —
 * the answer rides the stream for the one caller that must wait (the chain drain,
 * before it retries the item).
 */
function routeFailedTurn(
  stream: ActiveStream,
  turn: Omit<FailedTurn, 'sessionId' | 'toolCalls' | 'ceiling' | 'followUps'>,
  autoResume?: () => Promise<unknown>,
): void {
  const eligible = stream.personTurn === true && !stream.fallbackResend;
  stream.turnFailure = turn.failure;
  // verify45 신규-A: the turn is its own message and what the person steered in after it.
  // A steer the engine never took goes back to its tab's input box at the turn end
  // (reportDroppedSteers — read later, so it is still in the box here); carried on too, it
  // would be there twice. The box is final by now: the engine's turn settles its seal's
  // withdrawal before it returns or throws.
  const dropped = new Set(stream.chatService?.droppedSteerIds?.() ?? []);
  const followUps = (stream.turnPersonSteers ?? [])
    .filter((steer) => steer.id === undefined || !dropped.has(steer.id))
    .map((steer) => steer.content);
  const failed: FailedTurn = {
    ...turn,
    ...(followUps.length > 0 ? { followUps } : {}),
    sessionId: stream.sessionId,
    toolCalls: stream.turnToolCalls ?? 0,
    // Unreadable (no engine attached) → the fully-asking mode, as the MCP clamps read it.
    ceiling: { permissionMode: streamPermissionMode(stream) ?? 'default', codexPolicyCap: streamCodexPolicyCap(stream) },
  };
  // The turn's error notice waits for the fallback's decision so it can say where the
  // message went (RU-13.3 v2 #25 — N-17); only an eligible turn's notice was held. A chain
  // drain attempt's stays held for the drain, which reads the decision off the stream
  // (RU-01.2.1 v2 #40).
  const notice = stream.chainItemId === undefined ? stream.pendingErrorNotice : undefined;
  if (notice) stream.pendingErrorNotice = undefined;
  let decided: EngineFallbackEvent | undefined;
  const moved: Promise<boolean> = eligible
    ? engineFallbackService.handleFailedTurn(failed, (event) => {
      decided = event;
      stream.fallbackDecision = event;
      if (event.outcome === 'moved' && event.toSessionId) stream.fallbackMovedTo = event.toSessionId;
    }).catch((err) => {
      log.warn(`engine fallback failed for ${failed.sessionId}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    })
    : Promise.resolve(false);
  if (eligible) stream.fallbackOutcome = moved;
  void moved.then(async (went) => {
    if (notice) {
      void notificationService.notifyError(failed.sessionId, notice.message, { ...notice.ctx, ...(decided ? { fallback: decided } : {}) });
    }
    if (!went && autoResume) {
      await autoResume().catch((err) => log.warn(`limit auto-resume trigger failed: ${err instanceof Error ? err.message : String(err)}`));
    }
    // SR-B v2 #4: the message went to the other engine — an auto-resume an earlier failure of
    // this conversation booked would "continue" it here as well.
    if (went) await limitAutoResumeService.withdrawSessionAutoResume(failed.sessionId, 'its later message went to the other engine');
    // SR-B v2 verify #10: the work now runs in the other engine's new conversation — a
    // dashboard button's record of the failed one follows it, or the dashboard shows the
    // step as the failed conversation's stopped work and a fresh start runs it twice.
    const movedTo = decided?.toSessionId;
    if (went && movedTo) {
      await Promise.resolve()
        .then(() => projectService.moveSessionOrigin(turn.projectSlug, failed.sessionId, movedTo))
        .catch((err) => log.warn(`[ENGINE-FALLBACK] session origin move failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  });
}

/**
 * What a conversation notice of this turn links to and says about it (RU-13.3 v2 #22·#24):
 * the conversation's project (the link opens the conversation) and the schedule firing the
 * turn came from.
 */
function conversationNoticeContext(stream: ActiveStream, projectSlug?: string | null): ConversationNoticeContext {
  const slug = projectSlug ?? stream.projectSlug ?? sessionProjectMap.get(stream.sessionId);
  return {
    ...(slug ? { projectSlug: slug } : {}),
    ...(stream.scheduleNotice ? { schedule: stream.scheduleNotice } : {}),
  };
}

/**
 * The turn's error notice. A runner's step sends none — the run reports once, as a run
 * (RU-13.3 v2 #23 — N-13 → N-11·N-12). The viewer rule as every conversation notice. A
 * person's turn the engine fallback may move (routeFailedTurn's eligibility) is held for the
 * fallback's decision (#25); `immediate` sends it now — for a caller past the turn's end,
 * where nothing would route or flush it. A chain drain attempt's is held for the drain:
 * a retry is not something to tell a person, the item failing for good is — once
 * (RU-01.2.1 v2 #40); the viewer rule is judged when the drain sends it.
 */
function noticeTurnError(stream: ActiveStream, message: string, projectSlug?: string | null, immediate = false): void {
  if (stream.runnerTurn) return;
  if (!immediate && stream.chainItemId !== undefined) {
    stream.pendingErrorNotice = { message, ctx: conversationNoticeContext(stream, projectSlug) };
    return;
  }
  if (!notificationService.shouldNotify(viewerPresence.countViewing(stream.sessionId))) return;
  const ctx = conversationNoticeContext(stream, projectSlug);
  if (!immediate && stream.personTurn === true && !stream.fallbackResend) {
    stream.pendingErrorNotice = { message, ctx };
    return;
  }
  void notificationService.notifyError(stream.sessionId, message, ctx);
}

/** The turn ended with a held error notice no fallback decision took (no route): send it as is.
 * A chain drain attempt's is left for the drain (noticeChainItemFailed). */
function flushPendingErrorNotice(stream: ActiveStream): void {
  const notice = stream.pendingErrorNotice;
  if (!notice || stream.chainItemId !== undefined) return;
  stream.pendingErrorNotice = undefined;
  void notificationService.notifyError(stream.sessionId, notice.message, notice.ctx);
}

/**
 * Story 46.1: record how this turn ended, shared by the turn-end chokepoints
 * (chat:send finally · spawn runPromise finally · chain drain finally · a
 * runner resume turn's finalizeStream). MUST be called AFTER completeBufferAndBroadcast (JSONL flush done):
 * the settled probe treats transcript writes NEWER than endedAt as detached
 * background activity, so a record stamped before the flush would flag the
 * turn's own final write. projectSlug rides the record because the finally
 * deletes the sessionProjectMap entry right after — an idle session's slug is
 * unrecoverable later.
 */
function recordTurnEnd(
  stream: ActiveStream,
  sendSuccess: boolean,
  abortSignal: AbortSignal,
  projectSlug: string | null | undefined,
  errorSummary?: string,
): void {
  const outcome = classifyTurnOutcome({
    // RU-01.2.1 verify26 신규-B: the send returns true for a turn the engine ended on an
    // error result (a refused start, a limit, a billing error) — it failed all the same,
    // as the chain drain already counts it.
    sendSuccess: sendSuccess && !stream.endedInErrorResult,
    userInterrupted: !!stream.userInterrupted,
    timedOut: !!stream.timedOut,
    aborted: abortSignal.aborted,
    abortReason: abortSignal.reason,
  });
  recordTurnOutcome({
    sessionId: stream.sessionId,
    outcome,
    endedAt: Date.now(),
    projectSlug: projectSlug ?? stream.projectSlug,
    ...(outcome === 'error' ? { errorSummary: errorSummary ?? stream.startupFailure?.message ?? lastBufferedError(stream) } : {}),
    ...(outcome === 'error' && stream.startupFailure ? { startupFailureReason: stream.startupFailure.reason } : {}),
    // RU-14 10th pass: surface "no turn-ending result" to detached callers
    // (the script runner's spawn path) — the transcript alone cannot tell an
    // interim background-work reply from a final answer.
    ...(stream.chatService?.lastTurnUnfinished ? { unfinished: true } : {}),
  });
  // RU-01.2.1 v2 #53: a turn sent directly (a person's send, a tool's send) that failed or
  // timed out stops the items queued behind it (after it began) — they were queued on its
  // result. A drain attempt stops the chain only when its item fails for good (the drain
  // decides — an attempt a retry follows does not), and a runner turn's failure is the run's
  // own error stop to raise. A person's stop is no failure (outcome 'aborted').
  if ((outcome === 'error' || outcome === 'timeout') && stream.chainItemId === undefined && !stream.runnerTurn
    && haltChainOnFailure(stream.sessionId, { cause: 'turn' }, `a turn sent directly ended in ${outcome}`, stream.chainWaitingAtStart)) {
    broadcastChainUpdate(stream.sessionId);
  }
}

/** How the turn a caller of {@link finalizeStream} ran ended. */
export interface FinalizedTurn {
  success: boolean;
  signal: AbortSignal;
  /** Why it failed, when no error reached the stream's buffer. */
  errorSummary?: string;
}

/**
 * A headless turn on a stream already registered (createHeadlessStream), run to its end: the
 * send, the background-task hold, then the chat:send finally's turn end (flush, outcome
 * record, cleanup, permission memory, session record, the next queued item). The MCP spawn
 * and the MCP send into an existing conversation (Story 61.6) both run this; their callers
 * return as soon as they know what to report while this promise carries the turn on.
 * `onTurnOver` runs right when the turn is marked over, before its end is flushed.
 */
function runDetachedTurn(
  stream: ActiveStream,
  sendData: Parameters<typeof handleChatSend>[1],
  abortController: AbortController,
  lang: string,
  opts: { logTag: string; persistReason: string; onTurnOver?: () => void },
): Promise<boolean> {
  return (async (): Promise<boolean> => {
    let sendSuccess = false;
    try {
      sendSuccess = await handleChatSend(stream, sendData, abortController, lang);
      if (sendSuccess) {
        chainResumableSessions.add(stream.sessionId);
        // Browser path's reasoning applies verbatim: the completion-deferral wrapper
        // replaces the streamCallbacks-level markMainEnded, so it must happen here.
        stream.backgroundTracker?.markMainEnded();
      }
      const bgTracker = stream.backgroundTracker;
      if (shouldWaitForBackgroundTasks(!!stream.userInterrupted, !!bgTracker?.isWaiting)) {
        const bgSlug = sessionProjectMap.get(stream.sessionId) ?? null;
        await waitForBackgroundTasks(bgTracker!, stream.sessionId, bgSlug, abortController.signal, stream.streamCallbacks,
          () => shouldContinueBackgroundWait(!!stream.userInterrupted, !!stream.timedOut),
          () => stream.pendingPermissions.size > 0,
          stream.backgroundWatchdogMs);
      }
    } catch (err) {
      log.error(`[${opts.logTag}] handleChatSend threw for ${stream.sessionId}:`, err);
    } finally {
      stream.status = 'completed';
      opts.onTurnOver?.();
      settleStreamTurn(stream); // Story 53.1: turn over — release the ledger observation
      const endedSessionId = stream.sessionId;
      const isCurrentStream = activeStreams.get(endedSessionId) === stream;
      if (isCurrentStream) {
        const endSlug = sessionProjectMap.get(endedSessionId) ?? null;
        await completeBufferAndBroadcast(endedSessionId, endSlug, stream, lang);
        // Story 46.1: record after the flush, before the replacement re-check
        // (chat:send finally mirror — same reasoning).
        recordTurnEnd(stream, sendSuccess, abortController.signal, endSlug);
        if (activeStreams.get(endedSessionId) !== stream && activeStreams.has(endedSessionId)) {
          log.info(`[${opts.logTag}] stream replaced after completeBufferAndBroadcast for ${endedSessionId}, skipping cleanup`);
        } else {
          cleanupStream(endedSessionId, stream);
          emitStreamChange(endedSessionId, false, endSlug, stream.startedAt);
          const finalMode = turnEndPermissionModeToPersist(stream);
          if (finalMode) await persistSessionPermissionMode(endedSessionId, finalMode, undefined, opts.persistReason);
          const endProjectSlug = sessionProjectMap.get(endedSessionId);
          if (endProjectSlug) {
            // The step the drain finally lacks: immediate sessions-index enrollment.
            // Story 44.2: route by provider (chat:send finally mirror) — a codex
            // spawn's record updates from server-known data + rollout path cache
            // (initial registration already happened in handleChatSend's
            // onSessionInit upsert); the Claude path is untouched.
            if (stream.provider === 'codex') {
              const endSessionService = new SessionService();
              endSessionService
                .getCodexRolloutPath(endProjectSlug, endedSessionId)
                // Locate failure ≠ skip the record update (RU-14 verify 신규-1).
                .catch(() => null)
                .then((rolloutPath) =>
                  endSessionService.updateCodexSessionTurnEnd(endProjectSlug, endedSessionId,
                    rolloutPath ? { codexRolloutPath: rolloutPath } : undefined)
                )
                .catch((err) => {
                  log.warn(`[${opts.logTag}] failed to update codex session record: project=${endProjectSlug} session=${endedSessionId}`, err);
                });
            } else {
              new SessionService().updateSessionIndex(endProjectSlug, endedSessionId).catch((err) => {
                log.warn(`[${opts.logTag}] failed to update session index: project=${endProjectSlug} session=${endedSessionId}`, err);
              });
            }
            triggerDashboardStatusChange(endProjectSlug);
            // A stream opened during the awaited write owns the link now (SR-A v2 verify6 신규-B).
            if (!activeStreams.has(endedSessionId)) sessionProjectMap.delete(endedSessionId);
          }
          const pendingChain = chainState.get(endedSessionId);
          if (pendingChain && pendingChain.some((item) => item.status === 'pending')) {
            scheduleChainDrain(endedSessionId, lang);
          } else {
            cleanupChainIfIdle(endedSessionId);
          }
        }
      }
    }
    return sendSuccess;
  })();
}

/** Story 61.6: why a turn could not start right away in an existing conversation. */
export type StartSessionTurnResult =
  | { ok: true }
  /** A turn runs (or is being waited out) there — queue the message instead. */
  | { ok: false; kind: 'busy' }
  /** A script run holds the conversation — its rules ride the queue path. */
  | { ok: false; kind: 'runner-held' }
  | { ok: false; kind: 'relocating' };

/**
 * Story 61.6: start a turn in an EXISTING conversation without a socket — chat:send's
 * existing-conversation form for the Hammoc MCP send / edit tools. The turn runs detached
 * (runDetachedTurn — the chat:send turn end); the caller returns as soon as it started.
 * Validation, ceiling and attachment checks are the caller's and handleChatSend's: the
 * payload's model / effort / images / branch point ride handleChatSend unchanged.
 *
 * The idle check and the stream registration are ONE synchronous step (no await between),
 * so two calls never open two turns in one conversation, and a person's send that lands
 * meanwhile gets chat:send's TURN_IN_PROGRESS. Not a person's turn (`personTurn` unset): a
 * failure is never handed to the other engine (BS-46).
 */
export function startSessionTurn(opts: {
  sessionId: string;
  projectSlug: string;
  workingDirectory: string;
  data: Omit<Parameters<typeof handleChatSend>[1], 'sessionId' | 'workingDirectory' | 'resume'>;
  lang?: string;
}): StartSessionTurnResult {
  const { sessionId, projectSlug, workingDirectory } = opts;
  if (relocationGate.blocksProject(projectSlug, workingDirectory)) return { ok: false, kind: 'relocating' };
  if (activeStreams.has(sessionId) || runnerTurnHolds.has(sessionId) || userSendsWaiting.has(sessionId)) {
    return { ok: false, kind: 'busy' };
  }
  if (sharedSessionOwnershipLedger.isOwned(sessionId)) return { ok: false, kind: 'runner-held' };

  const lang = opts.lang ?? 'en';
  const abortController = new AbortController();
  const { stream } = createHeadlessStream(sessionId, abortController, projectSlug);
  stream.projectSlug = projectSlug;
  stream.foreignPermissionMode = true;
  // Before the hydration await below: a join meanwhile reads this turn's pick.
  stream.claudeSelection = explicitClaudeSelectionOf(opts.data);
  if (opts.data.resumeSessionAt) {
    stream.resumeSessionAt = opts.data.resumeSessionAt;
    stream.expectedBranchTotal = opts.data.expectedBranchTotal;
  }
  // chat:send parity: a drain scheduled before this turn must not start another one.
  chainDrainGeneration.set(sessionId, (chainDrainGeneration.get(sessionId) || 0) + 1);
  emitStreamChange(sessionId, true, projectSlug);
  triggerDashboardStatusChange(projectSlug);
  log.info(`[PERM-TRACE] mcp-send-turn: session=${sessionId}, mode=${opts.data.permissionMode ?? 'omitted'}, branch=${!!opts.data.resumeSessionAt}`);

  void (async () => {
    // The chain drain's step for an existing conversation: its earlier turns load
    // into the buffer before this one writes, so a viewer joining mid-turn sees them.
    await hydrateSessionBuffer(sessionId, projectSlug);
    await runDetachedTurn(stream, { ...opts.data, sessionId, workingDirectory, resume: true }, abortController, lang, {
      logTag: 'MCP-SEND',
      persistReason: 'mcp-send-turn-end',
    });
  })().catch((err) => log.error(`[MCP-SEND] turn failed for ${sessionId}:`, err));
  return { ok: true };
}

/**
 * Story 40.5: the session-derivation primitive (originally for the retired
 * `hammoc_session_spawn`; current consumers = prompt scheduler, runner product
 * engine) — start a NEW
 * session (optionally forking a source session at its current on-disk HEAD) with one prompt,
 * running the turn DETACHED so the MCP caller gets a sessionId back immediately while the
 * spawned turn streams on. Lives in websocket.ts because every collaborator (module-private
 * `handleChatSend`, buffers, cleanup, index bookkeeping) is module-private here — the same
 * placement logic as 40.4's `pushChainItems`. Validation / clamp / budget / error mapping
 * are the REGISTRAR's duty (hammocMcpSessionTools) and must complete before this call.
 *
 * Key mechanics (실측 근거는 Story 40.5 Dev Notes):
 *  · non-fork — the server issues the definitive UUID up front: `chatOptions` passes
 *    `sessionId` as a CREATION option even on non-resume sends, so the id is known before
 *    the engine boots and the call returns immediately (engine honor is probe-verified).
 *  · fork — a DEDICATED temp stream key (`mcp-spawn-*`, the `pending-<socketid>` shape;
 *    the web fork uses `pending-fork-*` the same way). An MCP spawn-fork's parent is a
 *    MID-TURN ACTIVE stream, and reusing its key would clobber the running parent via
 *    activeStreams.set + the finally's identity checks.
 *    The real id arrives at onSessionInit (rekeyStream in-place mutation) and is polled.
 *  · turn end mirrors the chat:send finally (the canonical sequence) — including
 *    `updateSessionIndex`, which the drain finally lacks: a spawned session must enter
 *    sessions-index at turn end so 40.4 cross-session existence checks and the list cache
 *    see it. A chain the spawned turn pushed onto itself drains via the same check.
 */
export async function spawnSessionTurn(opts: {
  prompt: string;
  workingDirectory: string;
  projectSlug: string;
  permissionMode: PermissionMode;
  /** Fork the source session (the screen fork's chat:send shape). `atMessageUuid`
   * (Story 61.12) = the screen's fork point — the source's assistant message the
   * copy ends at (`resumeSessionAt`); absent = HEAD fork. */
  fork?: { sourceSessionId: string; atMessageUuid?: string };
  /**
   * Story 44.2: engine provider for a NON-FORK spawn (registrar-resolved via the
   * default-provider chain; availability pre-verified there). Absent/'claude' =
   * the pre-44.2 Claude path. Fork spawns never carry this (source inherit;
   * codex sources are registrar-rejected).
   */
  provider?: EngineProvider;
  /**
   * Story 44.3: resolved codex runtime defaults for a CODEX spawn
   * (registrar-resolved via projectService.getEffectiveCodexDefaults). Policy
   * axes ride the payload always; model/effort/service tier only when the chain resolved a
   * value (absence = Codex config default, mirroring the chat client). Ignored
   * on Claude/fork spawns.
   */
  codexDefaults?: {
    model?: string;
    effort?: string;
    serviceTier?: string;
    approvalPolicy: CodexApprovalPolicy;
    sandboxPolicy: CodexSandboxPolicy;
  };
  /**
   * Claude vocabulary: explicit model / thinking-effort for the spawned turn — rides the
   * exact chat:send `model`/`effort` fields (same default resolution when absent). Ignored
   * on codex spawns, whose model/effort travel inside `codexDefaults` instead.
   */
  model?: string;
  effort?: ThinkingEffort;
  lang?: string;
  /** Id-wait deadline override. Tests inject small values for deterministic
   * timeout cover; the script runner's codex spawn passes its own long bound
   * (CODEX_SPAWN_ID_WAIT_MS — RU-14 verify #2: a slow codex boot must not
   * become the unjudgeable delivery-unknown state); the engine fallback passes
   * Infinity — it waits for the id or the turn's end (SR-B v2 #1). Other callers omit. */
  forkIdTimeoutMs?: number;
  /** 2026-10 unattended-mode change: the script runner's approval-path
   * hooks — a parked human-input wait on the spawned turn reports here
   * (see ActiveStream.onPermissionPark). Other callers omit. */
  onPermissionPark?: (sessionId: string, requestId: string) => void;
  onPermissionSettle?: (sessionId: string, requestId: string) => void;
  /** The script runner's turn (see ActiveStream.runnerTurn). Other callers omit. */
  runnerTurn?: boolean;
  /** Story 58.2 unattended runner turn (see ActiveStream.unattended). Other callers omit. */
  unattended?: boolean;
  /** A run-level runner turn (see ActiveStream.denyApprovals). Other callers omit. */
  denyApprovals?: boolean;
  /** Upper bound for a codex spawn's policies: the permission of the conversation
   * whose tool call booked this turn (a schedule). Other callers omit. */
  codexPolicyCap?: CodexPolicyCap;
  /** BS-46: the failed turn's images, resent with its message (non-fork spawns). Other callers omit. */
  images?: ImageAttachment[];
  /** BS-46: an engine-fallback resend — its own failure is not handed on again. Other callers omit. */
  fallbackResend?: boolean;
  /** The engine fallback: the screen language the failed turn told its engine (see
   * FailedTurn.humanLanguage), told again (non-fork spawns). Other callers omit. */
  humanLanguage?: string;
  /** Story 63.5: a person wrote and sent this message from a screen, and the server opens
   * the new conversation for it (Hami's side tab) — see ActiveStream.personTurn. Only
   * that path passes it; a tool, a schedule, a runner or a fallback resend never does. */
  personTurn?: boolean;
  /** Story 64.2: the prompt schedule fired this turn (see ActiveStream.scheduledTurn). */
  scheduled?: boolean;
  /** The firing's prompt head and time (see ActiveStream.scheduleNotice). */
  scheduleNotice?: ScheduledTurnNotice;
}): Promise<SpawnSessionTurnResult> {
  // Story BS-35 (AC10): refused up front — before a headless stream exists — so callers
  // (the schedule above all) can tell "the project is moving" from an engine failure.
  if (relocationGate.blocksProject(opts.projectSlug, opts.workingDirectory)) {
    return { ok: false, kind: 'relocating' };
  }
  const lang = opts.lang ?? 'en';
  const isCodexSpawn = !opts.fork && opts.provider === 'codex';
  const abortController = new AbortController();
  const streamKey = opts.fork ? `mcp-spawn-${randomUUID()}` : randomUUID();

  const { stream } = createHeadlessStream(streamKey, abortController, opts.projectSlug);
  if (opts.fork) stream.isFork = true;
  // Story 66.4 (AC 8 ④): a new conversation under a key minted just now has no prior turns — a
  // screen joining its first turn is told so at once. A fork's copied turns are read on a join.
  else sessionBufferManager.confirmNoHistory(streamKey);
  if (opts.runnerTurn) stream.runnerTurn = true;
  if (opts.unattended) stream.unattended = true;
  if (opts.denyApprovals) stream.denyApprovals = true;
  if (opts.personTurn) stream.personTurn = true;
  if (opts.scheduled) stream.scheduledTurn = true;
  if (opts.scheduleNotice) stream.scheduleNotice = opts.scheduleNotice;
  // List visibility (createHeadlessStream sets neither field): getActiveStreamMetaByProject
  // prefers stream.projectSlug, and the session list's waiting merge previews firstPrompt —
  // so the spawned session is observable in the UI before its JSONL file exists.
  stream.projectSlug = opts.projectSlug;
  stream.firstPrompt = opts.prompt;
  // 2026-10: runner approval-path hooks ride the stream — the canUseTool
  // built inside handleChatSend reports parks/settlements through them.
  // stream.sessionId tracks rekeys, so the reported id is always current.
  if (opts.onPermissionPark) {
    stream.onPermissionPark = (requestId) => opts.onPermissionPark?.(stream.sessionId, requestId);
  }
  if (opts.onPermissionSettle) {
    stream.onPermissionSettle = (requestId) => opts.onPermissionSettle?.(stream.sessionId, requestId);
  }

  emitStreamChange(streamKey, true, opts.projectSlug);
  triggerDashboardStatusChange(opts.projectSlug);

  const sendData = opts.fork
    ? {
        // Fork rides the exact chat:send flag shape (Story 25.11): resume the SOURCE
        // session with forkSession — the SDK copies history into a new session id.
        // No resumeSessionAt ⇒ HEAD fork (everything recorded on disk so far); with it
        // (Story 61.12) the copy ends at that message, as the screen's fork does.
        content: opts.prompt,
        workingDirectory: opts.workingDirectory,
        sessionId: opts.fork.sourceSessionId,
        resume: true,
        forkSession: true,
        ...(opts.fork.atMessageUuid ? { resumeSessionAt: opts.fork.atMessageUuid } : {}),
        permissionMode: opts.permissionMode,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.effort ? { effort: opts.effort } : {}),
      }
    : isCodexSpawn
      ? {
          // Story 44.2: codex spawn payload mirrors the chat client's minimal
          // codex assembly — provider + universal core. permissionMode is
          // Claude vocabulary and must not ride a codex send (the registrar
          // rejects explicit requests; the inherited value is dropped here).
          // Story 44.3: the registrar-resolved defaults chain rides here —
          // policy axes always, model/effort/service tier only when the chain has a value
          // (the chat:send assembly's presence-check pass-through carries them).
          content: opts.prompt,
          workingDirectory: opts.workingDirectory,
          sessionId: streamKey,
          provider: 'codex' as const,
          ...(opts.codexDefaults?.model ? { model: opts.codexDefaults.model } : {}),
          ...(opts.codexDefaults?.effort ? { codexEffort: opts.codexDefaults.effort } : {}),
          ...(opts.codexDefaults?.serviceTier ? { codexServiceTier: opts.codexDefaults.serviceTier } : {}),
          ...(opts.codexDefaults ? {
            codexApprovalPolicy: opts.codexDefaults.approvalPolicy,
            codexSandboxPolicy: opts.codexDefaults.sandboxPolicy,
          } : {}),
          ...(opts.codexPolicyCap ? { codexPolicyCap: opts.codexPolicyCap } : {}),
          ...(opts.images?.length ? { images: opts.images } : {}),
          ...(opts.fallbackResend ? { fallbackResend: true } : {}),
          ...(opts.humanLanguage ? { humanLanguage: opts.humanLanguage } : {}),
        }
      : {
          content: opts.prompt,
          workingDirectory: opts.workingDirectory,
          sessionId: streamKey,
          // BS-46: an explicitly chosen Claude rides the payload — without it the send
          // falls to the project's default engine, which may be Codex (an engine
          // fallback from Codex to Claude in a Codex-first project).
          ...(opts.provider === 'claude' ? { provider: 'claude' as const } : {}),
          permissionMode: opts.permissionMode,
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.effort ? { effort: opts.effort } : {}),
          ...(opts.images?.length ? { images: opts.images } : {}),
          ...(opts.fallbackResend ? { fallbackResend: true } : {}),
          ...(opts.humanLanguage ? { humanLanguage: opts.humanLanguage } : {}),
        };
  log.info(`[PERM-TRACE] spawn-turn: session=${streamKey}, mode=${isCodexSpawn ? 'n/a(codex)' : opts.permissionMode}, fork=${!!opts.fork}`);

  // Detached turn lifecycle — the caller returns as soon as the id is known; this promise
  // carries the send plus the chat:send-finally mirror to the end.
  let unfinished = false;
  let stopped = false;
  let stoppedByHandle = false;
  let serverClosing = false;
  const runPromise = runDetachedTurn(stream, sendData, abortController, lang, {
    logTag: 'MCP-SPAWN',
    persistReason: 'spawn-turn-end',
    onTurnOver: () => {
      unfinished = !!stream.chatService?.lastTurnUnfinished;
      stopped = !!stream.userInterrupted && !stoppedByHandle;
      serverClosing = !!stream.serverClosing;
    },
  });
  const turnEnd = () => ({ unfinished, ...(stopped ? { stopped: true } : {}), ...(serverClosing ? { serverClosing: true } : {}) });
  const turn: SpawnedTurn = {
    ended: runPromise.then(turnEnd, turnEnd),
    stop: () => {
      stoppedByHandle = true;
      stopRunningStream(stream);
    },
  };

  if (!opts.fork && !isCodexSpawn) {
    // Server-issued id is definitive — hand it back now; the turn runs detached.
    // (Claude only: "engine honor is probe-verified" is a CLAUDE SDK measurement.)
    runPromise.catch(() => {});
    return { ok: true, sessionId: streamKey, turn };
  }

  // Fork — AND codex non-fork (Story 44.2): the real id exists only after
  // onSessionInit rekeys the stream in place. Codex does not honor the
  // server-issued UUID: its threadId is app-server-minted and the server
  // birth-rekeys the stream (41.3), so returning streamKey here would hand the
  // MCP caller a dead id. Poll the in-place mutation, racing the detached run
  // settling first (a send that fails before init means no id was ever
  // assigned — report honestly instead of hanging to the deadline).
  const deadline = Date.now() + (opts.forkIdTimeoutMs ?? SPAWN_FORK_ID_TIMEOUT_MS);
  let settled = false;
  void runPromise.then(
    () => { settled = true; },
    () => { settled = true; },
  );
  for (;;) {
    if (stream.sessionId !== streamKey) {
      return { ok: true, sessionId: stream.sessionId, turn };
    }
    if (settled) {
      // A person's turn hands its failure to the engine fallback at its end, before the
      // run settles: when the message went to the other engine, the caller is told where
      // (SR-B v2 #12 — a bare failure sent the person to resend what was already running).
      const movedTo = stream.fallbackOutcome && (await stream.fallbackOutcome) ? stream.fallbackMovedTo : undefined;
      return {
        ok: false,
        kind: 'engine-error',
        message: lastBufferedError(stream) ?? 'spawn failed before the engine assigned a session id',
        ...(movedTo ? { movedTo } : {}),
      };
    }
    if (Date.now() >= deadline) {
      // The derivation may still be in flight — the tool reports honestly (id unknown).
      return { ok: false, kind: 'id-timeout' };
    }
    await new Promise((resolve) => setTimeout(resolve, SPAWN_FORK_POLL_MS));
  }
}

/**
 * Mark a stream as completed and broadcast stream-change.
 * Story 27.1: Re-parses JSONL → replaces buffer → broadcasts stream:complete-messages.
 *
 * Story BS-19: `lang` is threaded in because this is not a socket handler — its
 * production callers (originally the queue runner; today the runner product engine)
 * carry their own language. Without it, a headless turn would get the AC8 notice in
 * English while the same turn typed in the browser gets it translated.
 *
 * RU-09.1.1 v2 #45: `turn` is how the turn on this stream ended, for the turn-end ledger — a
 * runner's resume turn ends here, with no other chokepoint to record it and no resident engine
 * to answer for its writes.
 */
export async function finalizeStream(sessionId: string, lang = 'en', expected?: ActiveStream, turn?: FinalizedTurn): Promise<void> {
  // ISSUE-161: a caller that names its own stream ends only that one. A stream
  // that replaced it under the same key (a send right after a stop) is a live
  // turn — finalizing it would let two turns run at once.
  const current = activeStreams.get(sessionId);
  const stream = expected === undefined || current === expected ? current : undefined;
  if (expected && current !== expected) {
    expected.status = 'completed';
    settleStreamTurn(expected);
  }
  if (stream) {
    const finalMode = turnEndPermissionModeToPersist(stream);
    if (finalMode) await persistSessionPermissionMode(sessionId, finalMode, undefined, 'finalize-stream');
    stream.status = 'completed';

    // Story 27.1: JSONL is fully written (appendFileSync). Reload buffer from disk
    // and broadcast confirmed messages to all session viewers.
    await completeBufferAndBroadcast(sessionId, sessionProjectMap.get(sessionId), stream, lang);
    if (turn) recordTurnEnd(stream, turn.success, turn.signal, sessionProjectMap.get(sessionId), turn.errorSummary);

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
    emitStreamChange(sessionId, false, freshSlug ?? null, stream?.startedAt);
    if (freshSlug) {
      sessionProjectMap.delete(sessionId);
      triggerDashboardStatusChange(freshSlug);
    }
    // SR-B #2 (2nd verify): the parked-item wait's SECOND wake signal. When
    // the ownership release fires while the runner's own turn stream is still
    // alive, the release subscription skips (stream present) — and this
    // finalize, the runner stream's cleanup path, used to schedule nothing,
    // leaving the report parked forever. Stream gone + a queued item the drain
    // would run = drain now — unless a runner send still holds the session
    // for its answer collection (ISSUE-161); that hold's release re-arms.
    if (!runnerTurnHolds.has(sessionId) && hasRunnableChainItem(sessionId)) {
      scheduleChainDrain(sessionId, lang);
    }
  }
}

/**
 * Emit session:stream-change scoped to the project room when projectSlug is known,
 * falling back to global broadcast otherwise.
 * Story 63.2: `turnStartedAt` (a turn end's stream start) lets the unread mark
 * tell this turn's outcome record from an earlier turn's left in the ledger.
 */
function emitStreamChange(sessionId: string, active: boolean, projectSlug: string | null, turnStartedAt?: number): void {
  scriptRunnerHub.notifySessionChange(sessionId);
  // A list row drops its awaiting-answer mark with its streaming mark (RU-09.1.2 v2 #46).
  if (!active) awaitingAnswerSessions.delete(sessionId);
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
    if (UUID_RE.test(sessionId) && !viewerPresence.isViewing(sessionId)) {
      // Story 63.1: turn finished with no screen viewing the conversation — the
      // same predicate the conversation notifications use. A socket in the room
      // with its tab hidden or its owner away is not viewing, so the waiting
      // mark above and this unread mark can both apply. Persist an unread mark
      // and tell list viewers so the blue dot appears without a refetch.
      // Story 63.2: with the turn end's facts in the details sidecar (Hami news).
      // A guarded request for the relocation: a move that has just entered its window waits for
      // this write before the folder moves (SR-A v2 #22 — see getProjectRelocationActivity).
      const releaseWrite = relocationGate.trackRequest(projectSlug);
      projectService.setSessionUnread(projectSlug, sessionId, true, unreadDetailOf(sessionId, turnStartedAt))
        .finally(releaseWrite)
        .then((changed) => {
          if (changed) {
            io.to(`project:${projectSlug}`).emit('session:unread-change', { sessionId, unread: true, projectSlug });
            // Refresh AFTER the sidecar write so the project card's unread
            // count is computed from the new state (the stream-end trigger
            // fires before this async write lands).
            triggerDashboardStatusChange(projectSlug);
          }
        })
        .catch((err) => log.warn(`Failed to mark session unread (${sessionId}):`, err));
    }
  }
}

/**
 * Story 63.2: the turn-end facts an unread mark carries — this turn's outcome
 * record only (a finalize told of no turn records none, and the ledger still holds
 * the conversation's EARLIER turn: its time would let a read of the earlier
 * item clear this unseen answer), else 'unknown' at now; and who held the
 * conversation at this moment (the holding run has not released it yet).
 */
function unreadDetailOf(sessionId: string, turnStartedAt: number | undefined): UnreadDetail {
  const record = getTurnOutcome(sessionId);
  const thisTurn = record !== undefined && turnStartedAt !== undefined && record.endedAt >= turnStartedAt ? record : undefined;
  const errorSummary = cutErrorSummary(thisTurn?.errorSummary);
  return {
    endedAt: thisTurn?.endedAt ?? Date.now(),
    outcome: thisTurn?.outcome ?? 'unknown',
    ...(errorSummary ? { errorSummary } : {}),
    source: classifyTurnSource(
      sharedSessionOwnershipLedger.ownerOf(sessionId),
      (slug, instanceId) => sharedScriptRunnerRegistry.get(slug, instanceId)?.descriptor,
    ),
  };
}

/** Clear a conversation's unread mark and tell project-room list viewers so
 *  their blue dot goes away (Story 63.1: when a screen starts viewing it;
 *  Story 63.2: when a Hami news item is read). Resolves whether it changed.
 *  `endedNotAfter` (RU-05.2 v2 #3): a mark whose turn ended later stays.
 *  `alsoSocketId` (RU-03.1 v2 #26): the socket whose report caused the clear
 *  also gets the notice even when it is not (yet) in the project room — a tab
 *  reconnecting after being hidden reports before its session:join re-enters
 *  the room, and would otherwise miss its own clear and keep the dot. */
export function clearSessionUnread(projectSlug: string, sessionId: string, opts?: { endedNotAfter?: number; alsoSocketId?: string }): Promise<boolean> {
  const endedNotAfter = opts?.endedNotAfter;
  return (endedNotAfter !== undefined ? projectService.setSessionUnread(projectSlug, sessionId, false, undefined, { endedNotAfter }) : projectService.setSessionUnread(projectSlug, sessionId, false))
    .then((changed) => {
      if (changed) {
        // One emit over both targets — socket.io delivers once per socket, so a
        // reporter already in the room is not told twice.
        const rooms = opts?.alsoSocketId ? [`project:${projectSlug}`, opts.alsoSocketId] : `project:${projectSlug}`;
        io.to(rooms).emit('session:unread-change', { sessionId, unread: false, projectSlug });
        // Keep the project card's unread count in step with the clear.
        triggerDashboardStatusChange(projectSlug);
      }
      return changed;
    })
    .catch((err) => {
      log.warn(`Failed to clear session unread (${sessionId}):`, err);
      return false;
    });
}

/**
 * Emit session:question-change when an AskUserQuestion becomes pending or is resolved.
 * Scoped to the project room so only relevant session list viewers receive it.
 */
function emitQuestionChange(sessionId: string, hasPendingQuestion: boolean): void {
  scriptRunnerHub.notifySessionChange(sessionId);
  const projectSlug = sessionProjectMap.get(sessionId);
  if (projectSlug) {
    io.to(`project:${projectSlug}`).emit('session:question-change', { sessionId, hasPendingQuestion, projectSlug });
    triggerDashboardStatusChange(projectSlug);
  }
}

/**
 * SR-A v2 #18: send the input-required notices parked cards still owe, for every conversation
 * nobody is viewing any more. The decision at park time saw a viewer; a screen that then went
 * to the background, timed out its 5-minute input window, or disconnected left the card
 * waiting with no notice at all — and a parked wait stops the turn's clock, so no unread mark
 * would follow either. Run on every screen-report change; each notice goes out at most once.
 */
function rejudgeParkedNotices(): void {
  for (const stream of new Set(activeStreams.values())) {
    if (stream.pendingPermissions.size === 0) continue;
    const owed = [...stream.pendingPermissions.values()].filter((p) => p.owedNotice);
    if (owed.length === 0) continue;
    if (!notificationService.shouldNotify(viewerPresence.countViewing(stream.sessionId))) continue;
    for (const pending of owed) {
      const notice = pending.owedNotice!;
      pending.owedNotice = undefined;
      try {
        notice();
      } catch (err) {
        log.warn(`owed input-required notice failed for ${stream.sessionId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  // RU-01.2.1 v2 #39: the cards kept outside the stream (a confirmation card, a backup
  // secret-input card) hold theirs in the presence service under the same rule.
  for (const { sessionId, notice } of viewerPresence.takeOwed((id) => notificationService.shouldNotify(viewerPresence.countViewing(id)))) {
    try {
      notice();
    } catch (err) {
      log.warn(`owed card notice failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Story 38.3: settle and clear every pending permission / AskUserQuestion for a
 * stream. On Stop (interrupt or abort) the `canUseTool` gate may be parked awaiting a
 * user response that will now never come — resolving each as "denied" unblocks that
 * awaited promise (so the SDK isn't left waiting on a permission), and clearing the
 * map prevents a leak. Also clears the question badge. No-op when nothing is pending.
 *
 * `answerEngineAfter` (RU-01.2.1 v2 verify18 #43): hold the answers the ENGINE gets until
 * it settles — a stop's withdrawal of the steers the engine still holds queued. Everything
 * the screens show is settled at once regardless.
 */
function settleStreamPermissions(stream: ActiveStream, sessionId: string, answerEngineAfter?: Promise<void> | null): void {
  if (stream.pendingPermissions.size === 0) return;
  const emit = createStreamEmit(stream);
  for (const [requestId, pending] of stream.pendingPermissions) {
    const answer = () => {
      try {
        pending.resolve({ approved: false });
      } catch {
        /* already settled */
      }
    };
    if (answerEngineAfter) void answerEngineAfter.then(answer);
    else answer();
    // Buffered like a person's answer (closePendingInteraction): without it a viewer that
    // (re)joined before the turn's final messages replayed the request alone and showed a
    // clickable 'waiting' card for a request already closed (SR-A v2 #14).
    emit('permission:resolved', { requestId, approved: false, interactionType: pending.interactionType, cancelled: true });
  }
  stream.pendingPermissions.clear();
  emitQuestionChange(sessionId, false);
  notifyDecisionsChanged();
}

/**
 * RU-01.2.1 v2 verify18 #43: take back the steers `stream`'s engine still holds queued,
 * before a card parked on it is answered with a turn-ending refusal (a person's deny, a
 * Stop, a queue-panel cancel). The engine takes that refusal as an interrupt and runs what
 * is still queued as its next turn; withdrawn, they are reported dropped and go back to
 * their sender's input, true to what they were told. The answer must wait for this — the
 * engine cannot take a steer while it waits on the card, so there is no gap. Null when
 * there is nothing to take back: the answer goes at once, as before.
 */
function withdrawQueuedSteers(stream: ActiveStream): Promise<void> | null {
  const svc = stream.chatService;
  if (!svc?.withdrawQueuedSteers || (svc.queuedSteerCount?.() ?? 0) === 0) return null;
  return svc.withdrawQueuedSteers().catch((err) => {
    log.warn(`steer withdraw failed for ${stream.sessionId}: ${err instanceof Error ? err.message : String(err)}`);
  });
}

/**
 * A person's stop of `stream`'s running turn over the cards parked on it (the Stop
 * button, a queue-panel cancel). The cards are settled first so an engine waiting on one
 * is reached by the turn stop, then the intended-stop flag and the interrupt / abort
 * routing. When a card is parked while the engine holds queued steers, the engine's
 * answers and the turn stop wait for those steers to be withdrawn (RU-01.2.1 v2 verify18
 * #43 신규-S): answered first, the refusal is the engine's own interrupt and would hand
 * them its next turn before a hard stop could close it.
 */
function stopTurnOverCards(stream: ActiveStream, reason: string): void {
  const withdrawal = stream.pendingPermissions.size > 0 ? withdrawQueuedSteers(stream) : null;
  settleStreamPermissions(stream, stream.sessionId, withdrawal);
  stream.userInterrupted = true;
  if (!withdrawal) {
    requestTurnStop(stream, reason);
    return;
  }
  void withdrawal.then(() => {
    // The refusal may already have ended the turn, or a new send replaced it.
    if (activeStreams.get(stream.sessionId) !== stream || stream.status !== 'running') return;
    requestTurnStop(stream, reason);
  });
}

/**
 * Deliver a person's answer to one parked card on `stream` — the shared body of
 * `permission:respond` (the sender's joined session) and Story 60.4's
 * `decisions:respond` (a named session). The get→delete pair runs in one
 * synchronous stretch, so a second answer to the same request finds nothing
 * and is told it was already resolved. Only resolves the parked promise: an
 * answer is never recorded as an interjection. Module-private on purpose —
 * no model-reachable path may answer a card (Epic 60 hard constraint 2).
 * Returns whether this answer was the one the card took (RU-03.2.2 v2 verify7 신규-A).
 */
function resolvePendingInteraction(
  stream: ActiveStream,
  data: Pick<DecisionRespondRequest, 'requestId' | 'approved' | 'interactionType' | 'response'>,
  sender: SocketType,
): boolean {
  const pending = stream.pendingPermissions.get(data.requestId);
  if (!pending) {
    // Permission already resolved by another viewer — notify sender
    sender.emit('permission:already-resolved', { requestId: data.requestId });
    return false;
  }
  // RU-01.2.1 v2 #42: a person refusing an approval is that person stopping the turn — an
  // approval's refusal answers the engine with a turn-ending deny (`interrupt`, plain and
  // run-level cards alike). The Stop button's flag, raised on the stream the card waits on,
  // gives it the Stop's ending on every engine: the SDK's interrupt error result is no
  // error card or error notice, a queued item is sent, the turn ends marked stopped, a
  // runner step ends TURN_STOPPED. Refusals nobody made (Stop, the turn end, the engine
  // gone) never come through here; a question is answered, never refused, by a person.
  // A card raised out of turn (SR-A v2 #2) only rides this stream: refusing it ends the
  // detached follow-up that asked, not the turn it rides (RU-01.2.1 v2 verify16 신규-A).
  const stopsTurn = !data.approved && pending.interactionType === 'permission' && !pending.outOfTurn;
  if (stopsTurn) {
    stream.userInterrupted = true;
    stream.stopRequestedBy ??= sender.id; // RU-08 v2 #47
  }
  // RU-01.2.1 v2 verify18 #43: that turn-ending deny is the engine's own interrupt, after
  // which it runs a steer still on its queue — so the steers go back off the queue first,
  // and the Stop's promise (what a stop drops never runs, BS-32 AC5) holds for a refusal too.
  const answer = () => pending.resolve({ approved: data.approved, response: data.response });
  const withdrawal = stopsTurn ? withdrawQueuedSteers(stream) : null;
  if (withdrawal) void withdrawal.then(answer);
  else answer();
  closePendingInteraction(stream, data.requestId, pending.interactionType === 'question', {
    approved: data.approved,
    interactionType: data.interactionType,
    response: data.response,
  });
  return true;
}

/**
 * Drop a just-resolved card from `stream` and tell everyone who shows it: the
 * decisions list, the runner, the question badge, and every viewer's card — the
 * resolution is buffered via createStreamEmit, so a reconnecting client sees the
 * card resolved instead of a stale 'waiting' one.
 */
function closePendingInteraction(
  stream: ActiveStream,
  requestId: string,
  wasQuestion: boolean,
  resolution: Pick<DecisionRespondRequest, 'approved' | 'interactionType' | 'response'>,
): void {
  const sessionId = stream.sessionId;
  stream.pendingPermissions.delete(requestId);
  notifyDecisionsChanged();
  scriptRunnerHub.notifySessionChange(sessionId);
  if (wasQuestion) emitQuestionChange(sessionId, sessionHasPendingQuestion(sessionId));
  createStreamEmit(stream)('permission:resolved', { requestId, ...resolution });
}

/**
 * Close the Codex async questions `text` answers — one `<question> → <answer>`
 * line per question, typed or sent by the question's card (the shared rule in
 * codexAsyncQuestion). The text already reached Codex as the user's message, so
 * each card settles EMPTY: the engine sends nothing more for it and stops holding
 * the turn open on it. Viewers see the card answered. A message that answers no
 * question leaves every question open. Returns whether it answered any.
 */
function settleAnsweredCodexQuestions(stream: ActiveStream, text: string): boolean {
  let answered = false;
  for (const [requestId, pending] of stream.pendingPermissions) {
    const input = pending.request.toolCall.input as { codexAsync?: unknown; questions?: unknown };
    if (input?.codexAsync !== true || !Array.isArray(input.questions)) continue;
    const titles = (input.questions as Array<{ question?: unknown }>).map((q) => String(q.question ?? ''));
    const answer = parseCodexAnswer(titles, text);
    if (answer === null) continue;
    pending.resolve({ approved: false });
    closePendingInteraction(stream, requestId, true, { approved: true, interactionType: 'question', response: answer });
    answered = true;
  }
  return answered;
}

/**
 * Broadcast session:stream-change to project room (or all clients as fallback).
 * Used by headless executors to signal stream start/end.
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
 * Detach a socket from its session: drop stream/tracking references, leave the
 * rooms, destroy an orphaned buffer, and tell list viewers when the session
 * room empties. Shared by the client-initiated session:leave handler and the
 * forced kick-viewers path — a hung client must not keep the room occupied.
 */
function detachSocketFromSession(socket: Socket, sessionId?: string): void {
  const prevSessionId = socketToSession.get(socket.id);
  // A leave naming ANOTHER conversation (a late leave of the one this socket left
  // before joining the current one) must not cut the socket off the stream it is on
  // now (RU-01.2.1 v2 #25) — only an unnamed leave or one naming the bound session
  // detaches it.
  if (prevSessionId && (!sessionId || sessionId === prevSessionId)) {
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
    sessionBufferManager.forgetSocket(roomSessionId, socket.id);

    // Story 27.1: Destroy buffer when no sockets remain AND no active stream.
    // Active stream needs the buffer for mid-stream joiners and completion.
    // Story 66.2: let go rather than dropped — kept a few minutes for a screen coming back.
    const remaining = io.sockets.adapter.rooms.get(`session:${roomSessionId}`);
    if ((!remaining || remaining.size === 0) && !activeStreams.has(roomSessionId)) {
      sessionBufferManager.release(roomSessionId);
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
    if (prevProjectSlug && !holdsProjectRoom(socket.id, prevProjectSlug)) {
      socket.leave(`project:${prevProjectSlug}`);
    }
    socketProjectRoom.delete(socket.id);
  }
}

/**
 * Force every socket out of a session's room — the "disconnect other devices"
 * action. Each target first receives session:kicked (so a live client can
 * navigate away with a notice), then goes through the same detach path as a
 * voluntary session:leave, which also broadcasts the waiting-off state when the
 * room empties. Returns how many sockets were kicked.
 */
export function kickSessionViewers(sessionId: string, exceptSocketId?: string): number {
  return evictSessionViewers(sessionId, 'session:kicked', exceptSocketId);
}

/**
 * RU-09.1.2 v2 verify21 신규-A (#47): the ids deleted during this server's life. A screen
 * still on a deleted conversation — one whose socket was down when it went (a sleeping
 * phone) — rejoins it on reconnect; without this memory that rejoin puts it back in the
 * room and the list shows the deleted conversation again as a record-less waiting row.
 * Memory only: after a restart a record-less joined conversation cannot be told from a new
 * one before its first message, and the waiting row is the right shape for that. Bounded
 * (oldest out first) — ids are never reused, so an evicted entry only loses that guard.
 */
const deletedSessionIds = new Set<string>();
const DELETED_SESSION_IDS_MAX = 10_000;

/**
 * RU-09.1.2 v2 verify21 신규-A (#47): what a session delete does to the screens on the
 * deleted conversations — every socket in each room is told `session:deleted` and goes
 * through the same detach as "disconnect other devices" (room, buffer, waiting-off
 * broadcast, viewing report, parked notices). Called by the delete cores with the ids
 * actually deleted, before they tell the project's lists to re-read — so the re-read list
 * no longer sees a socket there and does not put the conversation back as a waiting row.
 */
export function closeDeletedSessionViews(sessionIds: readonly string[]): void {
  for (const sessionId of sessionIds) {
    deletedSessionIds.delete(sessionId);
    deletedSessionIds.add(sessionId);
    if (deletedSessionIds.size > DELETED_SESSION_IDS_MAX) {
      const oldest = deletedSessionIds.values().next().value;
      if (oldest !== undefined) deletedSessionIds.delete(oldest);
    }
    evictSessionViewers(sessionId, 'session:deleted');
    // Story 66.2: the screens' leave lets the buffer go for a while — a deleted conversation's
    // goes now (also one already let go before the delete, when no screen was on it).
    if (!activeStreams.has(sessionId)) sessionBufferManager.destroy(sessionId);
  }
}

/** A deleted conversation whose record is on disk again (a backup restore) is a conversation again. */
async function deletedSessionRecordIsBack(projectSlug: string | undefined, sessionId: string): Promise<boolean> {
  if (!projectSlug) return false;
  try {
    return sessionService.sessionFileExists(projectSlug, sessionId)
      || (await sessionService.listFilelessSessionIds(projectSlug, { includeEmpty: true })).has(sessionId);
  } catch {
    return false;
  }
}

function evictSessionViewers(
  sessionId: string,
  event: 'session:kicked' | 'session:deleted',
  exceptSocketId?: string,
): number {
  const room = io?.sockets.adapter.rooms.get(`session:${sessionId}`);
  if (!room || room.size === 0) return 0;
  let kicked = 0;
  for (const socketId of [...room]) {
    if (exceptSocketId && socketId === exceptSocketId) continue;
    const target = io.sockets.sockets.get(socketId);
    if (!target) continue;
    target.emit(event, { sessionId });
    detachSocketFromSession(target, sessionId);
    // Out of the room is not enough: a hung client's screen report would keep it
    // "viewing" the conversation, so its turn ends raised no unread mark or notice.
    viewerPresence.removeFromSession(socketId, sessionId);
    kicked++;
  }
  // As on disconnect: a notice parked while the kicked socket counted as viewing is owed now.
  if (kicked > 0) rejudgeParkedNotices();
  return kicked;
}

/**
 * Kick the viewers of every session in a project (session-list toolbar bulk
 * action). Returns the total number of sockets kicked.
 */
export function kickAllSessionViewers(projectSlug: string, exceptSocketId?: string): number {
  let kicked = 0;
  for (const sessionId of getJoinedSessionIdsByProject(projectSlug)) {
    kicked += kickSessionViewers(sessionId, exceptSocketId);
  }
  return kicked;
}

/**
 * Broadcast the unread-cleared state for sessions the mark-all-read action just
 * emptied, then refresh the project card's unread count. Called from the REST
 * path, where the sidecar write has already landed.
 */
export function broadcastSessionsRead(projectSlug: string, sessionIds: string[]): void {
  if (sessionIds.length === 0) return;
  for (const sessionId of sessionIds) {
    io.to(`project:${projectSlug}`).emit('session:unread-change', { sessionId, unread: false, projectSlug });
  }
  triggerDashboardStatusChange(projectSlug);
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
    // CORS never applies to WebSocket handshakes, and the Lax session cookie
    // rides them from any same-site page (another localhost port) — the
    // handshake's Origin must be Hammoc's own (middleware/originGuard.ts).
    allowRequest: allowSocketRequest,
  });

  // A password change (in this process, or by `--reset-password` noticed on
  // the next request) invalidates every session issued before it. New
  // handshakes are refused by the session middleware; connections those
  // sessions already opened are dropped here — otherwise a stolen cookie's
  // socket would keep chatting until the server restarts. The listener reads
  // the CURRENT `io`, so re-initialization (tests) re-subscribes in place.
  unsubscribeSecretVersion?.();
  unsubscribeSecretVersion = onSecretVersionChange(() => {
    log.info('Login secret changed — disconnecting every WebSocket client to require re-authentication');
    io.disconnectSockets(true);
  });

  // RU-06.1 v2 #20: a login capture deferred for want of an owner verdict settles later — every
  // tab hears how (a setter on the service: re-initialization replaces it in place). A save that
  // made the account active is also an identity change, announced like the one the login itself
  // made; one another path had already stored (no longer the live login) is not (verify5 new-2).
  accountStorageService.onDeferredCaptureSettled((outcome) => {
    if (outcome.saved && outcome.active) {
      io.emit('account:switched', { key: outcome.key, email: outcome.account.email, tier: storedAccountPlan(outcome.account) });
    }
    io.emit('account:capture-settled', outcome.saved ? { saved: true } : { saved: false, reason: outcome.reason });
  });

  // RU-01.1.2 v2 #2: a canonical replaced outside a turn end reaches its viewers
  // (a setter — re-initialization replaces it in place).
  sessionBufferManager.setCanonicalReplacedListener(pushReplacedCanonical);

  // Story 53.2: wire the ownership-state surface exactly once per process —
  // the listener reads the CURRENT `io` at emit time, so re-initialization
  // (tests) must not stack duplicate subscriptions on the shared ledger.
  if (!ownershipSurfaceWired) {
    ownershipSurfaceWired = true;
    // Task 2.1: ledger changes → project-room broadcast (the
    // session:stream-change / session:question-change idiom). Owner payload
    // rides the display-name resolution ladder; release = owner:null.
    sharedSessionOwnershipLedger.subscribe(({ sessionId, projectSlug, owner }) => {
      if (owner) pinRunnerTails(sessionId, owner.instanceId);
      io.to(`project:${projectSlug}`).emit('session:ownership-change', {
        sessionId,
        projectSlug,
        owner: owner ? resolveOwnerSurface({ ...owner, projectSlug }) : null,
      });
      // SR-B #2 (verify round): chain items addressed to a runner-held session
      // wait out the hold — the drain parks them on the ownership denial with
      // NO timer. This release subscription is wake signal ONE (no stream
      // alive at release); when the release happens during the runner's own
      // turn, the stream guard below is false and finalizeStream's re-arm
      // (wake signal TWO) takes over at that stream's end.
      if (owner === null && !activeStreams.has(sessionId)) {
        const parked = chainState.get(sessionId);
        if (parked?.some((item) => item.status === 'pending')) {
          scheduleChainDrain(sessionId, 'en');
        }
      }
    });
    // Task 3.3 (SM Decision 6): instance lifecycle transitions pass through the
    // checkpoint persistence chokepoint — ride the existing debounced
    // dashboard trigger so the project-card runner axis stays live.
    // Story 54.3 (SM Decision 4): the hub's list broadcast rides the same
    // chokepoint; the hub also fires it for the list changes that do not pass
    // it (creation, deletion, restore-failure lock release, an accepted pause).
    setRunnerInstancesChangeEmitter((projectSlug) => {
      io.to(`project:${projectSlug}`).emit('runner:instances-change', { projectSlug });
      // Story 63.2: a deleted run leaves the Hami news, and every change reaches
      // Hami's runs list — both re-read on the summary.
      notifyRepresentativeSummaryChanged();
    });
    // Story 64.2: a conversation's confirmation cards changed — its room gets them (no
    // source code: a screen reads that over REST), and the decisions list follows.
    humanConfirmationLedger.setChangeListener((sessionId) => {
      io.to(`session:${sessionId}`).emit('confirmation:cards', humanConfirmationLedger.listForSession(sessionId));
      notifyDecisionsChanged();
    });
    // Story 64.2 (SM decision 6): a person resumed the run on its screen (or the hold's causes
    // went) — its open resume cards are already handled (Story 64.3: bar those with a ceiling
    // reason when only the causes went — the run is still stopped).
    setRunnerInterjectionReleaseListener((projectSlug, instanceId, by) => {
      humanConfirmationLedger.interjectionReleased({ projectSlug, instanceId }, by);
    });
    setRunnerInstanceProgressEmitter((projectSlug, instanceId) => {
      io.to(`project:${projectSlug}`).emit('runner:instance-progress', { projectSlug, instanceId });
    });
    // Disk-space monitor (2026-10-11): a disk is machine-wide — every socket.
    setDiskSpaceChangeEmitter((status) => {
      io.emit('disk:space-change', status);
    });
    // Story 59.3 / 63.1: "is someone watching" for the interjection notice —
    // screens reporting that they view the conversation (independent of the
    // runner's turn stream, which may be gone by then).
    setRunnerSessionViewerCounter((sessionId) => viewerPresence.countViewing(sessionId));
    setRunnerSessionActivityReader((projectSlug, sessionId) => {
      const stream = activeStreams.get(sessionId);
      const slug = stream?.projectSlug ?? sessionProjectMap.get(sessionId);
      if (!stream || !slug || projectSlugKey(slug) !== projectSlugKey(projectSlug)) return undefined;
      const running = stream.status === 'running';
      return {
        isStreaming: running,
        runnerTurn: running && stream.runnerTurn === true,
        isWaiting: running && stream.pendingPermissions.size > 0,
        hasPendingQuestion: running && sessionHasPendingQuestion(sessionId),
        firstPrompt: stream.firstPrompt,
        provider: stream.provider ?? 'claude',
      };
    });
    // Story 55.1: the runner watch report rides the SAME chain primitive the
    // 46.2 session watches use (bypassCap — server-generated, one per watch);
    // registered here because services never import the socket layer (the
    // setRunnerInstancesChangeEmitter precedent).
    runnerWatchService.setChainPusher((sessionId, note, workingDirectory, registrantMode, personOrigin, registrantCodexCap) => {
      // SR-B #1: the report turn must run under the REGISTRANT's envelope,
      // not the project default the drain falls back to when the resident
      // engine is gone (idle eviction 15 min < watch TTL 30 min — the
      // common case). The mode was captured at registration; clamp it once
      // more against the session's live mode when one exists (the schedule
      // fire-time rule: narrowing only, never widening).
      let permissionMode = registrantMode;
      if (permissionMode !== undefined) {
        const live = getSessionPermissionMode(sessionId);
        if (live !== undefined) {
          const clamp = clampPermissionMode(live, permissionMode);
          permissionMode = clamp.ok ? clamp.mode : live;
        }
      }
      // RU-05.2 v2 #1: the Codex axis of the same envelope — a report drained
      // into a Codex conversation runs no wider than the registrant's
      // approval x sandbox (the chain push's codexPolicyCap valve), narrowed
      // once more by the conversation's live ceiling when one is readable.
      let codexPolicyCap = registrantCodexCap;
      if (codexPolicyCap !== undefined) {
        const live = getSessionCeiling(sessionId);
        if (live.provider !== 'unknown') codexPolicyCap = clampCodexPolicy(codexPolicyCap, live.codex);
      }
      const res = pushChainItems(sessionId, [note], {
        workingDirectory,
        bypassCap: true,
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        ...(codexPolicyCap !== undefined ? { codexPolicyCap } : {}),
        // Story 59.4 (AC7): a report a person's turn did not register is
        // this conversation's AI's input — if a run holds the conversation by
        // the drain, it is recorded as an interjection like any other.
        ...(personOrigin
          ? { personOrigin: true }
          : { interjectionSource: { by: 'agent' as const, via: 'queued' as const, callerSessionId: sessionId } }),
      });
      return res.ok ? { ok: true } : { ok: false, failure: res.kind };
    });
    setCheckpointStateNotifier((projectSlug) => {
      triggerDashboardStatusChange(projectSlug);
      scriptRunnerHub.onInstanceStateChange(projectSlug);
      // Story 55.1: instance-watch evaluation rides the same chokepoint
      // (zero watches for the project = zero cost).
      runnerWatchService.evaluateProject(projectSlug);
      // Story 55.4: error-pause transition scan for limit auto-resume
      // (per-instance aggregation — never throws).
      runnerLimitResumeObserver.evaluateProject(projectSlug);
    });
  }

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

  // Story 46.2: start the watch-TTL sweep (see the timer's declaration note).
  if (!watchSweepTimer) {
    watchSweepTimer = setInterval(() => {
      // Story 55.1: the runner-instance watch TTL sweep (the 46.2 timer's
      // surviving tenant — the session-watch leg retired in 55.5).
      try {
        runnerWatchService.sweepExpired();
      } catch (err) {
        log.error('[RUNNER-WAIT] TTL sweep tick failed:', err);
      }
    }, 30_000);
    watchSweepTimer.unref();
  }

  // An open-file watcher lives exactly as long as some socket is in its room.
  // socket.io emits leave-room once per (socket, room) membership removed — for
  // an explicit `file:unwatch` and for every room of a dropped socket alike — so
  // the release hangs off the adapter and the ref count always equals membership.
  io.of('/').adapter.on('leave-room', (room: string) => {
    if (room.startsWith(FILE_WATCH_ROOM_PREFIX)) fileWatcherService.releaseFileWatcher(room);
  });

  // Session middleware for WebSocket (Story 2.5 - Task 4)
  const sessionMiddleware = await createSessionMiddleware();

  // Parse session from cookie for Socket.io connections.
  // cookie-session + on-headers expect a response-like object; a real
  // ServerResponse would try to send headers over the upgraded WebSocket.
  io.use((socket, next) => {
    // A stand-in response: cookie-session + on-headers only touch these three methods.
    const res = { getHeader() {}, setHeader() {}, writeHead() {} } as unknown as ExpressResponse;
    sessionMiddleware(socket.request as ExpressRequest, res, next as NextFunction);
  });

  // Authentication middleware (Story 2.5 - Task 4). The session middleware
  // above already dropped sessions issued before the latest password change,
  // so this is the same judgment REST requests get.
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
    // Story 66.3: every handler registered below is timed to its ack (or its end) and leaves a
    // `slow-request:` line past 300 ms — the few that wait on purpose excepted (UNTIMED_SOCKET_EVENTS).
    timeSocketEvents(socket as unknown as Parameters<typeof timeSocketEvents>[0]);

    // Set default language synchronously; resolved asynchronously below.
    // Handlers read socket.data.language at invocation time (not capture time).
    socket.data.language = 'en';
    // Story 57.2: turn-end diff capability is a property of the client build, so
    // it is declared once per connection (handshake auth), not per session join.
    socket.data.messagesDiff = socket.handshake?.auth?.[MESSAGES_DIFF_AUTH_KEY] === 1;
    // Story 57.3: same for windowed history - an undeclared (older) client keeps
    // getting whole histories, since it cannot ask for the part before a window.
    socket.data.historyWindow = socket.handshake?.auth?.[HISTORY_WINDOW_AUTH_KEY] === 1;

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

    // Story 66.1: the screen-resume round-trip check — an answer is all it asks for. Its
    // arrival proves the link carries both ways and that everything sent before it arrived.
    socket.on('connection:probe', (ack) => {
      if (typeof ack === 'function') ack();
    });

    // Story 66.1: one screen resume's outcome — one INFO line per resume (production too),
    // grep-able by its `resume:` head. A malformed report is dropped with one warn line.
    socket.on('connection:resume-report', (report) => {
      const line = formatResumeReport(report, socket.handshake?.headers?.['user-agent']);
      if (line) log.info(line);
      else log.warn('resume: malformed report dropped');
    });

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
        // BS-18 AC13b: the ledger drift check rides this tick rather than a timer of its own.
        // Fire-and-forget — the tick is synchronous and the helper swallows its own failures.
        () => { void runAccountDriftTick(); },
      );
      // Codex usage pass-through broadcast (Story 44.5): per-turn
      // account/rateLimits/updated → all tabs. Deliberately NO connect-time
      // cache emit mirror of the Claude path above — Claude's cache is kept
      // live by the 2-minute poller; Codex has no refresher, so a replayed
      // snapshot could be unboundedly stale (live-only principle).
      codexCliService.setRateLimitsBroadcast((snapshot) => {
        io.emit('codexRateLimit:update', snapshot);
      });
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
    const onChatSend = async (data: Parameters<ClientToServerEvents['chat:send']>[0]) => {
      const lang = socket.data.language || 'en';
      const t = i18next.getFixedT(lang);
      // A conversation id is the engine's UUID — an unborn one too (the client mints it).
      // Any other shape (a typed `/session/new` address) would reach the engine as a
      // creation option and end in its raw error (RU-03.2.1 v2 verify10 #20).
      if (data.sessionId && !UUID_RE.test(data.sessionId)) {
        socket.emit('error', {
          code: ERROR_CODES.VALIDATION_ERROR,
          message: t('project.validation.invalidSessionId'),
          restoreContent: data.content,
          restoreSource: 'send',
        });
        // Every refusal that hands the text back here also tells the boxes that took back a
        // writer-lock card's resend of it (RU-01.2.1 v2 verify40 신규-A).
        noteResendRefused(data, socket);
        return;
      }
      // ISSUE-161: a person's send is free on a runner-owned session — the
      // runner's turns and theirs take turns (a send during a runner turn is
      // queued by the client). One exception stays: editing a message into a
      // new branch, which would make that branch the conversation's latest and
      // cut the runner off from its own earlier turns.
      if (data.sessionId && data.resumeSessionAt && !data.forkSession && sharedSessionOwnershipLedger.isOwned(data.sessionId)) {
        socket.emit('error', {
          code: ERROR_CODES.CHAT_ERROR,
          message: t('ws.error.runnerSessionEditBranch', { owner: sessionOwnerLabel(data.sessionId) }),
          // Nothing reached the conversation: the text goes back (RU-01.2.1 v2 verify2 #34).
          restoreContent: data.content,
          restoreSource: 'send',
        });
        noteResendRefused(data, socket);
        return;
      }
      // ISSUE-161: the runner's turn is over but its answer is still being
      // collected — wait that out (seconds) rather than starting a turn the
      // runner would read as its result. Counted, so the runner's next turn
      // yields to this send. Story 59.2: in a conversation a run holds the
      // send is recorded as an interjection HERE — hold or no hold (a step
      // whose answer a pause left undelivered has no hold, and must still be
      // withdrawn) — and the hold is checked again after the record. No await
      // follows the last check before the stream registration below, so
      // nothing can slip in between. A fork send is no interjection: its
      // message lands in the new forked conversation, not the held one.
      const recordSend = !!data.sessionId && !data.forkSession && sharedSessionOwnershipLedger.isOwned(data.sessionId);
      if (data.sessionId && (runnerTurnHolds.has(data.sessionId) || recordSend)) {
        const waitingId = data.sessionId;
        let recordPending = recordSend;
        let recordFailed = false;
        userSendsWaiting.set(waitingId, (userSendsWaiting.get(waitingId) ?? 0) + 1);
        try {
          for (;;) {
            if (recordPending) {
              recordPending = false;
              if (!(await recordPersonInterjection(waitingId, `send-${randomUUID()}`, 'queued'))) {
                recordFailed = true;
                break;
              }
            }
            if (!runnerTurnHolds.has(waitingId)) break;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        } finally {
          const left = (userSendsWaiting.get(waitingId) ?? 1) - 1;
          if (left > 0) userSendsWaiting.set(waitingId, left);
          else userSendsWaiting.delete(waitingId);
        }
        if (recordFailed) {
          socket.emit('error', {
            code: ERROR_CODES.INTERJECTION_UNRECORDED,
            message: t('ws.error.interjectionUnrecorded'),
            restoreContent: data.content,
            restoreSource: 'send',
          });
          noteResendRefused(data, socket);
          return;
        }
      }
      const abortController = new AbortController();
      // A fork runs under its OWN provisional key until the engine names the forked
      // conversation (the MCP spawn-fork's `mcp-spawn-*` shape). Keyed by the parent
      // id it took the parent's place: the fork-point history overwrote the parent's
      // buffer, every tab viewing the parent joined the fork's stream and was moved
      // into the fork's room by the rekey (RU-01.2.1 v2 #13), and the snippet tail
      // was queued on the parent (#2). The engine still resumes the parent — that id
      // rides `data.sessionId`.
      const streamKey = data.forkSession
        ? `pending-fork-${randomUUID()}`
        : data.sessionId || `pending-${socket.id}`;

      // A send racing a RUNNING stream is rejected, not honored (2026-09-13
      // incident). The client locks direct sends while it believes a turn is
      // live, so a send that reaches this branch proves the SENDER's state is
      // stale — most often a connection flap made it mark a live turn as ended.
      // The old behavior here (abort + evict, "another-client" replacement)
      // made that stale state fatal: the stream may be parked in a Stop-hook
      // hold with background agents alive inside the resident engine, and the
      // silent replacement killed them. Instead: tell the sender, then resync
      // it with the exact payloads session:join emits for a live stream, so
      // its UI snaps back to the running turn (input lock, stop button,
      // background-waiting card). Order matters — the client's 'error' handler
      // tears down streaming state, so the error must go out BEFORE the
      // status/replay that rebuilds it. Killing the turn stays available
      // through the explicit stop path only.
      // EXCEPTION — an already-stopping stream still honors the send: after the
      // user pressed stop (`userInterrupted`), or a timeout/abort already fired,
      // a stuck turn can sit in 'running' until the stop-reach deadline promotes
      // it, and re-sending right after a stop is ordinary user behavior (the
      // stopReach identity-guard test locks this path). The user explicitly
      // chose to kill that turn, so the replacement below is the recovery
      // hatch, not a stale-state accident.
      const existingStream = activeStreams.get(streamKey);
      const existingStopping = !!existingStream
        && (existingStream.userInterrupted || existingStream.timedOut || existingStream.abortController.signal.aborted);
      if (existingStream && existingStream.status === 'running' && !existingStopping) {
        log.warn(`chat:send rejected — turn still running on ${streamKey} (stale client state), resyncing socket ${socket.id}`);
        socket.emit('error', {
          code: ERROR_CODES.TURN_IN_PROGRESS,
          message: t('ws.error.turnInProgress'),
          // Nothing reached the conversation: the text goes back (RU-01.2.1 v2 verify2 #34).
          restoreContent: data.content,
          restoreSource: 'send',
        });
        noteResendRefused(data, socket);
        socket.join(`session:${streamKey}`);
        socketToSession.set(socket.id, streamKey);
        const liveBuf = sessionBufferManager.get(streamKey);
        if (liveBuf && liveBuf.messages.length > 0) {
          emitBufferHistory(socket, { sessionId: streamKey, messages: liveBuf.messages, ...(existingStream.provider ? { provider: existingStream.provider } : {}), ...(existingStream.codexSettings ? { codexSettings: existingStream.codexSettings } : {}) });
        }
        socket.emit('stream:status', { active: true, sessionId: streamKey, permissionMode: claudePermissionModeOf(existingStream), ...(existingStream.provider ? { provider: existingStream.provider } : {}), ...(existingStream.codexSettings ? { codexSettings: existingStream.codexSettings } : {}), runnerTurn: existingStream.runnerTurn === true });
        socket.emit('stream:buffer-replay', { sessionId: streamKey, events: [...existingStream.buffer], turnOpen: existingStream.status === 'running', engineMode: existingStream.engineMode, ...(existingStream.provider ? { provider: existingStream.provider } : {}), ...(existingStream.codexSettings ? { codexSettings: existingStream.codexSettings } : {}) });
        existingStream.sockets.add(socket);
        return;
      }
      if (existingStream && existingStream.status === 'running' && existingStopping) {
        // The stopping-stream replacement (the pre-guard behavior, now reachable
        // only behind an explicit stop/timeout): abort the remnant and notify watchers.
        // RU-08 v2 verify43 #43 · #44: the replaced turn never reaches its turn end (its
        // finally sees the replacement and skips it), so a person's stop is kept here —
        // classified before the 'another-client' abort below, and not awaited: nothing
        // may come between this check and the replacement's registration. The store runs
        // the session's operations in order, so the new turn's reload reads it.
        if (isPersonStop(existingStream)) void rememberStoppedTurn(streamKey, existingStream);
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
        chainWaitingAtStart: waitingChainItems(streamKey),
        resumeSessionAt: data.resumeSessionAt,
        expectedBranchTotal: data.expectedBranchTotal,
        isFork: !!data.forkSession,
        ...(data.forkSession && data.sessionId ? { forkParentId: data.sessionId } : {}),
        // Captured up front so a file-less waiting session (esp. the CLI boot window)
        // can be listed for its project with a real preview even if the client has
        // already left the session view (joinedIds would no longer include it).
        projectSlug: data.workingDirectory
          ? sessionService.encodeProjectPath(data.workingDirectory)
          : undefined,
        firstPrompt: listedPromptOf(data.content, data.images) || undefined,
        personTurn: true,
        resendPayload: data,
        senderSocket: socket,
      };
      // Story 60.4: a replaced (stopping) stream's parked cards leave the pending list.
      if (activeStreams.get(streamKey)?.pendingPermissions.size) notifyDecisionsChanged();
      activeStreams.set(streamKey, stream);
      // Story 53.1: register the turn on the ownership ledger (no-op while the
      // key is provisional — the rekey seam registers the confirmed id).
      noteStreamTurn(stream);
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

      // Story 46.1: hoisted so the finally can classify this turn's outcome
      // (same let-shape as the spawn runPromise) — value and order unchanged.
      let sendSuccess = false;
      try {
        sendSuccess = await handleChatSend(stream, data, abortController, lang);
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
        // Story 47.2 (AC3): the same intent has to survive INSIDE the wait too — the gate
        // above is evaluated once, so a stop pressed after the hold began used to run out
        // the full 30 minute cap. `keepRunning` is the poller's existing per-iteration
        // hook (headless executors have always passed one); the browser path just never did.
        const bgTracker = stream.backgroundTracker;
        if (shouldWaitForBackgroundTasks(!!stream.userInterrupted, !!bgTracker?.isWaiting)) {
          const bgSlug = sessionProjectMap.get(stream.sessionId) ?? null;
          await waitForBackgroundTasks(bgTracker!, stream.sessionId, bgSlug, abortController.signal, stream.streamCallbacks,
            () => shouldContinueBackgroundWait(!!stream.userInterrupted, !!stream.timedOut),
            () => stream.pendingPermissions.size > 0,
            stream.backgroundWatchdogMs);
        }
      } catch (err) {
        // A throw escaping handleChatSend: its awaits before the engine send (engine
        // mode / provider reads, the attachment store — ENOSPC …) sit outside its own
        // error handling. The queue drain and the spawn leg catch the same throw as a
        // failed turn; this path had no catch, so the turn ended with no error card,
        // the unsent message vanished at the turn-end reload and the rejection went
        // unhandled (RU-01.2.1 v2 #9). Reported like the engine's own onError.
        log.error(`chat:send: handleChatSend threw for ${stream.sessionId}:`, err);
        const sdkError = parseSDKError(err, lang);
        createStreamEmit(stream)('error', { code: ERROR_CODES.CHAT_ERROR, message: sdkError.message });
        // Past handleChatSend's own end: nothing routes this failure, so it is sent now.
        noticeTurnError(stream, sdkError.message, undefined, true);
      } finally {
        stream.status = 'completed';
        settleStreamTurn(stream); // Story 53.1: turn over — release the ledger observation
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
          await completeBufferAndBroadcast(endedSessionId, sendEndSlug, stream, lang);

          // Story 46.1: this stream's turn IS over (its flush just completed),
          // so record the outcome here — before the replacement re-check. If a
          // replacement took over, its own turn end re-records; the settled
          // gate (isSessionStreaming) blocks early consumers meanwhile.
          recordTurnEnd(stream, sendSuccess, abortController.signal, sendEndSlug);

          // Re-check after async operation — a new chat:send may have replaced
          // this stream during JSONL polling, taking over activeStreams/socketToSession.
          // Cleaning up or emitting inactive would corrupt the replacement stream.
          if (activeStreams.get(endedSessionId) !== stream && activeStreams.has(endedSessionId)) {
            log.info(`chat:send finally: stream replaced after completeBufferAndBroadcast for ${endedSessionId}, skipping cleanup`);
          } else {

          cleanupStream(endedSessionId, stream);
          emitStreamChange(endedSessionId, false, sendEndSlug, stream.startedAt);
          // Persist per-session permission mode before cleanup.
          // Story 41.3: skip for codex — permission mode is a Claude axis; the codex
          // engine stores it inert (Codex's axes are sandbox × approval policy, 41.4).
          const sendFinalMode = turnEndPermissionModeToPersist(stream);
          if (sendFinalMode) await persistSessionPermissionMode(endedSessionId, sendFinalMode, undefined, 'send-turn-end');

          // Story 20.1: Trigger dashboard status change on stream end
          const endProjectSlug = sessionProjectMap.get(endedSessionId);
          if (endProjectSlug) {
            // Update sessions-index.json so future list queries hit cache.
            // Story 41.3: route by provider — the codex record updates from
            // server-known data (there is no Claude JSONL to parse) and caches
            // the located rollout path; the Claude path is untouched.
            if (stream.provider === 'codex') {
              const endSessionService = new SessionService();
              endSessionService
                .getCodexRolloutPath(endProjectSlug, endedSessionId)
                // Locate failure ≠ skip the record update (RU-14 verify 신규-1).
                .catch(() => null)
                .then((rolloutPath) =>
                  endSessionService.updateCodexSessionTurnEnd(endProjectSlug, endedSessionId,
                    rolloutPath ? { codexRolloutPath: rolloutPath } : undefined)
                )
                .catch((err) => {
                  log.warn(`Failed to update codex session record: project=${endProjectSlug} session=${endedSessionId}`, err);
                });
            } else {
              new SessionService().updateSessionIndex(endProjectSlug, endedSessionId).catch((err) => {
                log.warn(`Failed to update session index: project=${endProjectSlug} session=${endedSessionId}`, err);
              });
            }
            triggerDashboardStatusChange(endProjectSlug);
            // A stream opened during the permission-mode write above (a follow-up card raised
            // again, a new send) owns the project link now — leave it (SR-A v2 verify6 신규-B).
            if (!activeStreams.has(endedSessionId)) sessionProjectMap.delete(endedSessionId);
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
    };
    socket.on('chat:send', onChatSend);

    // RU-08 v2 #19: the writer-lock card's quit-and-resend. Ends only the process
    // the person confirmed (nothing when another one holds the lock now), and once
    // the lock is free sends the refused message again through chat:send itself —
    // every guard of a person's send applies to it as to the first try.
    socket.on('codex:writer-lock:retry', async (req, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      const sessionId = typeof req?.sessionId === 'string' ? req.sessionId : '';
      const pid = typeof req?.pid === 'number' && Number.isInteger(req.pid) && req.pid > 0 ? req.pid : NaN;
      if (!sessionId || Number.isNaN(pid)) {
        reply({ ok: false, reason: 'expired' });
        return;
      }
      const result = await codexWriterLockService.retry(sessionId, pid);
      if (!result.ok) {
        // verify38 #41: what the server just learned about the holder goes into the saved card too.
        if ((result.reason === 'changed' || result.reason === 'reacquired') && result.holder) {
          await rewriteSavedWriterLockCard(sessionId, result.holder, result.reason === 'reacquired', i18next.getFixedT(socket.data.language || 'en'));
        }
        reply(result);
        return;
      }
      reply({ ok: true });
      const payload = result.payload as Parameters<ClientToServerEvents['chat:send']>[0];
      // RU-01.2.1 v2 verify39 #52: the refusal put this text back in an input box — the
      // sender's, and through its saved draft any box that opened the conversation since
      // (a reload, another screen, another device). It is on its way again, so every
      // viewer is told what went, before a refusal of the resend can hand it back; each
      // box takes back the copy it holds unchanged.
      // verify40: what went is kept with the conversation (session:join hands it on), for a
      // tab that was on another screen or offline just now; a refusal of the resend marks
      // it back and tells the boxes that took it back (noteResendRefused).
      const resend = codexWriterLockService.noteResent(sessionId, typeof payload?.content === 'string' ? payload.content : '');
      resendOfPayload.set(payload, resend);
      io?.to(`session:${sessionId}`).emit('codex:writer-lock:resent', resend);
      // verify41: the copy also sits in the conversation's saved draft, which outlives both
      // the boxes open now and the kept resend — a box opened later without this tab's copy
      // is filled from it. Taken out the way a box takes its copy back, before the send: a
      // refusal of the resend saves the text back as the draft after this, not under it
      // (and puts back what was taken here — noteResendRefused).
      if (resend.content && typeof payload?.workingDirectory === 'string' && payload.workingDirectory) {
        const projectSlug = sessionService.encodeProjectPath(payload.workingDirectory);
        const change = await projectService
          .takeResentFromDraftBySlug(projectSlug, sessionId, resend.content)
          .catch((err) => {
            log.warn(`[writer-lock] could not take the resent text out of the saved draft: session=${sessionId} error=${err instanceof Error ? err.message : String(err)}`);
            return null;
          });
        if (change) draftTakenByResend.set(resend, { projectSlug, change });
      }
      await onChatSend(payload);
    });

    // Mid-turn steering — inject a user message into the RUNNING turn instead of
    // starting a new one (the chat:send TURN_IN_PROGRESS guard stays intact for
    // stale clients; this event is the deliberate opt-in). The engine folds the
    // message in at its next generation boundary (SDK prompt-queue push / Codex
    // turn/steer). On ANY miss — no live stream, a stopping stream, an engine
    // without steer, or an engine-level rejection — the client is told via
    // steer:unavailable and re-routes the SAME text through its next-turn
    // fallback (chain), so the message is never dropped and never doubles.
    socket.on('chat:steer', async (data: { sessionId?: string; content?: string; steerId?: string }) => {
      const sessionId = data?.sessionId;
      const content = typeof data?.content === 'string' ? data.content.trim() : '';
      const clientSteerId = typeof data?.steerId === 'string' ? data.steerId : undefined;
      const unavailable = (reason: string) => {
        socket.emit('steer:unavailable', { sessionId: sessionId ?? '', reason, ...(clientSteerId ? { steerId: clientSteerId } : {}) });
      };
      if (!sessionId || !content) { unavailable('invalid'); return; }
      const steered = await steerSessionTurn(sessionId, content, { steerId: clientSteerId });
      if (!steered.ok) unavailable(steered.reason);
    });

    // Handle permission:respond event — route to ActiveStream (normal chat and headless turns)
    socket.on('permission:respond', (data) => {
      const sessionId = socketToSession.get(socket.id);
      if (!sessionId) return;
      // ISSUE-161: whoever's turn raised it — the runner's or a person's on a
      // runner-owned session — a request parked on the session's live stream
      // takes its answer; anything else is already settled (below).
      const stream = activeStreams.get(sessionId);
      if (!stream) return;
      resolvePendingInteraction(stream, data, socket);
    });

    // Story 60.4: decision gathering — the decisions room gets the whole
    // pending list on join and on every change (notifyDecisionsChanged).
    socket.on('decisions:subscribe', () => {
      socket.join('decisions');
      socket.emit('decisions:list', buildDecisionList(listPendingInteractions()));
    });
    socket.on('decisions:unsubscribe', () => {
      socket.leave('decisions');
    });
    // Story 60.4: an answer aimed at a NAMED conversation's card — the same
    // resolution as permission:respond, minus the session-room targeting.
    // Only a person's screen sends this; no model tool reaches it.
    // RU-03.2.2 v2 #1·#2: the acknowledgement tells the screen once the answer was
    // handled and whether the card still waits — its local "answered" state lives
    // until then, so a lost packet or a re-asked card never locks the card.
    // RU-03.2.2 v2 verify7 신규-A: it also says whether THIS answer was taken — a card
    // closed by someone else first, or with its turn, drops the answer, and only the
    // acknowledgement reaches every screen that answers (the decisions list included).
    socket.on('decisions:respond', (data, ack) => {
      const reply = (open: boolean, taken: boolean) => { if (typeof ack === 'function') ack({ open, taken }); };
      if (
        !data || typeof data !== 'object'
        || typeof data.sessionId !== 'string' || typeof data.requestId !== 'string'
        || typeof data.approved !== 'boolean'
        || (data.interactionType !== 'permission' && data.interactionType !== 'question' && data.interactionType !== 'confirmation')
      ) {
        log.warn(`[DECISION] respond ignored — malformed payload from socket ${socket.id}`);
        reply(true, false);
        return;
      }
      log.info(`[DECISION] respond session=${data.sessionId} request=${data.requestId} approved=${data.approved}`);
      // Story 64.2: a human confirmation card — the ledger checks the card is open and
      // belongs to that conversation, then runs the action (the conversation's own card
      // and the decisions list answer through here alike).
      if (data.interactionType === 'confirmation') {
        // Story 64.3: a run-level card's picked level rides `response` (the engine run-level card's shape).
        let taken = false;
        void humanConfirmationLedger
          .settle(data.requestId, data.sessionId, data.approved, data.response)
          .then((result) => {
            taken = result.ok;
            if (!result.ok) socket.emit('permission:already-resolved', { requestId: data.requestId });
          })
          .catch((err) => log.error(`[DECISION] confirmation ${data.requestId} failed: ${err instanceof Error ? err.message : String(err)}`))
          .finally(() => reply(humanConfirmationLedger.get(data.requestId)?.status === 'open', taken));
        return;
      }
      const stream = activeStreams.get(data.sessionId);
      if (!stream) {
        socket.emit('permission:already-resolved', { requestId: data.requestId });
        reply(false, false);
        return;
      }
      // Answered here or already resolved by another viewer: either way the card is closed.
      reply(false, resolvePendingInteraction(stream, data, socket));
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
      // Story 47.2 (AC5): this handler used to log nothing at all, so a Stop that did
      // NOTHING (no session bound to the socket, no stream, or a stream that already left
      // 'running') was indistinguishable in forensics from a Stop that was never pressed.
      // Every early return is logged for that reason.
      if (!sessionId) {
        log.info(`[STOP] chat:abort ignored: socket=${socket.id} has no bound session`);
        return;
      }
      const stream = activeStreams.get(sessionId);
      log.info(`[STOP] chat:abort received: session=${sessionId}, hasStream=${!!stream}, status=${stream?.status ?? 'none'}, engineMode=${stream?.engineMode ?? 'none'}, provider=${stream?.provider ?? 'claude'}, socket=${socket.id}`);
      if (stopSessionTurn(sessionId).hadRunningStream && stream) stream.stopRequestedBy ??= socket.id; // RU-08 v2 #47
    });

    // Handle permission:mode-change — update SDK permission mode and broadcast to viewers
    socket.on('permission:mode-change', async (data) => {
      const sessionId = socketToSession.get(socket.id) || socketSessionRoom.get(socket.id);
      if (!sessionId) return;

      const { mode, projectSlug, origin, cycleStep } = data;
      const stream = activeStreams.get(sessionId);
      log.info(`[PERM-TRACE] client-mode-change received: session=${sessionId}, requested=${mode}, origin=${origin ?? 'unknown'}${cycleStep ? ' (cycle step)' : ''}, streamRunning=${stream?.status === 'running'}, socket=${socket.id}`);

      // RU-01.2.1 v2 #56 (G-3 r10-5): a cycle step that widens (or enters / leaves Plan) may be
      // a mode the person is only passing through — it settles first and lands only if it is
      // still the latest change. A narrowing step and every non-cycle change land at once.
      let settledCycleStep: symbol | undefined;
      if (cycleStep === true && !cycleStepLandsNow(sessionId, mode)) {
        settledCycleStep = Symbol('cycle-step');
        settlingCycleSteps.set(sessionId, settledCycleStep);
        await new Promise((resolve) => setTimeout(resolve, PERMISSION_CYCLE_SETTLE_MS));
      }

      // 1)–2) engine, chain items, runner watches, per-session memory.
      const applied = await applySessionPermissionMode(sessionId, mode, {
        projectSlug,
        reason: `client-mode-change:${origin ?? 'unknown'}`,
        settledCycleStep,
      });
      if (!applied.ok) {
        // A later change superseded this settling step — it was a passing value (#56).
        log.info(`[PERM-TRACE] cycle step "${mode}" passed over for session ${sessionId}`);
        return;
      }
      const effectiveMode = applied.appliedMode;
      const modeDiverged = applied.diverged;

      // 3) Broadcast to every other viewer of this session, unconditionally — two
      // browsers showing different modes for the same session is never desirable.
      // (The old permissionSyncPolicy gate is gone; its per-session-restore half
      // lives on as the sessionPermissionMemory preference read at join time.)
      socket.to(`session:${sessionId}`).emit('permission:mode-change', { mode: effectiveMode, sessionId });
      // Story 37.5: originator convergence. The broadcast above excludes the sending socket
      // (socket.to), so on a fail-safe (verified ≠ requested) the SENDER's selector would stay on
      // the wrong requested value. Echo the verified mode back to the sender ONLY in that case; the
      // normal path (verified == requested) leaves the sender's optimistic value correct, so no
      // redundant self-echo is sent.
      if (modeDiverged) {
        socket.emit('permission:mode-change', { mode: effectiveMode, sessionId });
      }
      // RU-01.2.1 v2 verify36 #51: the running turn's engine refused the pick — the sender's
      // selector keeps it (the next send carries it to a fresh engine), and is told the rest
      // of this answer runs on the previous mode. Between turns nothing needs saying: the
      // next send applies it.
      if (applied.deferred?.turnRunning) {
        const t = i18next.getFixedT(socket.data.language || 'en');
        socket.emit('error', {
          code: ERROR_CODES.CHAT_ERROR,
          // #56: name the mode the answer actually finishes on — not just "the previous one".
          message: t('ws.error.permissionModeNextMessage', {
            mode: PERMISSION_MODE_CHIP_LABEL[applied.deferred.engineMode] ?? applied.deferred.engineMode,
            reason: applied.deferred.reason,
          }),
          turnUnaffected: true,
        });
      }
    });

    // Story 63.1: this socket's screen state. Starting to view a conversation
    // (shown, foreground, recent input) is the read action that clears its
    // unread mark — whatever order this and session:join arrive in.
    socket.on('presence:report', (report: unknown) => {
      if (!isPresenceReport(report)) {
        log.warn(`presence:report ignored — malformed payload from socket ${socket.id}`);
        return;
      }
      const viewed = viewerPresence.report(socket.id, report);
      rejudgeParkedNotices();
      if (!viewed || !UUID_RE.test(viewed)) return;
      const slug = report.projectSlug ?? sessionProjectMap.get(viewed);
      if (slug) void clearSessionUnread(slug, viewed, { alsoSocketId: socket.id });
    });

    // Handle session:join event — attach socket to active running stream (broadcast)
    // Also joins a persistent Socket.io room so future streams auto-include this socket.
    socket.on('session:join', async (sessionId: string, projectSlug?: string, opts?: { forceReplay?: boolean }) => {
      // Both ids end up as path segments of the transcript read below (`<projects
      // dir>/<slug>/<id>.jsonl`) — a `..` or a separator in either would read a file
      // outside the projects folder and hand its parse to this socket (RU-01.2.1 v2
      // #11). Real ids are plain tokens; anything else is refused outright.
      if (typeof sessionId !== 'string' || !PATH_SEGMENT_RE.test(sessionId)) return;
      if (projectSlug && (typeof projectSlug !== 'string' || !PATH_SEGMENT_RE.test(projectSlug))) return;
      // RU-09.1.1 v2 #90: a 1.9.0 screen still open after the upgrade joins under the project's
      // old name — the conversation is the project's under the name it goes by now.
      if (projectSlug) {
        const current = currentProjectSlug(projectSlug); // at once while known — this join and a leave after it keep their order
        projectSlug = typeof current === 'string' ? current : await current;
      }
      // RU-09.1.2 v2 verify21 신규-A (#47): a screen that missed the delete (its socket was
      // down) is answered as the deleted conversation's screens were, instead of being let
      // back into its room — unless its record is back on disk (restored from a backup).
      if (deletedSessionIds.has(sessionId)) {
        if (!(await deletedSessionRecordIsBack(projectSlug, sessionId))) {
          socket.emit('session:deleted', { sessionId });
          return;
        }
        deletedSessionIds.delete(sessionId);
      }
      // Dedup guard: if the same socket re-emits session:join for the same
      // session it's already in, skip the history / buffer-replay emissions
      // below. Room and stream.sockets membership are already correct, and
      // redundant replays on every reconnect (see ea66988 client-side change)
      // would cost extra bandwidth and trigger unnecessary client re-renders.
      // forceReplay (history watchdog retry) bypasses the dedup: the client is
      // explicitly saying "I never received the transcript" — a prior join may
      // have reached us and had its delivery suppressed mid-flight (socket flap
      // during the async history path), in which case the room is set but the
      // client has nothing. Re-delivery is idempotent client-side.
      // The same session under another project slug (the project was relocated) is a
      // new join: the screen cleared itself for the new address and waits for history
      // (SR-C v2 #15).
      const alreadyJoinedSame = socketSessionRoom.get(socket.id) === sessionId
        && (socketProjectRoom.get(socket.id) ?? '') === (projectSlug ?? '')
        && !opts?.forceReplay;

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
        sessionBufferManager.forgetSocket(prevSessionId, socket.id);
      }
      // Also leave previous session room even when no active stream existed
      // (socketToSession is only set when a stream is running)
      const prevRoomSessionId = socketSessionRoom.get(socket.id);
      if (prevRoomSessionId && prevRoomSessionId !== sessionId && prevRoomSessionId !== prevSessionId) {
        socket.leave(`session:${prevRoomSessionId}`);
        sessionBufferManager.forgetSocket(prevRoomSessionId, socket.id);
      }

      // Join persistent session room (survives beyond ActiveStream lifecycle).
      // socket.join() is idempotent — safe to call even if already joined.
      socket.join(`session:${sessionId}`);
      // RU-01.2.1 v2 verify40 #52: the conversation's kept writer-lock resend — this tab was
      // on another screen or offline when it went (or came back), and its input box may
      // still hold the copy (the box handles each resend once per tab).
      const keptResend = codexWriterLockService.lastResend(sessionId);
      if (keptResend) socket.emit('codex:writer-lock:resent', keptResend);
      // Leave previous project room if switching projects (or if new join has no projectSlug)
      const prevProjectRoom = socketProjectRoom.get(socket.id);
      if (prevProjectRoom && prevProjectRoom !== projectSlug) {
        if (!holdsProjectRoom(socket.id, prevProjectRoom)) {
          socket.leave(`project:${prevProjectRoom}`);
        }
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
        // Story 63.1: joining is not the read action — a hidden tab's reconnect
        // re-joins with nobody at it. The unread mark clears when this socket's
        // screen report says it views the conversation (presence:report).
      }

      // Notify session list viewers that this session is now connected (waiting).
      // Skip if the session is actively streaming — it's already shown as streaming.
      if (projectSlug && UUID_RE.test(sessionId) && !activeStreams.has(sessionId)) {
        socket.to(`project:${projectSlug}`).emit('session:waiting-change', { sessionId, waiting: true, projectSlug });
      }

      let stream = activeStreams.get(sessionId);

      // Story 24.1: Send current chain state on join (in-memory + persisted failures)
      void getChainSnapshot(sessionId).then((items) => {
        socket.emit('chain:update', chainUpdatePayload(sessionId, items));
      });

      // Dedup: a duplicate session:join from the already-present socket for
      // the same session doesn't need history / buffer-replay — the socket
      // already has them. Room membership and chain:update above are idempotent
      // and cheap, so we let those run.
      if (alreadyJoinedSame) {
        return;
      }

      // Settings belong to this session, including old records predating snapshots.
      const settingsSlug = projectSlug || sessionProjectMap.get(sessionId);
      let joiningEntry: import('@hammoc/shared').SessionIndexEntry | null = null;
      let joiningCodexSettings = stream?.codexSettings;
      // The entry every join reply reads its Claude pick from. A turn-end index write that
      // lands while a read is in flight releases the park it carried, so neither that read
      // nor the ledger has the pick any more: the release count is taken before each read,
      // and a release counted since makes the entry stale — re-read before a reply uses it
      // (RU-03.2.1 v2 verify6 신규-진행중모델 idle branch; verify8 running / just-ended).
      let entryRead: { slug: string; clears: number } | undefined;
      const joiningEntryStale = () => entryRead !== undefined && entryRead.clears !== sessionSelectionClearCount();
      const readJoiningEntry = async (slug: string): Promise<typeof joiningEntry> => {
        let entry = joiningEntry; // a failed read keeps the last one
        do {
          entryRead = { slug, clears: sessionSelectionClearCount() };
          entry = await sessionService.getSessionIndexEntry(slug, sessionId).catch(() => entry);
        } while (joiningEntryStale());
        return entry;
      };
      // Only once stale — entryRead is set then.
      const rereadJoiningEntry = () => readJoiningEntry(entryRead!.slug);
      const peekJoinSelection = (slug: string | undefined) => (slug ? peekSessionSelection(slug, sessionId) : undefined);
      if (settingsSlug && UUID_RE.test(sessionId) && !joiningCodexSettings) {
        try {
          joiningEntry = await readJoiningEntry(settingsSlug);
          if (joiningEntry?.provider === 'codex') {
            joiningCodexSettings = await sessionService.getCodexSessionSettings(settingsSlug, sessionId, joiningEntry);
          }
        } catch { /* Keep history usable if settings could not be read. */ }
        if (socketSessionRoom.get(socket.id) !== sessionId || !socket.connected) return;
        stream = activeStreams.get(sessionId);
        joiningCodexSettings = stream?.codexSettings ?? joiningCodexSettings;
        if (stream && joiningCodexSettings) stream.codexSettings = joiningCodexSettings;
        // A stream whose engine is not resolved yet (a headless turn before its send reads the
        // record) takes it from the record just read — an entry means a recorded conversation,
        // and the send's resume resolves the same rule (absent field ⇒ 'claude'). The join
        // answers carry it for both engines (RU-01.2.1 v2 verify49 신규-A).
        if (stream && !stream.provider && joiningEntry) stream.provider = joiningEntry.provider ?? 'claude';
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

      // The conversation's runner owner, read at the moment the join answers (null = unowned):
      // the screen reads it from here, not from its session-list window, which holds only the
      // newest sessions (RU-03.2.1 v2 verify23 신규-#29). A failed read sends nothing — the
      // screen keeps the list's value.
      const joinRunnerOwner = (): { runnerOwner?: RunnerOwnerSurface | null } => {
        try { return { runnerOwner: getSessionRunnerOwner(sessionId) ?? null }; } catch { return {}; }
      };

      // Hand this socket a running stream: history so far, status, raw event replay, then the
      // broadcast set. One hand-over for the direct join and for the re-checks after the
      // inactive path's awaits — a stream can appear during them (SR-A v2 #13: the re-check
      // copy lacked the empty-buffer registration below and lost the history).
      const joinLiveStream = (liveStream: ActiveStream, trace: string): void => {
        socketToSession.set(socket.id, sessionId);

        const permissionMode = claudePermissionModeOf(liveStream);
        log.info(`[PERM-TRACE] ${trace}: session=${sessionId}, engineMode=${permissionMode ?? 'none'}, socket=${socket.id}`);
        const historyExtras = { ...(liveStream.provider ? { provider: liveStream.provider } : {}), ...(liveStream.codexSettings ? { codexSettings: liveStream.codexSettings } : {}) };

        // Story 66.4 (AC 8, SM decision 7): the history goes ahead of the status when the buffer
        // holds it (ⓐ); otherwise the status says it is pending and the history — empty too — or
        // the failure follows. The prior turns come through the buffer manager's first-read gate
        // (RU-01.2.1 v2 #59, Story 66.4 AC 9): the turn's hydration in flight, or a read this join
        // starts — for a buffer gone (all screens left briefly), made empty and not read yet, or
        // taken over from retention and not checked yet (Story 66.2). The read stops at the turn's
        // start: the turn's own lines are the replay's.
        const slug = sessionProjectMap.get(sessionId) ?? liveStream.projectSlug;
        const readOpts = { before: liveStream.startedAt };
        const read = slug
          ? sessionBufferManager.loadOnce(sessionId, slug, { streaming: true, ...readOpts })
            ?? sessionBufferManager.fillOnce(sessionId, slug, readOpts)
          : undefined;
        const buf = sessionBufferManager.get(sessionId);
        // Holds what a read placed (or a fork's seed, or a new conversation's confirmed nothing).
        const ready = !read && !!buf && !buf.unread && !buf.unverified;
        const historyFirst = ready && buf.messages.length > 0;
        if (historyFirst) emitBufferHistory(socket, { sessionId, messages: buf.messages, ...historyExtras });
        socket.emit('stream:status', { active: true, sessionId, permissionMode, ...(liveStream.provider ? { provider: liveStream.provider } : {}), ...(liveStream.provider === 'codex' ? {} : claudeSelectionForJoin(joiningEntry, peekJoinSelection(settingsSlug), liveStream)), ...(liveStream.codexSettings ? { codexSettings: liveStream.codexSettings } : {}), ...joinRunnerOwner(), runnerTurn: liveStream.runnerTurn === true, ...(historyFirst ? {} : { historyPending: true }) });
        // Replay raw event buffer so the client can build streaming segments
        // (provider rides along — Story 41.4; on a codex stream engineMode still
        // holds the Claude transmission preference, never use it for detection).
        socket.emit('stream:buffer-replay', { sessionId, events: [...liveStream.buffer], turnOpen: liveStream.status === 'running', engineMode: liveStream.engineMode, ...(liveStream.provider ? { provider: liveStream.provider } : {}), ...(liveStream.codexSettings ? { codexSettings: liveStream.codexSettings } : {}) });

        // NOW add to broadcast set — live events flow from here
        liveStream.sockets.add(socket);

        if (historyFirst) return;
        if (ready) {
          // ⓒ No prior turns, and that is known: the empty history right behind the replay, in
          // the same synchronous run — ahead of the status it would draw "an empty conversation
          // with no turn running" for a moment (the new-session view).
          emitBufferHistory(socket, { sessionId, messages: buf.messages, ...historyExtras });
          return;
        }
        if (!read) {
          // No project to read the transcript by — the screen is told it failed (its retry, or
          // the turn end, brings the history).
          socket.emit('stream:history', { sessionId, messages: [], historyLoadFailed: true, ...historyExtras });
          return;
        }
        // ⓑ ⓓ The read in flight brings the history — progress notices while it reads.
        const stopProgress = watchHistoryProgress(socket, sessionId, read);
        read.done.then(
          () => {
            stopProgress();
            if (socketSessionRoom.get(socket.id) !== sessionId || !socket.connected) return;
            const loaded = sessionBufferManager.get(sessionId);
            if (!loaded || loaded.unread) {
              // The read placed nothing here (its buffer went meanwhile): not "no history".
              socket.emit('stream:history', { sessionId, messages: [], historyLoadFailed: true, ...historyExtras });
              return;
            }
            emitBufferHistory(socket, { sessionId, messages: loaded.messages, ...historyExtras });
          },
          (err: unknown) => {
            stopProgress();
            log.warn(`session:join: failed to load the history of running ${sessionId}:`, err);
            if (socketSessionRoom.get(socket.id) !== sessionId || !socket.connected) return;
            socket.emit('stream:history', { sessionId, messages: [], historyLoadFailed: true, ...historyExtras });
          },
        );
      };

      if (!stream || stream.status !== 'running') {
        // Story 27.1: Deliver buffer messages via stream:history (no HTTP fetch needed).
        // Wrapped in a helper that re-checks activeStreams because the async
        // preference-read path can yield, and a new stream may start in between.
        const emitInactiveWithHistory = async (permissionMode?: PermissionMode) => {
          // Stale callback guard: if the socket has left this session (moved to
          // another session or disconnected), don't emit anything for the old session.
          // Logged loudly (2026-09-11 incident): during a connection flap this
          // guard silently swallowed history delivery three times in a row and
          // the client painted a fatal-looking error — every suppression must be
          // visible in the log, with a health snapshot to tell "our loop was
          // blocked" apart from "the machine/network was struggling".
          if (socketSessionRoom.get(socket.id) !== sessionId || !socket.connected) {
            log.warn(
              `session:join history delivery suppressed: session=${sessionId}, socket=${socket.id}, ` +
              `connected=${socket.connected}, room=${socketSessionRoom.get(socket.id) ?? 'none'} — ${systemHealthMonitor.describe()}`
            );
            return;
          }
          // The permission-memory read may have let a turn-end write release a park: the live
          // and just-ended hand-overs below reply synchronously from the entry.
          if (joiningEntryStale()) {
            joiningEntry = await rereadJoiningEntry();
            if (socketSessionRoom.get(socket.id) !== sessionId || !socket.connected) return;
          }

          // Re-check: if a running stream appeared during async wait, emit active
          // state instead of stale inactive. Without this, the client would miss
          // the initial stream:status/stream:history for the new stream.
          const freshStream = activeStreams.get(sessionId);
          if (freshStream && freshStream.status === 'running') {
            joinLiveStream(freshStream, 'join-live(recheck)');
            return;
          }

          // Completed stream still flushing (polling JSONL): deliver history +
          // raw buffer replay so the joining browser sees the full conversation
          // immediately, matching what already-connected browsers saw via live events.
          // stream:complete-messages will follow shortly with confirmed data.
          const completedStream = freshStream ?? activeStreams.get(sessionId);
          if (completedStream && completedStream.status === 'completed' && completedStream.buffer.length > 0) {
            socketToSession.set(socket.id, sessionId);
            log.info(`[PERM-TRACE] join-completed: session=${sessionId}, ledgerMode=${permissionMode ?? 'none'}, socket=${socket.id}`);
            const buf = sessionBufferManager.get(sessionId);
            const historyExtras = { ...(completedStream.provider ? { provider: completedStream.provider } : {}), ...(completedStream.codexSettings ? { codexSettings: completedStream.codexSettings } : {}) };
            // Story 66.4 (AC 8 ②): history ahead when the buffer holds it; otherwise the status
            // says it is pending — the turn end's messages (sent to the room, this socket too)
            // bring it, or, when the turn end already placed none, the empty history right behind
            // the replay (as a running turn's confirmed nothing — SM decision 7 ⓒ).
            const ready = !!buf && !buf.unread && !buf.unverified;
            const historyFirst = ready && buf.messages.length > 0;
            if (historyFirst) emitBufferHistory(socket, { sessionId, messages: buf.messages, ...historyExtras });
            socket.emit('stream:status', { active: true, sessionId, permissionMode, ...(completedStream.provider ? { provider: completedStream.provider } : {}), ...(completedStream.provider === 'codex' ? {} : claudeSelectionForJoin(joiningEntry, peekJoinSelection(settingsSlug), completedStream)), ...(completedStream.codexSettings ? { codexSettings: completedStream.codexSettings } : {}), ...joinRunnerOwner(), runnerTurn: completedStream.runnerTurn === true, ...(historyFirst ? {} : { historyPending: true }) });
            socket.emit('stream:buffer-replay', { sessionId, events: [...completedStream.buffer], engineMode: completedStream.engineMode, ...(completedStream.provider ? { provider: completedStream.provider } : {}), ...(completedStream.codexSettings ? { codexSettings: completedStream.codexSettings } : {}) });
            completedStream.sockets.add(socket);
            // `streaming` goes false right before the turn end sends its messages.
            if (ready && !historyFirst && !buf.streaming) emitBufferHistory(socket, { sessionId, messages: buf.messages, ...historyExtras });
            return;
          }

          // Inactive: deliver buffer messages or parse JSONL as fallback
          const resolvedSlug = projectSlug || sessionProjectMap.get(sessionId);
          let historyLoadFailed = false;
          let joinReload: ReloadTiming | undefined;
          // The engine the session record names, once it was read for a recorded conversation —
          // both engines ride the history and the status (RU-01.2.1 v2 verify49 신규-A: the screen
          // treats a missing provider as "not known yet" and draws no usage bar until it is).
          let joinProvider: EngineProvider | undefined;
          // Buffer missing (server restart or first visit) — parse JSONL into a new buffer.
          // RU-01.2.1 v2 #59: through the buffer manager's one first load, which a join that
          // comes while it reads waits for too — the buffer it registers is empty until the
          // read lands, and taken as it is it told that screen "a conversation with no
          // history" (the new-session view). A buffer dropped while the load ran (a restore
          // or relocation dropping idle buffers) is read again, once.
          // Whether the history is in is asked of the first-load gate again after each wait,
          // never read off "a buffer exists" (RU-01.2.1 v2 verify60 신규-A): a load whose
          // buffer was dropped writes nowhere, and the buffer standing then may be another
          // join's newer load, still empty — that load is waited for too. Only a read this
          // join would start itself counts toward the one re-read.
          // Story 66.2 (AC 7, 9): a buffer kept since the last screen left is this screen's only
          // while the transcript is as the read that built it found it — otherwise it goes here
          // and the first load below reads the transcript again.
          // Story 66.4: a read is due again also for a buffer still standing unread (or unchecked)
          // after the wait — the read placed nothing in it. That too is the one re-read: the loop
          // never starts a third read of its own, whatever a read leaves behind.
          await sessionBufferManager.reclaim(sessionId, resolvedSlug);
          let loaded = false;
          let reread = false;
          for (let first = true; resolvedSlug; first = false) {
            const standing = sessionBufferManager.get(sessionId);
            const due = !standing || !!standing.unread || !!standing.unverified;
            if (!first && due && !sessionBufferManager.reading(sessionId)) {
              if (reread) { historyLoadFailed = true; break; }
              reread = true;
            }
            const timing = newReloadTiming();
            // Story 66.4 (AC 9): a buffer standing unread (a turn's whose read failed) or not
            // checked since a turn took it over is filled through the same gate.
            const load = sessionBufferManager.loadOnce(sessionId, resolvedSlug, { timing })
              ?? sessionBufferManager.fillOnce(sessionId, resolvedSlug, { timing });
            if (!load) break;
            loaded = true;
            // Story 66.4 (AC 10): progress notices while this socket waits.
            const stopProgress = watchHistoryProgress(socket, sessionId, load);
            try {
              await load.done;
            } catch (err) {
              log.warn(`session:join: failed to load JSONL for ${sessionId}:`, err);
              // A failed parse leaves the just-created buffer EMPTY — kept around it
              // would make every later join mistake this session for a legitimately
              // empty one (and skip the retry). The load destroyed it; flag the status so
              // the client shows a load-error state instead of the new-session view —
              // every join that waited for the same load too.
              // (A missing file is NOT this path: parseJSONLFile returns [] for it.)
              historyLoadFailed = true;
              break;
            } finally {
              stopProgress();
            }
            if (load.started) joinReload = timing;
          }
          const buf = historyLoadFailed ? undefined : sessionBufferManager.get(sessionId);
          if (buf && !loaded) {
            // SR-D v2 #5: a buffer the failed turn's end built a moment before the engine
            // fallback recorded where its message went — a screen coming back sees it. (A
            // first load judged the records itself — a join that waited for it adds nothing.)
            await sessionBufferManager.applySessionHandoffs(sessionId);
          }
          // Story 66.4 (AC 8, SM decision 7): the history goes ahead of the status whenever a read
          // (or a buffer standing) found it — none too: the empty history is the server's word
          // that the conversation has no history. Nothing read — no project to read by — is not
          // "none": no history, and the status says the read failed.
          const known = !!buf && !buf.unread && !buf.unverified;
          if (!known) historyLoadFailed = true;
          // The empty one goes right before the status below — a turn found running by then is
          // answered as a running turn's confirmed nothing instead (SM decision 7 ⓒ).
          let sendEmptyHistory: (() => void) | undefined;
          if (known) {
            const hasHistory = buf.messages.length > 0;
            // Story 41.4: provider from the session record — the refresh-safe
            // source on a deep-link join (no live stream, list cache may be cold).
            // One entry read derives provider and the last explicitly-selected
            // codex model + reasoning level (selector re-seed — see
            // SessionIndexEntry.codexModel / codexEffort).
            let joinCodexModel: string | undefined;
            let joinCodexEffort: string | undefined;
            let joinCodexServiceTier: string | undefined;
            let joinClaudeSelection: ReturnType<typeof claudeSelectionForJoin> = {};
            if (resolvedSlug && UUID_RE.test(sessionId)) {
              // A fresh entry (no release since its read began) paired with a peek in the same
              // step holds every pick: one released before the read is in the file, one still
              // parked is in the ledger (RU-03.2.1 v2 verify6 신규-진행중모델).
              if (!joiningEntry || joiningEntryStale()) joiningEntry = await readJoiningEntry(resolvedSlug);
              const parked = peekJoinSelection(resolvedSlug);
              const entry = joiningEntry;
              // A conversation with history and no index entry is a Claude one — a Codex
              // conversation's entry is its only record (the send's resume rule, getSessionProvider).
              // One with neither is a new conversation: its engine is not chosen yet.
              joinProvider = entry?.provider ?? (hasHistory ? 'claude' : undefined);
              if (entry) {
                if (entry.provider === 'codex' && entry.codexModel) joinCodexModel = entry.codexModel;
                if (entry.provider === 'codex' && entry.codexEffort) joinCodexEffort = entry.codexEffort;
                if (entry.provider === 'codex' && entry.codexServiceTier) joinCodexServiceTier = entry.codexServiceTier;
              }
              // Claude mirror of the codex re-seed pair: the conversation's last
              // EXPLICIT model / thinking-effort pick rides the join so the
              // selector doesn't silently reset to the default chain.
              joinClaudeSelection = claudeSelectionForJoin(entry, parked);
            }
            const historyPayload = {
              sessionId,
              messages: buf.messages,
              ...(joinProvider ? { provider: joinProvider } : {}),
              ...(joinCodexModel ? { codexModel: joinCodexModel } : {}),
              ...(joinCodexEffort ? { codexEffort: joinCodexEffort } : {}),
              ...(joinCodexServiceTier ? { codexServiceTier: joinCodexServiceTier } : {}),
              ...(joiningCodexSettings ? { codexSettings: joiningCodexSettings } : {}),
              ...joinClaudeSelection,
            };
            const sendHistory = () => {
              const sendStartedAt = performance.now();
              const sentHistory = emitBufferHistory(socket, historyPayload);
              logTurnCost(joinReload ? 'join-reload' : 'join-buffer', sessionId, {
                ...(joinReload ? reloadStages(joinReload) : { messages: buf.messages.length }),
                // Story 57.3: the window that went out (whole array = start 0).
                sentMessages: sentHistory.messages.length,
                windowStart: sentHistory.windowStart ?? 0,
                send: performance.now() - sendStartedAt,
              }, { payloadBytes: sentHistory });
            };
            if (hasHistory) sendHistory();
            else sendEmptyHistory = sendHistory;
            // Ring seed (2026-09-10): restore the last known context usage from the
            // transcript so the ring doesn't sit empty until the next turn. Rides
            // the existing context:usage channel (the client takes the full object
            // when it has none yet). Best-effort — null keeps the ring hidden.
            if (resolvedSlug && hasHistory) {
              try {
                // The window follows the settings of the root the engine starts in (1M off).
                const projectRoot = await projectService.resolveOriginalPath(resolvedSlug).catch(() => undefined);
                const seed = await sessionService.getLastContextUsage(resolvedSlug, sessionId, projectRoot);
                if (seed && seed.contextWindow > 0 && socketSessionRoom.get(socket.id) === sessionId && socket.connected) {
                  socket.emit('context:usage', seed);
                }
              } catch { /* best effort */ }
            }
          }
          log.info(`[PERM-TRACE] join-inactive: session=${sessionId}, ledgerMode=${permissionMode ?? 'none'}, socket=${socket.id}`);
          // The card the session's latest turn ended on (kept until its next turn).
          const lastResultError = await lastTurnErrorStore.read(sessionId);
          // The awaits above (transcript reload, context seed, error card) can take
          // seconds on a long conversation — a turn started meanwhile (another tab, a
          // queue drain, a schedule) must not be ended on this screen by a late
          // "not running" (RU-01.2.1 v2 #4): same room / connection check as the
          // context seed, then the same live hand-over as the re-check above.
          if (joiningEntryStale()) joiningEntry = await rereadJoiningEntry();
          if (socketSessionRoom.get(socket.id) !== sessionId || !socket.connected) return;
          const lateStream = activeStreams.get(sessionId);
          if (lateStream && lateStream.status === 'running') {
            joinLiveStream(lateStream, 'join-live(recheck)');
            return;
          }
          sendEmptyHistory?.();
          socket.emit('stream:status', { active: false, sessionId, permissionMode,
            ...(joiningEntry ? { provider: joiningEntry.provider ?? 'claude' } : joinProvider ? { provider: joinProvider } : {}),
            ...(joiningCodexSettings ? { codexSettings: joiningCodexSettings } : {}),
            ...(historyLoadFailed ? { historyLoadFailed: true } : {}),
            ...(lastResultError ? { lastResultError } : {}),
            ...joinRunnerOwner() });
        };

        // Per-session permission memory: restore the session's last mode from disk.
        // OFF (or legacy permissionSyncPolicy 'streaming') skips the restore, so the
        // client's default chain (project override → global) stands.
        // Awaited (Story 66.3): reading and sending the history is this join's work, and a
        // join is timed to the end of its handler (the slow-request line and its history stages).
        const resolvedSlug = projectSlug || sessionProjectMap.get(sessionId);
        if (resolvedSlug && UUID_RE.test(sessionId)) {
          await preferencesService.readPreferences().then(async (prefs) => {
            if (resolveSessionPermissionMemory(prefs)) {
              const projectPath = await projectService.resolveProjectPath(resolvedSlug);
              if (projectPath) {
                const perms = await projectService.readSessionPermissions(projectPath);
                const savedMode = perms[sessionId] as PermissionMode | undefined;
                log.info(`[PERM-TRACE] ledger-read on join: session=${sessionId}, savedMode=${savedMode ?? 'none'}, memory=on`);
                await emitInactiveWithHistory(savedMode);
                return;
              }
            }
            await emitInactiveWithHistory();
          }).catch(() => emitInactiveWithHistory());
        } else {
          await emitInactiveWithHistory();
        }
        return;
      }

      joinLiveStream(stream, 'join-live');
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
    // Story 57.2: a turn-end diff did not match the client's baseline (late join,
    // out-of-order or lost delivery). Re-send the session buffer's canonical - as
    // stream:history with its edition - to THIS socket only. Deliberately not a
    // session:join replay: at that moment the stream is still listed as completed,
    // and a join would re-send streaming status + buffer replay for a finished turn.
    // No buffer -> no reply (the client's hold times out without getting stuck).
    socket.on('stream:resync', (sessionId: string) => {
      if (typeof sessionId !== 'string' || !socket.rooms.has(`session:${sessionId}`)) return;
      const buf = sessionBufferManager.get(sessionId);
      if (!buf) return;
      emitBufferHistory(socket, { sessionId, messages: buf.messages });
    });

    // Story 57.3: the canonical page before the client's window, answered from the
    // edition THIS socket last received (its record), never from whatever the buffer
    // holds now - so a page always lines up with the window it extends. Out of the
    // room, no record, another edition (a turn end or branch switch moved it on) or a
    // position outside that array -> the stale form, so the client never waits on it.
    socket.on('stream:load-prefix', (data) => {
      if (!data || typeof data !== 'object' || typeof data.sessionId !== 'string') return;
      const { sessionId, edition, before, toolUseId } = data;
      const record = socket.rooms.has(`session:${sessionId}`)
        ? sessionBufferManager.socketRecord(sessionId, socket.id)
        : undefined;
      if (
        !record || record.edition !== edition
        || !Number.isInteger(before) || before <= 0 || before > record.messages.length
      ) {
        socket.emit('stream:history-prefix', { sessionId, stale: true });
        return;
      }
      const page = sliceHistoryPrefix(record.messages, before, {
        toolUseId: typeof toolUseId === 'string' && toolUseId ? toolUseId : undefined,
      });
      socket.emit('stream:history-prefix', { sessionId, edition, ...page });
    });

    socket.on('session:leave', (sessionId: string) => {
      detachSocketFromSession(socket, sessionId);
    });

    // Story 24.1: Prompt chain event handlers
    // A person's item into the chain: chain:add, and chain:retry sending a failed item again
    // (RU-03.3 v2 #28) — that one with the failed item's own text and attachments, no snippet
    // resolution (the text already is what its turn sent) and nothing to hand back to the input
    // box (the failure stays listed when it is refused). Resolves whether the item was queued.
    // `humanLanguage`: a sent-again failure's screen language (see InternalChainItem.humanLanguage)
    // — server-side only, never read from the client's chain:add.
    // A sent-again failure into a chain a failure stopped goes FIRST and lifts the stop
    // (RU-01.2.1 v2 #53, owner answer Q48 ⓑ) — at the end it would run after the items that
    // were queued on its result. Judged at the append, after every await.
    const queuePersonChainItem = async (data: Parameters<ClientToServerEvents['chain:add']>[0], retried = false, humanLanguage?: string): Promise<boolean> => {
      if (!data || typeof data !== 'object') return false;
      const { sessionId: requestedSessionId, content, workingDirectory, permissionMode, model, modelExplicit, modelDefault, effort, effortExplicit, effortDefault, codexSandboxPolicy, codexApprovalPolicy, codexEffort, codexServiceTier } = data;
      // The message's attachments and an unborn conversation's engine ride the item to
      // its turn, where chat:send's own checks judge them (RU-03.2.1 v2 #1·#5).
      const images = Array.isArray(data.images) && data.images.length > 0 ? data.images : undefined;
      const provider = data.provider === 'claude' || data.provider === 'codex' ? data.provider : undefined;
      let sessionId = requestedSessionId;
      const lang = socket.data.language || 'en';
      const t = i18next.getFixedT(lang);

      // Input validation (UUID required for disk persistence compatibility)
      if (!sessionId || typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return false;
      // RU-03.3 v2 #27: attachments with no text are a message too.
      if (typeof content !== 'string' || (!content.trim() && !images)) return false;
      if (!workingDirectory || typeof workingDirectory !== 'string') return false;
      // A refused add queued nothing, and the input box had already let go of the text:
      // it goes back there — this socket's own (RU-01.2.1 v2 verify2 #34).
      const restoreChainText = retried ? {} : { restoreContent: content, restoreSource: 'chain' as const };
      // The length cap screens a new message. A sent-again failure is text the queue already
      // took — from this box, or moved past the cap by the engine fallback (verify46) — so it
      // is not screened again: it would be refused on every press (RU-01.2.1 v2 verify47 신규-A).
      if (!retried && content.length > 100_000) {
        socket.emit('error', { turnUnaffected: true, ...restoreChainText, code: ERROR_CODES.CHAT_ERROR, message: t('ws.error.chainContentTooLong') });
        return false;
      }

      // Validate socket is a member of the session room
      if (!socket.rooms.has(`session:${sessionId}`)) return false;

      // Keep the authorized conversation identity across settings/snippet I/O.
      // A non-fork birth may confirm a different id during either await below.
      const enqueueStream = activeStreams.get(sessionId);
      const stillViewingTarget = (): boolean => {
        if (enqueueStream && !enqueueStream.isFork) sessionId = enqueueStream.sessionId;
        return socket.connected && socket.rooms.has(`session:${sessionId}`);
      };
      const chainMax = await readChainMaxItems();
      if (!stillViewingTarget()) return false;
      let items = chainState.get(sessionId) || [];

      // Story 59.2 (AC2): a person's item into a conversation a run holds is
      // recorded as an interjection before it is queued — one cause per item,
      // so the ids are minted first. The record is an await: callers invoke it
      // only for a held conversation (an unheld one gains no await) and
      // re-read the chain array after it (SR-B #3 rule below).
      const recordItems = async (ids: readonly string[]): Promise<boolean> => {
        for (const [index, id] of ids.entries()) {
          if (!(await recordPersonInterjection(sessionId, id, 'queued'))) {
            // The causes already written for this message's other items leave the run —
            // none of them is queued (SR-B v2 #15, decision 6: no stop for a message not put in).
            withdrawInterjections(sessionId, ids.slice(0, index));
            socket.emit('error', {
              code: ERROR_CODES.INTERJECTION_UNRECORDED,
              message: t('ws.error.interjectionUnrecorded'),
              ...restoreChainText,
            });
            return false;
          }
        }
        return true;
      };

      // The refusals the append below would give (a moving project — SR-B v2 #2; the item
      // cap), told to the sender. Run BEFORE an interjection record, so a message that is
      // never queued does not stop a run, and again after its await, synchronously with the
      // append; a refusal after the record withdraws it (SR-B v2 #15 — the MCP push's rule).
      const refuseAppend = (count: number): boolean => {
        if (relocationGate.blocksPath(workingDirectory)) {
          socket.emit('error', { turnUnaffected: true, ...restoreChainText, code: ERROR_CODES.PROJECT_RELOCATING, message: t('ws.error.projectRelocating') });
          return true;
        }
        if ((chainState.get(sessionId)?.length ?? 0) + count > chainMax) {
          socket.emit('error', {
            turnUnaffected: true,
            ...restoreChainText,
            code: ERROR_CODES.CHAIN_MAX_EXCEEDED,
            message: t('ws.error.chainMaxExceeded', { max: chainMax }),
          });
          return true;
        }
        return false;
      };

      // BS-2: Snippet resolution
      if (!retried && isSnippetRef(content)) {
        let resolvedPrompts: string[];
        try {
          resolvedPrompts = await resolveSnippet(content, workingDirectory);
        } catch (error) {
          if (error instanceof SnippetError) {
            const errKey = error.code === 'NOT_FOUND' ? 'snippetNotFound'
              : error.code === 'SIZE_EXCEEDED' ? 'snippetSizeExceeded'
              : 'snippetParseError';
            socket.emit('error', {
              turnUnaffected: true,
              ...restoreChainText,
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
        if (!stillViewingTarget()) return false;
        if (refuseAppend(resolvedPrompts.length)) return false;
        const snippetIds = resolvedPrompts.map(() => generateChainItemId());
        const recorded = sharedSessionOwnershipLedger.isOwned(sessionId);
        if (recorded && !(await recordItems(snippetIds))) return false;
        if (!stillViewingTarget()) {
          if (recorded) withdrawInterjections(sessionId, snippetIds);
          return false;
        }
        // SR-B #3: the resolve above is a real I/O window — a push landing in
        // it (a runner watch report, an MCP chain_push, a schedule firing)
        // creates the session's array when none existed, and saving the
        // PRE-await capture replaced that array wholesale, losing the items
        // (a claimed watch report is never re-delivered). Re-read after the
        // await; cap check and append stay in ONE synchronous block — the
        // MCP push path's check-and-push atomicity rule.
        if (refuseAppend(resolvedPrompts.length)) {
          if (recorded) withdrawInterjections(sessionId, snippetIds);
          return false;
        }
        const liveItems = chainState.get(sessionId) ?? [];
        for (const [index, prompt] of resolvedPrompts.entries()) {
          liveItems.push({
            id: snippetIds[index],
            content: prompt,
            status: 'pending',
            createdAt: Date.now(),
            workingDirectory,
            permissionMode,
            model,
            modelExplicit,
            ...(modelDefault ? { modelDefault } : {}),
            ...(effortDefault ? { effortDefault } : {}),
            effort,
            effortExplicit,
            codexSandboxPolicy,
            codexApprovalPolicy,
            codexEffort,
            codexServiceTier,
            byPerson: true,
            // chat:send parity: a snippet's attachments go with its first prompt.
            ...(index === 0 && images ? { images } : {}),
            ...(provider ? { provider } : {}),
          });
        }
        chainState.set(sessionId, liveItems);
        const listed = broadcastChainUpdate(sessionId);
        if (!activeStreams.has(sessionId)) {
          scheduleChainDrain(sessionId, lang);
        }
        await listed;
        return true;
      }

      const itemId = generateChainItemId();
      if (refuseAppend(1)) return false;
      if (sharedSessionOwnershipLedger.isOwned(sessionId)) {
        if (!(await recordItems([itemId]))) return false;
        if (!stillViewingTarget()) {
          withdrawInterjections(sessionId, [itemId]);
          return false;
        }
        // Same SR-B #3 rule as the snippet branch: the record above awaited,
        // so the array is read again here — never the pre-await capture,
        // which still holds items a remove/clear emptied (and deleted) in
        // the meantime. The cap check and the append below stay in one
        // synchronous block. A conversation no run holds never awaits here.
        if (refuseAppend(1)) {
          withdrawInterjections(sessionId, [itemId]);
          return false;
        }
        items = chainState.get(sessionId) ?? [];
      }

      const item: InternalChainItem = {
        id: itemId,
        content,
        status: 'pending',
        createdAt: Date.now(),
        workingDirectory,
        permissionMode,
        model,
        modelExplicit,
        ...(modelDefault ? { modelDefault } : {}),
        ...(effortDefault ? { effortDefault } : {}),
        effort,
        effortExplicit,
        codexSandboxPolicy,
        codexApprovalPolicy,
        codexEffort,
        codexServiceTier,
        byPerson: true,
        ...(images ? { images } : {}),
        ...(humanLanguage ? { humanLanguage } : {}),
        ...(provider ? { provider } : {}),
      };
      if (retried && chainHalts.has(sessionId)) {
        const firstWaiting = items.findIndex((queued) => queued.status === 'pending');
        items.splice(firstWaiting === -1 ? items.length : firstWaiting, 0, item);
        releaseChainHalt(sessionId, 'a person sent the failed item again (it goes first)');
      } else {
        items.push(item);
      }
      chainState.set(sessionId, items);
      const listed = broadcastChainUpdate(sessionId);

      // If no active stream, trigger drain so items don't stay pending indefinitely
      if (!activeStreams.has(sessionId)) {
        scheduleChainDrain(sessionId, lang);
      }
      // Resolve only after the list holding the item went out to the room.
      await listed;
      return true;
    };

    // RU-03.2.1 v2 verify48 #47: the sender's screen counts an add as unconfirmed until this
    // answer. It comes after the room's list that holds the item (a queued add — the
    // broadcast went out first on this same connection) or after the refusal, so the
    // screen never mistakes a list built before the add for one that confirms it.
    // Taken in arrival order per conversation (verify49 — see inPersonChainAddOrder).
    socket.on('chain:add', async (data, ack) => {
      let queued = false;
      try {
        const orderKey = data && typeof data === 'object' && typeof data.sessionId === 'string' ? data.sessionId : '';
        queued = await inPersonChainAddOrder(orderKey, () => queuePersonChainItem(data));
      } finally {
        if (typeof ack === 'function') ack({ queued });
      }
    });

    // RU-03.3 v2 #28: a person sends a failed item again — its own text, attachments and
    // screen language (the failure record keeps them — RU-10.2.2 v2 verify18 신규-A), with
    // the execution context the screen sends now, as a new waiting item at the end of the
    // queue — or, when a failure stopped the chain, first in it (RU-01.2.1 v2 #53). The
    // failure is taken out first, so two presses send once; a refused send puts it back
    // where it was.
    socket.on('chain:retry', async (data) => {
      if (!data || typeof data !== 'object') return;
      const { sessionId, id, workingDirectory } = data;
      if (!sessionId || typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return;
      if (!id || typeof id !== 'string') return;
      if (!workingDirectory || typeof workingDirectory !== 'string') return;
      if (!socket.rooms.has(`session:${sessionId}`)) return;
      // In arrival order with the conversation's chain:add (verify49 — inPersonChainAddOrder).
      await inPersonChainAddOrder(sessionId, async () => {
        // A failure whose disk write failed stays in memory (see the drain) — sendable too.
        const memoryFailed = chainState.get(sessionId)?.find((item) => item.id === id && item.status === 'failed');
        let record: ChainFailureRecord | undefined;
        if (memoryFailed) {
          chainState.set(sessionId, (chainState.get(sessionId) ?? []).filter((item) => item !== memoryFailed));
          record = toChainFailureRecord(memoryFailed);
        } else {
          try {
            record = await takePersistedFailure(sessionId, id);
          } catch (err) {
            log.error(`chain:retry could not read the failure ${id} of session ${sessionId}:`, err);
          }
        }
        if (!record) {
          broadcastChainUpdate(sessionId);
          return;
        }
        const queued = await queuePersonChainItem({
          ...data,
          content: record.content,
          images: record.images?.length ? record.images : undefined,
        }, true, record.humanLanguage);
        if (queued) return;
        // Put back where it was — a failed disk write keeps it in memory, never lost.
        const putBack = memoryFailed
          ?? await restorePersistedFailure(sessionId, record).then(() => undefined, (err) => {
            log.error(`chain:retry could not put the failure ${id} of session ${sessionId} back on disk:`, err);
            return { ...record!, status: 'failed' as const, workingDirectory };
          });
        if (putBack) chainState.set(sessionId, [...(chainState.get(sessionId) ?? []), putBack]);
        broadcastChainUpdate(sessionId);
      });
    });

    // RU-01.2.1 v2 #53: a person continues a chain a failure stopped.
    socket.on('chain:resume', (data) => {
      if (!data || typeof data !== 'object') return;
      const { sessionId } = data;
      if (!sessionId || typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return;
      if (!socket.rooms.has(`session:${sessionId}`)) return;
      resumeChain(sessionId, socket.data.language || 'en');
    });

    socket.on('chain:remove', (data) => {
      if (!data || typeof data !== 'object') return;
      const { sessionId, id } = data;
      if (!sessionId || typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return;
      if (!id || typeof id !== 'string') return;
      if (!socket.rooms.has(`session:${sessionId}`)) return;
      const stream = activeStreams.get(sessionId);
      if (removeChainItem(sessionId, id).stoppedTurn && stream) stream.stopRequestedBy ??= socket.id; // RU-08 v2 #47
    });

    socket.on('chain:reorder', (data) => {
      if (!data || typeof data !== 'object') return;
      const { sessionId, ids } = data;
      if (!sessionId || typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return;
      if (!Array.isArray(ids) || ids.length === 0) return;
      if (!ids.every(id => typeof id === 'string')) return;
      if (!socket.rooms.has(`session:${sessionId}`)) return;
      reorderChainItems(sessionId, ids);
    });

    socket.on('chain:clear', (data) => {
      if (!data || typeof data !== 'object') return;
      const { sessionId } = data;
      if (!sessionId || typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return;
      // Validate socket is a member of the session room
      if (!socket.rooms.has(`session:${sessionId}`)) return;
      const stream = activeStreams.get(sessionId);
      if (clearChain(sessionId).stoppedTurn && stream) stream.stopRequestedBy ??= socket.id; // RU-08 v2 #47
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
        socket.emit('error', { turnUnaffected: true, code: ERROR_CODES.VALIDATION_ERROR, message: t('ws.error.rewindMissingParams') });
        return;
      }

      if (!workingDirectory || typeof workingDirectory !== 'string') {
        socket.emit('error', { turnUnaffected: true, code: ERROR_CODES.VALIDATION_ERROR, message: t('ws.error.rewindMissingParams') });
        return;
      }

      // Validate socket is a member of the session room
      if (!socket.rooms.has(`session:${sessionId}`)) return;

      try {
        const outcome = await rewindSessionFiles({ sessionId, workingDirectory, messageUuid, dryRun: !!dryRun });
        if (outcome.kind === 'relocating') {
          socket.emit('error', { turnUnaffected: true, code: ERROR_CODES.PROJECT_RELOCATING, message: t('ws.error.projectRelocating') });
          return;
        }
        if (outcome.kind === 'streaming' || outcome.kind === 'rewinding') {
          socket.emit('session:rewind-result', {
            success: false,
            dryRun: !!dryRun,
            error: t(outcome.kind === 'streaming' ? 'ws.error.rewindWhileStreaming' : 'ws.error.rewindInProgress'),
          });
          return;
        }
        const { result, stillChanged } = outcome;

        if (result.canRewind) {
          // A real rewind answers no file stats — only `skippedLinks`, the tracked files the SDK
          // left as they are for link safety (a symlink / hard link at the path, or a moved parent
          // folder). It is the one sign some were not put back (RU-01.2.1 v2 #37). It also counts
          // unchanged tracked files, so `stillChanged` (the paths still differing right after)
          // says which were really left (RU-03.1 v2 verify9 신규-A).
          socket.emit('session:rewind-result', {
            success: true,
            dryRun: !!dryRun,
            filesChanged: result.filesChanged,
            insertions: result.insertions,
            deletions: result.deletions,
            ...(result.skippedLinks ? { skippedLinks: result.skippedLinks } : {}),
            ...(stillChanged ? { stillChanged } : {}),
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
        // Find projectSlug for this session — try sessionProjectMap first, then socketProjectRoom
        const projectSlug = sessionProjectMap.get(sessionId) || socketProjectRoom.get(socket.id);
        if (!projectSlug) {
          socket.emit('session:summary-result', { messageUuid, error: 'Session project not found' });
          return;
        }
        const outcome = await summarizeSessionFrom(projectSlug, sessionId, messageUuid, { signal: abortController.signal, lang });
        if (outcome.ok) {
          socket.emit('session:summary-result', { requestId, messageUuid, summary: outcome.summary });
        } else if (outcome.kind === 'relocating') {
          socket.emit('session:summary-result', {
            requestId,
            messageUuid,
            error: i18next.getFixedT(lang)('ws.error.projectRelocating'),
          });
        } else if (outcome.kind === 'codex') {
          socket.emit('session:summary-result', {
            requestId,
            messageUuid,
            error: i18next.getFixedT(lang)('ws.error.codexSummaryNotSupported'),
          });
        } else if (outcome.kind === 'not-found') {
          socket.emit('session:summary-result', { messageUuid, error: 'Message not found' });
        } else {
          socket.emit('session:summary-result', { messageUuid, error: 'Too few messages to summarize' });
        }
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
            socket.emit('error', { turnUnaffected: true, code: 'INVALID_DATA', message: 'Invalid branchSelections format' });
            return;
          }
          for (const val of Object.values(branchSelections as Record<string, unknown>)) {
            if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
              socket.emit('error', { turnUnaffected: true, code: 'INVALID_DATA', message: 'Invalid branch selection value' });
              return;
            }
          }
        }

        // Validate socket is in the session room
        if (!socket.rooms.has(`session:${sessionId}`)) {
          socket.emit('error', { turnUnaffected: true, code: 'NOT_IN_SESSION', message: 'Not joined to session' });
          return;
        }

        // Guard: reject during active streaming
        if (activeStreams.has(sessionId)) {
          socket.emit('error', { turnUnaffected: true, code: 'STREAMING_ACTIVE', message: 'Cannot switch branches during streaming' });
          return;
        }

        const projectSlug = sessionProjectMap.get(sessionId) || socketProjectRoom.get(socket.id);
        if (!projectSlug) {
          socket.emit('error', { turnUnaffected: true, code: 'PROJECT_NOT_FOUND', message: 'Session project not found' });
          return;
        }

        const historyMessages = await sessionBufferManager.reloadFromJSONL(
          sessionId,
          projectSlug,
          branchSelections,
        );
        // Story 57.2 -> 57.3: not the buffer's canonical, so it gets its OWN fresh
        // edition recorded for this socket only (the buffer's last send is untouched).
        // Its next turn end therefore still finds record != last send -> full send,
        // exactly as when the record was dropped; the edition lets the branch viewer
        // page further back. The window reaches back to the client's current window
        // start: positions before the branch point are shared by both branches, so
        // the message the user pressed stays inside the reply.
        const edition = sessionBufferManager.stampSocketSend(sessionId, socket.id, historyMessages);
        const clientWindowStart = Number.isInteger(data.windowStart) && (data.windowStart as number) >= 0
          ? data.windowStart
          : undefined;
        socket.emit('stream:history', withHistoryWindow(
          socket, { sessionId, messages: historyMessages }, edition, clientWindowStart,
        ));
      } catch (err) {
        log.error('messages:switch-branch error:', err);
        socket.emit('error', { turnUnaffected: true, code: 'BRANCH_SWITCH_ERROR', message: 'Failed to switch branch' });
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
        socket.emit('snippets:list', { snippets, workingDirectory: data.workingDirectory });
      } catch (err) {
        log.error('Failed to list snippets:', err);
        socket.emit('snippets:list', { snippets: [], workingDirectory: data.workingDirectory });
      }
    });

    // Story 29.2: re-emit `snippets:list` after a snippet CRUD so the
    // originating client's autocomplete surfaces stay in sync without an
    // explicit refresh round-trip. This is the same channel the existing
    // listener above answers, so consumers don't need a new event handler.

    // Handle project:join/leave — project-room membership (dashboard/runner/file events)
    socket.on('project:join', async (asked: string) => {
      const current = typeof asked === 'string' ? currentProjectSlug(asked) : asked; // #90 — as session:join
      const projectSlug = typeof current === 'string' ? current : await current;
      socket.join(`project:${projectSlug}`);
      let held = socketHeldProjectRooms.get(socket.id);
      if (!held) {
        held = new Set();
        socketHeldProjectRooms.set(socket.id, held);
      }
      held.add(projectSlug);
    });
    socket.on('project:leave', (asked: string) => {
      const projectSlug = typeof asked === 'string' ? knownCurrentSlug(asked) : asked; // #90 — the room it joined
      socketHeldProjectRooms.get(socket.id)?.delete(projectSlug);
      // The conversation this socket views keeps its own project room (SR-D v2 #1).
      if (socketProjectRoom.get(socket.id) !== projectSlug) {
        socket.leave(`project:${projectSlug}`);
      }
    });

    // The editor's open file: watched only while an editor has it open, and
    // reported back as `file:external-change` to the sockets in its room.
    socket.on('file:watch', async (data) => {
      const asked = data?.projectSlug;
      const relativePath = data?.path;
      if (typeof asked !== 'string' || typeof relativePath !== 'string' || !socket.connected) return;
      const current = currentProjectSlug(asked); // #90 — as session:join
      const projectSlug = typeof current === 'string' ? current : await current;
      const room = fileWatchRoom(projectSlug, relativePath);
      let wanted = socketFileWatches.get(socket.id);
      if (!wanted) {
        wanted = new Set<string>();
        socketFileWatches.set(socket.id, wanted);
      }
      wanted.add(room);

      // Story BS-35 (AC10): while the project is being relocated, record the room
      // membership only — no path resolution (it may name the folder being moved),
      // no watcher. The relocation's resume / window end opens it.
      if (relocationGate.blocksSlug(projectSlug)) {
        if (socket.rooms.has(room)) return;
        fileWatcherService.recordFileWatch(projectSlug, relativePath);
        socket.join(room);
        return;
      }

      let projectRoot: string;
      let absolutePath: string;
      try {
        projectRoot = await projectService.resolveOriginalPath(projectSlug);
        absolutePath = validateProjectPath(projectRoot, relativePath);
        // The project root itself is not a file an editor can hold open.
        if (!path.relative(projectRoot, absolutePath)) throw new Error('project root');
      } catch {
        // Unknown project or a path outside it — nothing to watch.
        socketFileWatches.get(socket.id)?.delete(room);
        return;
      }
      // Re-checked after the await: a dropped socket must not join, an unwatch
      // that arrived meanwhile wins, and a repeated watch counts once.
      if (!socket.connected || !socketFileWatches.get(socket.id)?.has(room) || socket.rooms.has(room)) {
        return;
      }
      fileWatcherService.ensureFileWatcher(projectSlug, relativePath, absolutePath, projectRoot);
      socket.join(room);
    });
    socket.on('file:unwatch', (data) => {
      const asked = data?.projectSlug;
      const relativePath = data?.path;
      if (typeof asked !== 'string' || typeof relativePath !== 'string') return;
      const projectSlug = knownCurrentSlug(asked); // #90 — the room it watched
      const room = fileWatchRoom(projectSlug, relativePath);
      socketFileWatches.get(socket.id)?.delete(room);
      // leave-room (adapter hook above) releases the watcher ref.
      socket.leave(room);
    });

    // Story 28.0.5: Harness workbench subscription — one room per scope.
    socket.on('harness:subscribe', async ({ scope, projectSlug }) => {
      const room = scope === 'user' ? 'harness:user' : `harness:project:${projectSlug ?? ''}`;
      await socket.join(room);
      let rooms = socketHarnessRooms.get(socket.id);
      if (!rooms) {
        rooms = new Map<string, number>();
        socketHarnessRooms.set(socket.id, rooms);
      }
      const count = (rooms.get(room) ?? 0) + 1;
      rooms.set(room, count);
      // The watcher ref count goes up only on the socket's first subscriber, so
      // disconnect cleanup (one release per room) matches exactly.
      if (count === 1) {
        const acquire = Promise.resolve().then(() => fileWatcherService.ensureHarnessWatcher({ scope, projectSlug })).then(() => true, (err) => {
          log.warn(`harness:subscribe watcher failed for ${room}: ${String(err)}`);
          return false;
        });
        harnessWatcherAcquires.set(`${socket.id} ${room}`, acquire);
        await acquire;
      }
    });
    socket.on('harness:unsubscribe', async ({ scope, projectSlug }) => {
      const room = scope === 'user' ? 'harness:user' : `harness:project:${projectSlug ?? ''}`;
      const rooms = socketHarnessRooms.get(socket.id);
      const count = rooms?.get(room) ?? 0;
      // Another screen of this socket still listens — stay in the room.
      if (rooms && count > 1) {
        rooms.set(room, count - 1);
        return;
      }
      await socket.leave(room);
      if (rooms && rooms.delete(room)) {
        releaseSocketHarnessWatcher(socket.id, room);
        if (rooms.size === 0) socketHarnessRooms.delete(socket.id);
      }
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
          ptyService.onData(tid, socket.id, (output: string) => {
            socket.emit('terminal:data', { terminalId: tid, data: output });
          });
          ptyService.onExit(tid, socket.id, (exitCode: number) => {
            socket.emit('terminal:exit', { terminalId: tid, exitCode });
            socketTerminals.get(socket.id)?.delete(tid);
          });
          socketTerminals.get(socket.id)?.add(tid);
          socket.emit('terminal:created', { terminalId: tid, shell: existing.shell, projectSlug: existing.projectSlug, reattached: true });
          emitTerminalReplay(socket, tid);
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

        // Story BS-35 (AC10): a shell would start with the moving folder as its cwd.
        if (relocationGate.blocksProject(data.projectSlug, projectPath)) {
          socket.emit('terminal:error', {
            code: ERROR_CODES.PROJECT_RELOCATING,
            message: t('ws.error.projectRelocating'),
          });
          return;
        }

        const { terminalId, shell } = ptyService.createSession(projectPath, data.projectSlug, {
          cols: data.cols,
          rows: data.rows,
        });

        ptyService.onData(terminalId, socket.id, (output: string) => {
          socket.emit('terminal:data', { terminalId, data: output });
        });
        ptyService.onExit(terminalId, socket.id, (exitCode: number) => {
          socket.emit('terminal:exit', { terminalId, exitCode });
          socketTerminals.get(socket.id)?.delete(terminalId);
          // Story 20.1: Trigger dashboard on natural PTY exit
          triggerDashboardStatusChange(data.projectSlug);
        });

        socketTerminals.get(socket.id)?.add(terminalId);
        socket.emit('terminal:created', { terminalId, shell, projectSlug: data.projectSlug });
        announceTerminalListChange(data.projectSlug, socket.id);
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

    // RU-12.2 v2 #24: output flow control — the client reports what it has drawn.
    // Only this socket's own subscription is affected, so no access check is needed.
    socket.on('terminal:ack', (data: TerminalAckEvent) => {
      if (!data || typeof data.terminalId !== 'string' || typeof data.bytes !== 'number') return;
      ptyService.acknowledge(data.terminalId, socket.id, data.bytes);
    });

    socket.on('terminal:list', async (data: TerminalListRequest) => {
      // The client shows one project's terminals at a time — the project it last asked about
      // is the one whose creates and closes it must hear of (#35).
      socketTerminalProjects.set(socket.id, data.projectSlug);
      sendTerminalList(socket, data.projectSlug);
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
          // The session has left the list already; the shell's exit reaches the other windows
          // only once it actually goes, so tell them now.
          announceTerminalListChange(closeProjectSlug, socket.id);
          triggerDashboardStatusChange(closeProjectSlug);
        }
      } catch {
        // Ignore close errors — session may already be gone
      }
    });

    // Story BS-7: Claude Code in-app login flow over a disposable PTY.
    // auth:start spawns the login session; the session drives boot → /login and reports each
    // phase back through these socket emits. One session per socket (a re-start disposes the prior).
    // The latest auth:start of this connection — a start overtaken by another one, or by the
    // socket's disconnect, during its awaits below must not spawn a login PTY (RU-01.2.1 v2 #24).
    let latestLoginStart = 0;
    socket.on('auth:start', async () => {
      const loginStart = ++latestLoginStart;
      const prior = socketLoginSessions.get(socket.id);
      if (prior) {
        prior.dispose();
        socketLoginSessions.delete(socket.id);
      }
      // Snapshot the current active account's credential BEFORE the login PTY overwrites the
      // credentials file with the new account. The CLI continuously refreshes the active token
      // (new accessToken + possibly rotated refreshToken), but accounts.json still holds the
      // copy from original login. Without this, switching back would use a stale/revoked token.
      // AWAITED on purpose: fired-and-forgotten, this races the PTY's own credential write, and
      // losing that race silently strands the previous account on a token that has since been
      // rotated away — which only shows up as an unrecoverable auth failure on the next switch
      // back to it. A login is user-initiated and infrequent, so the wait costs nothing.
      try {
        await accountStorageService.resnapshotAndSave();
      } catch (err) {
        log.warn(`auth:start: pre-login credential snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      // RU-06.1 v2 verify17 new-A: without the CLI's first-run mark the login PTY opens on the
      // theme picker, a screen the login cannot drive. Awaited so the PTY reads the mark at boot.
      // If it cannot be written, the login's own stage deadline names the blocking screen.
      try {
        await accountStorageService.ensureCliOnboardingComplete();
      } catch (err) {
        log.warn(`auth:start: could not mark CLI onboarding complete: ${err instanceof Error ? err.message : String(err)}`);
      }
      // The binary-path override belongs to the CLI transmission route: while that route is
      // open the login PTY uses the same override as CLI chat (global preference). While it is
      // closed (CLI_ENGINE_MODE_BLOCKED) the override is hidden from settings and nothing else
      // reads it, so the login leaves it unread and the PTY pool picks the bundled engine (or
      // the system auto-detect where no bundle exists). The stored value stays untouched so
      // re-opening the CLI route restores it (RU-06.1 v2 verify21 new-A).
      let cliBinaryPath: string | undefined;
      if (!CLI_ENGINE_MODE_BLOCKED) {
        try {
          cliBinaryPath = (await preferencesService.readPreferences()).cliBinaryPath;
        } catch {
          cliBinaryPath = undefined;
        }
      }
      // Re-checked after the awaits: the disconnect cleanup ran before anything was
      // registered (it had nothing to dispose), and a second start passed the same empty
      // registry — either way a PTY spawned now nobody can drive or dispose (it lingered
      // until the login's own timeout, or was overwritten by the other start's session).
      if (!socket.connected || loginStart !== latestLoginStart) return;
      const session = new ClaudeLoginSession({
        onMethodPrompt: () => socket.emit('auth:method-prompt'),
        onUrl: (url) => socket.emit('auth:url', { url }),
        onCodePrompt: () => socket.emit('auth:code-prompt'),
        // The login's outcome — runs even if this socket disconnected or restarted the login
        // while account info was loading. The credential is already on disk; this capture is
        // the only path that puts it in the ledger, so skipping it would let the next switch
        // overwrite the file and lose the new account's refresh token.
        onLoginFinished: async (account) => {
          let captured: Awaited<ReturnType<typeof accountStorageService.captureActiveCredential>> = null;
          try {
            captured = await accountStorageService.captureActiveCredential(account?.email ?? null);
          } catch (err) {
            log.warn(`BS-8: failed to capture credential after login: ${err instanceof Error ? err.message : String(err)}`);
          }
          // A login is the same identity change a switch is for the resident engines too: they
          // hold the previous account's token in memory, so without this an open session went on
          // running as that account (SR-A v2 #5).
          try {
            const { recycled, skipped } = await recycleResidentEnginesForCredentialChange();
            if (recycled.length || skipped.length) {
              log.info(`login: recycled ${recycled.length} resident engine(s); left ${skipped.length} mid-turn`);
            }
          } catch (err) {
            log.warn(`login: resident engine recycle failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          // The login made a credential ACTIVE — the same identity change a switch is, so every
          // tab (this one included) hears it on the same channel: the app-wide plan that decides
          // model billing, the account list and the usage all follow it, instead of staying on
          // the previous account until a reload (RU-06.2 v2 #2).
          try {
            io.emit('account:switched', {
              key: captured?.key ?? account?.email ?? '',
              email: captured?.account.email ?? account?.email ?? null,
              tier: (captured ? storedAccountPlan(captured.account) : null) ?? account?.subscriptionType ?? null,
            });
          } catch {
            /* io not ready (e.g. tests) — the originating tab still gets auth:complete */
          }
          // Availability push (Story 44.4 AC4): mirror of codex-auth:complete —
          // every useCliStatus consumer refetches without a page refresh. The
          // per-socket auth:complete below stays the login wizard's UI channel.
          try {
            io.emit('claude:status-changed');
          } catch {
            /* io not ready (e.g. tests) — the originating tab still gets auth:complete */
          }
        },
        onComplete: (account) => {
          socketLoginSessions.delete(socket.id);
          socket.emit('auth:complete', { account });
        },
        onError: (message, reason) => {
          socket.emit('auth:error', { message, reason });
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

    // The user left the login screen (cancel, back, Escape): end its login PTY now instead of
    // leaving it to its 5-minute timeout — whose late error would then land on whatever login
    // screen this connection shows next. Disposing suppresses that notification. A start still
    // in its awaits must not spawn after this either.
    socket.on('auth:cancel', () => {
      latestLoginStart++;
      const session = socketLoginSessions.get(socket.id);
      if (session) {
        session.dispose();
        socketLoginSessions.delete(socket.id);
      }
    });

    // RU-06.1 v2 #20: "try again" on the account-not-saved notice — retries the credential that
    // notice is about, never whatever is live now (verify5 new-2). The outcome is broadcast on
    // account:capture-settled like the background retries' own.
    socket.on('account:capture-retry', () => {
      void accountStorageService.retryLoginCapture();
    });

    socket.on('auth:logout', async (ack?: (result: { ok: boolean }) => void) => {
      const reply = typeof ack === 'function' ? ack : null;
      const ok = deleteCredentials();
      // Re-read usage credentials freshly (the deleted file → no token) so probing reflects logout.
      rateLimitProbeService.invalidateTokenCache();
      if (!ok) {
        // A client waiting for the outcome hears it on its own request — the error channel is the
        // login flow's, and a login panel on screen would claim it. Older clients still get it there.
        if (reply) reply({ ok: false });
        else socket.emit('auth:error', { message: 'Failed to delete credentials' });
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
      // Resident engines keep the logged-out account's token in memory — a scheduled send, a
      // runner step or an MCP send would otherwise go on running as that account (SR-A v2 #5).
      await recycleResidentEnginesForCredentialChange().catch((err) => {
        log.warn(`logout: resident engine recycle failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      // Propagate logout to every tab/device so they drop to the login flow too.
      try {
        io.emit('account:logged-out');
      } catch {
        /* io not ready (e.g. tests) — the originating tab transitions optimistically anyway */
      }
      // Availability channel (Story 44.4) — deliberately SEPARATE from the identity
      // channel above: account:logged-out drives accountStore (who is shown),
      // claude:status-changed drives useCliStatus (can Claude serve a send).
      try {
        io.emit('claude:status-changed');
      } catch {
        /* io not ready (e.g. tests) — same fallback as above */
      }
      reply?.({ ok: true });
    });

    // Story 41.6: Codex device-auth in-app login. Unlike the Claude flow there is no
    // method menu and no code INPUT — the user reads the code here and types it on the
    // OpenAI verification page. One session per socket (a re-start disposes the prior).
    socket.on('codex-auth:start', () => {
      const prior = socketCodexLoginSessions.get(socket.id);
      if (prior) {
        prior.dispose();
        socketCodexLoginSessions.delete(socket.id);
      }
      const session = new CodexLoginSession({
        onUrl: ({ url, userCode }) => socket.emit('codex-auth:url', { url, userCode }),
        onComplete: async () => {
          socketCodexLoginSessions.delete(socket.id);
          // Re-fetch the full status so the payload is the same shape every consumer
          // already knows (identity fields included via the fresh auth.json).
          const status = await codexCliService.getStatus();
          socket.emit('codex-auth:complete', { status });
          // Availability push (AC4): every useCodexStatus consumer refetches without
          // a page refresh (EngineSelector, board actions, Settings).
          try {
            io.emit('codex:status-changed');
          } catch {
            /* io not ready (e.g. tests) — the originating tab already got the status */
          }
        },
        onError: (message, reason) => {
          socketCodexLoginSessions.delete(socket.id);
          socket.emit('codex-auth:error', { message, reason });
        },
      });
      socketCodexLoginSessions.set(socket.id, session);
      session.start();
    });

    // RU-08 v2 #49: the user left every Codex login screen mid-login (the auth:cancel twin) —
    // end the login child now instead of leaving it to its 5-minute timeout, whose error would
    // land on the next login screen this connection shows. Disposing suppresses notifications.
    socket.on('codex-auth:cancel', () => {
      const session = socketCodexLoginSessions.get(socket.id);
      if (session) {
        session.dispose();
        socketCodexLoginSessions.delete(socket.id);
      }
    });

    socket.on('codex-auth:logout', async () => {
      const loggedOut = await codexLogout();
      if (!loggedOut) {
        socket.emit('codex-auth:error', { message: 'Codex logout failed' });
        return;
      }
      // Propagate to every tab/device (the account:logged-out precedent) — stale
      // Codex availability flips everywhere without a refresh.
      try {
        io.emit('codex:status-changed');
      } catch {
        /* io not ready (e.g. tests) — the originating tab transitions optimistically anyway */
      }
    });

    // Disconnect: detach socket from stream, DON'T abort or deny permissions
    socket.on('disconnect', (reason) => {
      viewerPresence.remove(socket.id);
      rejudgeParkedNotices();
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
        sessionBufferManager.forgetSocket(disconnectSessionId, socket.id);
        // Socket.io removes the socket from rooms before calling disconnect,
        // so rooms.get() already reflects the post-disconnect state.
        const remaining = io.sockets.adapter.rooms.get(`session:${disconnectSessionId}`);
        if (!remaining || remaining.size === 0) {
          // Only destroy if no active stream (streaming continues in background)
          if (!activeStreams.has(disconnectSessionId)) {
            // Story 66.2: let go rather than dropped — kept a few minutes for a screen coming back.
            sessionBufferManager.release(disconnectSessionId);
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
      socketProjectRoom.delete(socket.id);
      socketHeldProjectRooms.delete(socket.id);

      // Story 28.0.5: Release any harness watcher refs held by this socket so
      // chokidar instances don't leak when a client drops without unsubscribing.
      const harnessRooms = socketHarnessRooms.get(socket.id);
      if (harnessRooms) {
        for (const room of harnessRooms.keys()) {
          releaseSocketHarnessWatcher(socket.id, room);
        }
        socketHarnessRooms.delete(socket.id);
      }
      // Open-file watcher refs are released by the adapter's leave-room as the
      // socket drops out of its rooms; only the wanted-set bookkeeping is ours.
      socketFileWatches.delete(socket.id);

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
      // Only this socket's output subscriptions are dropped — reconnects mint a
      // new socket id, so without this each reconnect would leave a dead
      // subscriber entry behind.
      const terminalIds = socketTerminals.get(socket.id);
      if (terminalIds) {
        for (const tid of terminalIds) {
          ptyService.detachSubscriber(tid, socket.id);
        }
        socketTerminals.delete(socket.id);
      }
      socketTerminalProjects.delete(socket.id);

      // Story BS-7: dispose any in-flight login PTY for this socket (the disposable login session
      // must not outlive its only client — it has no background-completion semantics like chat).
      const loginSession = socketLoginSessions.get(socket.id);
      if (loginSession) {
        loginSession.dispose();
        socketLoginSessions.delete(socket.id);
      }

      // Story 41.6: same rule for the Codex device-auth login child.
      const codexLoginSession = socketCodexLoginSessions.get(socket.id);
      if (codexLoginSession) {
        codexLoginSession.dispose();
        socketCodexLoginSessions.delete(socket.id);
      }

      connectedClients--;
      log.info(`Client disconnected (reason=${reason}). Total: ${connectedClients}`);

      // Abnormal disconnects (transport error / ping timeout) carry a health
      // snapshot: loop delay near zero here means the drop was network/machine
      // side, not a blocked Hammoc process (2026-09-11 incident forensics).
      if (reason === 'transport error' || reason === 'ping timeout') {
        log.warn(`abnormal disconnect diagnostics: ${systemHealthMonitor.describe()}`);
      }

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
    io.to(originSocketId).emit('snippets:list', { snippets, workingDirectory });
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
    // diffLayout is device-local (each browser's localStorage) — never sync it.
    delete safe.diffLayout;
    // The theme bundle (mode + two preset slots, Epic 56) is device-local unless the
    // user opted into theme sync — then it syncs as ONE unit, never partially.
    // themeSyncEnabled itself always goes out: every device must know the policy.
    if (preferences.themeSyncEnabled !== true) {
      delete safe.theme;
      delete safe.themePresetLight;
      delete safe.themePresetDark;
    }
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
 * RU-09.1.1 v2 #29: a project was created or deleted — tell every client, the origin
 * included (its re-read is idempotent, and a tool's change has no screen socket to spare).
 * The project list, the dashboard totals and the `@` picks live in different rooms.
 */
export function broadcastProjectListChange(projectSlug: string, change: 'created' | 'deleted'): void {
  // RU-09.1.2 verify11 new-A: before the broadcast — every list screen re-reads the status on it.
  dashboardService.invalidate();
  try {
    io.emit('project:list-change', { projectSlug, change });
  } catch (err) {
    log.warn(`broadcastProjectListChange failed: ${String(err)}`);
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
 * Story 5.5: Image Attachment / Story BS-11: PDF attachment / BS-14: provider axis
 *
 * Two independent gating axes, never conflated (Epic 41 Background rule):
 *  - `provider` (claude/codex) — the Codex protocol has NO document item type;
 *    non-image content is silently substituted with placeholder text upstream
 *    (BS-14 [observed]), so a codex session rejects PDFs here with a specific
 *    reason. Images (png/jpeg/gif/webp — all measured) pass through.
 *  - `engineMode` (sdk/cli) — Claude-engine transmission only: PDFs are
 *    SDK-engine-only in Stage 1 (no on-disk file to hand to the CLI/PTY
 *    engine), so a CLI-engine session rejects them explicitly (AC 15).
 * Size/count caps below stay engine- and provider-agnostic.
 */
export function validateAttachments(images: ImageAttachment[], lang: string, engineMode: EngineMode, provider: EngineProvider): { valid: boolean; error?: string } {
  const t = i18next.getFixedT(lang);
  if (images.length > IMAGE_CONSTRAINTS.MAX_COUNT) {
    return { valid: false, error: t('ws.error.maxImages', { value: IMAGE_CONSTRAINTS.MAX_COUNT }) };
  }

  let totalSizeBytes = 0;
  for (const img of images) {
    const isPdf = (PDF_CONSTRAINTS.ACCEPTED_TYPES as readonly string[]).includes(img.mimeType);
    // BS-16: the client normalizes every text/code file to text/plain; accept the
    // whole text/* family defensively (the SDK mapping re-normalizes to text/plain).
    const isText = !isPdf && img.mimeType.startsWith('text/');
    if (!isPdf && !isText && !(IMAGE_CONSTRAINTS.ACCEPTED_TYPES as readonly string[]).includes(img.mimeType)) {
      return { valid: false, error: t('ws.error.unsupportedImageFormat', { value: img.mimeType }) };
    }
    // Provider axis first: for a codex session the engineMode is a Claude-engine
    // concept — the codex reason is the accurate one. BS-16 v2: text files are
    // exempt from both axes — they become disk files + a path instruction, which
    // every engine can consume.
    if (isPdf && provider === 'codex') {
      return { valid: false, error: t('ws.error.codexPdfNotSupported') };
    }
    if (isPdf && engineMode === 'cli') {
      return { valid: false, error: t('ws.error.pdfRequiresSdkEngine') };
    }
    // base64 size approximation: base64 length * 0.75 ≈ original bytes
    const sizeBytes = Math.ceil(img.data.length * 0.75);
    if (isPdf && sizeBytes > PDF_CONSTRAINTS.MAX_SIZE_BYTES) {
      return { valid: false, error: t('ws.error.pdfSizeExceeded', { value: img.name }) };
    }
    if (!isPdf && !isText && sizeBytes > IMAGE_CONSTRAINTS.MAX_SIZE_BYTES) {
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
  data: { content: string; workingDirectory: string; sessionId?: string; resume?: boolean; permissionMode?: PermissionMode; model?: string; modelExplicit?: boolean; modelDefault?: boolean; images?: ImageAttachment[]; effort?: ThinkingEffort; effortExplicit?: boolean; effortDefault?: boolean; fallbackResend?: boolean; humanLanguage?: string; resumeSessionAt?: string; forkSession?: boolean; rewindToMessageUuid?: string; expectedBranchTotal?: number; provider?: EngineProvider; codexSandboxPolicy?: CodexSandboxPolicy; codexApprovalPolicy?: CodexApprovalPolicy; codexEffort?: string; codexServiceTier?: string; codexPolicyCap?: CodexPolicyCap },
  abortController: AbortController,
  lang: string
): Promise<boolean> {
  const emit = createStreamEmit(stream);
  const t = i18next.getFixedT(lang);
  // Every refusal before the turn starts (before the user message is shown) goes out
  // here. Nothing reached the conversation, so the tab that sent it gets its text back
  // into its input box (Story 59.2's rule; RU-01.2.1 v2 verify2 #34 — the input box had
  // already let go of it) — only that tab: another viewer's input box is not where it
  // was typed. The other viewers see the refusal as before.
  const emitUnsent = (error: { code: string; message: string; codexWriterLock?: CodexWriterLockInfo }): void => {
    const sender = stream.senderSocket;
    if (sender?.connected && stream.sockets.has(sender)) {
      emit('error', error, sender);
      sender.emit('error', { ...error, restoreContent: data.content, restoreSource: 'send' });
      noteResendRefused(data, sender);
    } else {
      emit('error', error);
      noteResendRefused(data, undefined);
    }
  };
  const refuse = (error: { code: string; message: string }): false => {
    stream.refusedBeforeTurn = true;
    emitUnsent(error);
    return false;
  };
  // A new turn: the session no longer stands on its previous turn's error card
  // (nor on the send a Codex writer lock refused — RU-08 v2 #19).
  if (!PROVISIONAL_STREAM_KEY_RE.test(stream.sessionId)) {
    lastTurnErrorStore.forget(stream.sessionId);
    codexWriterLockService.forgetBlockedSend(stream.sessionId);
  }

  // Story 49.4 (AC6c): while an IN-PLACE restore is rewriting the session files on disk, no
  // new turn may start — a turn that began after the guard's active-stream check would append
  // to a transcript restic is about to overwrite. This is THE single turn funnel (chat:send,
  // chain drain, MCP spawn all pass through here), and the check is one synchronous field
  // read, so the epic's "chat unaffected" compatibility line holds for normal operation —
  // the branch only ever fires during the short in-place restore window.
  if (backupRunService.isInPlaceRestoreActive()) {
    return refuse({
      code: ERROR_CODES.RESTORE_IN_PROGRESS,
      message: t('ws.error.restoreInProgress'),
    });
  }

  // Story BS-35 (AC10): the same single funnel refuses turns into a project being
  // relocated — its folder is moving and its transcripts are being rewritten. A turn in
  // a subfolder counts too (its process would hold the folder open). One field read
  // while no move is running.
  if (relocationGate.isActive()
    && (relocationGate.blocksPath(data.workingDirectory) || relocationGate.blocksSlug(stream.projectSlug))) {
    return refuse({
      code: ERROR_CODES.PROJECT_RELOCATING,
      message: t('ws.error.projectRelocating'),
    });
  }

  // SR-B v2 #11: the same funnel refuses a turn on a conversation whose files are being
  // rewound — the turn would write files the rewind is restoring and continue a transcript
  // the rewind has not yet marked for cleanup. One map read while no rewind runs.
  if (sessionRewinds.size > 0 && (sessionRewinds.has(stream.sessionId) || (data.sessionId !== undefined && sessionRewinds.has(data.sessionId)))) {
    return refuse({
      code: ERROR_CODES.CHAT_ERROR,
      message: t('ws.error.rewindInProgress'),
    });
  }

  const { content: rawContent, workingDirectory, sessionId, resume, permissionMode, model, modelExplicit, images: rawImages, effort, effortExplicit, resumeSessionAt: rawResumeSessionAt, forkSession, rewindToMessageUuid } = data;
  // BS-16 v2: text attachments are peeled off into disk files below, so the
  // engine-bound attachment array must be mutable.
  let images = rawImages;
  // BS-46: this turn's tool use and whether it is itself an engine-fallback resend.
  stream.turnToolCalls = 0;
  stream.fallbackResend = data.fallbackResend === true;
  stream.turnPersonSteers = [];
  // This turn's explicit Claude pick, visible to joins from now and parked at session init.
  // `let`: a model the resident engine refused while generating leaves it (below).
  let turnClaudeSelection = explicitClaudeSelectionOf(data);
  stream.claudeSelection = turnClaudeSelection;

  // Story 33.3 / BS-11: resolve the effective engine mode (override > global > 'sdk'
  // default) up front. Resolved ONCE into this local; all later engine-mode
  // decisions in this turn reuse it. Attachment validation itself runs BELOW the
  // provider resolution (BS-14) — it needs both axes (engineMode for the Claude
  // CLI PDF rule, provider for the Codex accept list) and still precedes the
  // user:message broadcast and engine start, so select-then-fail stays impossible.
  const engineMode = await projectService.getEffectiveEngineMode(workingDirectory);

  // Validate workingDirectory exists
  if (!workingDirectory || !existsSync(workingDirectory)) {
    return refuse({
      code: ERROR_CODES.INVALID_WORKING_DIR,
      message: t('ws.error.projectPathNotFound'),
    });
  }
  // The disk-space monitor watches the volumes of projects worked in lately.
  diskSpaceMonitor.noteProjectPath(workingDirectory);

  // Shared instance — reused for provider resolution, image storage, root-branch
  // resolution, fork-history, and phantom-checkpoint cleanup below.
  const sessionService = new SessionService();
  const projectSlug = sessionService.encodeProjectPath(workingDirectory);

  // Resume ground-truth guard: the client derives its resume flag from its
  // on-screen message count, which collapses to false when history delivery
  // failed (network drop → the empty new-session view over an existing session).
  // Trusting that flag would pass the existing id to query() as a CREATION
  // option and start a fresh conversation over the recorded one. The disk
  // record is authoritative: a Claude JSONL — or a codex index entry, codex
  // sessions are fileless by design — means this send MUST resume. A recordless
  // id (true first send, or the aborted-first-send case the resume-retry
  // fallback below exists for) passes through unchanged. An index that cannot be
  // read is NOT "no record" (RU-01.2.1 v2 #26 — that read let a fresh conversation
  // start over a recorded Codex one): the strict read throws and the send fails
  // with the error, to be sent again.
  let effectiveResume = !!(resume && sessionId);
  if (!effectiveResume && sessionId && UUID_RE.test(sessionId)) {
    let hasRecord = sessionService.sessionFileExists(projectSlug, sessionId);
    if (!hasRecord) {
      const entry = await sessionService.getSessionIndexEntry(projectSlug, sessionId, { strict: true });
      hasRecord = entry?.provider === 'codex';
    }
    if (hasRecord) {
      effectiveResume = true;
      log.warn(`chat:send: resume=false corrected to resume for session ${sessionId} — a record already exists on disk`);
    }
  }
  // Story 66.4 (AC 8 ⑤): a send that resumes nothing starts a new conversation — its stream's
  // empty buffer is the whole history, and a screen joining its first turn is told so at once.
  // Decided by the disk check above, never by the client's resume flag.
  if (!effectiveResume && !forkSession) sessionBufferManager.confirmNoHistory(stream.sessionId);

  // ── Story 41.3 (AC2/AC3): resolve the effective PROVIDER first, before any
  // Claude-only resolution. Resuming ⇒ the session record's discriminator is
  // the single source (absent ⇒ 'claude'); a client-sent provider that
  // contradicts the record is rejected — no client override. New session ⇒
  // payload provider; unspecified follows the default-provider chain.
  let provider: EngineProvider;
  if (effectiveResume && sessionId) {
    provider = await sessionService.getSessionProvider(projectSlug, sessionId);
    if (data.provider && data.provider !== provider) {
      return refuse({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: t('ws.error.codexProviderMismatch', { provider }),
      });
    }
  } else if (data.provider) {
    provider = data.provider;
  } else {
    // Provider-less NEW session — the board/overview launchers' shape (they
    // deliberately omit the provider so "user picked X" stays distinguishable
    // from "fell back to the default", Story 44.2). Resolve through the SAME
    // default-engine chain (project override > global defaultProvider >
    // 'claude') instead of the bare constant, so a
    // default-engine=Codex project launches these sessions on Codex. The
    // availability pre-blocks below run AFTER this resolution, so a
    // chain-resolved engine that is unavailable still fails at the selection
    // point with the specific reason, never mid-flight.
    provider = await projectService
      .getEffectiveProvider(workingDirectory)
      .catch(() => DEFAULT_ENGINE_PROVIDER);
  }
  stream.provider = provider;

  // Validate attachments if present (Story 5.5 caps · BS-11 PDF/engine rule ·
  // BS-14 provider axis) — image support on codex is measured GO ([observed]
  // 2026-07-17), so the former unconditional codex image block is gone; what
  // remains rejected (PDF on codex, PDF on CLI engine, foreign formats, size/
  // count caps) fails HERE with a specific reason, before any broadcast.
  if (images && images.length > 0) {
    const validation = validateAttachments(images, lang, engineMode, provider);
    if (!validation.valid) {
      return refuse({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: validation.error!,
      });
    }
  }

  if (provider === 'codex') {
    // Story 41.5: HEAD fork is first-class (thread/fork continues all source
    // turns — the restore prepends the source prefix the fork's rollout cuts
    // into; the fresh-process composition is [observed] — run9 probe). What remains
    // blocked, per the capability vector (forkFidelity:'partial', rewindTail:false):
    // past-point fork (forkSession + resumeSessionAt — rollout file surgery only),
    // edit-as-branch (bare resumeSessionAt — codex transcripts are linear, no
    // branch tree), and rewind (Hammoc rewind = FILE restore to a checkpoint;
    // codex has no checkpoint mechanism).
    if (rawResumeSessionAt || rewindToMessageUuid) {
      return refuse({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: t('ws.error.codexBranchNotSupported'),
      });
    }

    // Story 41.4: Codex-native policy axes — reject values outside the shared
    // unions (the UI only offers these; anything else is a malformed payload).
    if (
      (data.codexSandboxPolicy !== undefined && !CODEX_SANDBOX_POLICIES.includes(data.codexSandboxPolicy)) ||
      (data.codexApprovalPolicy !== undefined && !CODEX_APPROVAL_POLICIES.includes(data.codexApprovalPolicy))
    ) {
      return refuse({
        code: ERROR_CODES.VALIDATION_ERROR,
        message: t('ws.error.codexInvalidPolicy'),
      });
    }

    // Availability pre-block (AC4): consult the status probe BEFORE any engine
    // spawn — block at the selection point, not mid-flight (선택 전 차단). Only
    // for NEW sessions; a resume on an existing codex record still pre-blocks
    // the same way (no engine can serve it while codex is unavailable).
    // Story BS-41: only the managed copy runs, so "not installed" includes the
    // window where the pinned version is still downloading — worded as its own
    // state (wait) rather than as a missing install (go install).
    const codexStatus = await codexCliService.getStatus();
    if (!codexStatus.cliInstalled) {
      return refuse({
        code: ERROR_CODES.CHAT_ERROR,
        message: t(isCodexInstallActive(codexStatus.install) ? 'ws.error.codexPreparing' : 'ws.error.codexNotInstalled'),
      });
    }
    if (!codexStatus.authenticated) {
      return refuse({
        code: ERROR_CODES.CHAT_ERROR,
        message: t('ws.error.codexNotAuthenticated'),
      });
    }
  }

  if (provider === 'claude') {
    // Availability pre-block (Story 44.4 AC3) — mirror of the codex block
    // above: block before the user:message broadcast and any engine spawn
    // (select-then-fail stays impossible), for new AND resume sends alike.
    // Unlike codex this reads ONLY the lightweight existence checks (fs stat
    // + env — never the version exec), uncached: a normal authenticated send
    // pays microseconds (AC6) and a logout blocks the very next send (AC4).
    // All three handleChatSend entry points (socket chat:send, MCP spawn,
    // chain drain) pass through here — one gate, three callers.
    const claudeAvailable = await cliService.checkAvailability();
    if (!claudeAvailable) {
      return refuse({
        code: ERROR_CODES.CHAT_ERROR,
        message: t('ws.error.claudeNotAuthenticated'),
      });
    }
  }

  const isResuming = effectiveResume && sessionId;

  // The resume-shape refusals run BEFORE anything this send leaves behind — the
  // snippet tail it queues, the attachments it writes, the user message it shows
  // (RU-01.2.1 v2 #27): a refused send must leave no message on screen and no file.
  // Story 25.7: resumeSessionAt/rewindToMessageUuid require a valid resume flow
  // Story 25.11: forkSession also requires resume context (SDK needs original session to read)
  if ((rawResumeSessionAt || rewindToMessageUuid || forkSession) && !isResuming) {
    return refuse({
      code: ERROR_CODES.VALIDATION_ERROR,
      message: t('ws.error.resumeSessionAtRequiresResume', { defaultValue: 'resumeSessionAt, rewindToMessageUuid, and forkSession require resume=true and a valid sessionId' }),
    });
  }

  // Root-level edit branching is not supported — the SDK's --resume-session-at
  // only accepts assistant message UUIDs, and there is no assistant before the
  // first user message. The client should not send ROOT_BRANCH_KEY; reject if received.
  const resumeSessionAt = rawResumeSessionAt;
  if (resumeSessionAt === ROOT_BRANCH_KEY) {
    return refuse({
      code: ERROR_CODES.VALIDATION_ERROR,
      message: 'Root-level edit branching is not supported',
    });
  }

  // BS-3: Resolve %snippet references in chat:send messages
  let content = rawContent;
  // Multi-prompt: the remaining prompts become queue items — but only once nothing below
  // can refuse this send any more (just before the user message is shown). Queued here,
  // a later refusal (a text attachment that would not save) handed the first prompt back
  // to the input box while its tail ran on without it — and twice once it was sent again
  // (RU-01.2.1 v2 verify3 new-1).
  let snippetTail: string[] = [];
  // Set when the resolved snippet replaces what the person sent: the engine then hears
  // nothing in the person's own words, so it is told their screen language (RU-10.2.2 v2 verify16 #31).
  let sentAsSnippet = false;
  const firstLine = rawContent.split('\n')[0];
  if (isSnippetRef(firstLine)) {
    try {
      const resolvedPrompts = await resolveSnippet(rawContent, workingDirectory);
      content = resolvedPrompts[0];
      snippetTail = resolvedPrompts.slice(1);
      sentAsSnippet = true;
    } catch (error) {
      if (error instanceof SnippetError) {
        const errKey = error.code === 'NOT_FOUND' ? 'snippetNotFound'
          : error.code === 'SIZE_EXCEEDED' ? 'snippetSizeExceeded'
          : 'snippetParseError';
        return refuse({
          code: ERROR_CODES.CHAT_ERROR,
          message: t(`ws.error.${errKey}`, {
            name: error.snippetName || error.message,
            message: error.message,
            defaultValue: error.message,
          }),
        });
      }
      throw error;
    }
  }

  // BS-16 v2 (disk-save, owner decision 2026-07-28): text/code attachments are
  // persisted as real files under the project's .hammoc/uploads/ and the engine
  // gets a path instruction appended to the prompt instead of inline document
  // content. The model reads them on demand with its file tools — no permanent
  // context-window residency, the file survives the session, and every engine
  // (SDK / CLI / codex) can consume a path. Images and PDFs keep the block path.
  // workingDirectory is guaranteed non-empty here — the existence check near the
  // top of this function returns before reaching this block when it is missing.
  let textAttachmentRefs: ImageRef[] = [];
  // The path instruction is ENGINE-ONLY: `content` stays the user's literal
  // prompt so the chat bubble, the fork history, the session-list preview and
  // the JSONL user message show what the user actually typed (the attachment
  // itself is already surfaced as a chip). Mirrors the CLI engine's image
  // instruction, which is likewise applied at the engine boundary.
  let textAttachmentNote = '';
  const textAttachments = (images ?? []).filter((img) => img.mimeType.startsWith('text/'));
  if (textAttachments.length > 0) {
    try {
      const uploadsDir = path.join(await ensureProjectHammocDir(workingDirectory), 'uploads');
      mkdirSync(uploadsDir, { recursive: true });
      const uploadsRoot = path.resolve(uploadsDir);
      const savedPaths: string[] = [];
      // ISSUE-120 (owner-approved, 2026-08-02): identical content under the same
      // name reuses the file that already holds it instead of minting another -N
      // copy. Scope is deliberately the same-NAME family only — the filename is
      // part of what the engine sees (extension drives tooling, the model reads
      // the name), so a different name is a different attachment even when the
      // bytes match. An unreadable candidate counts as a non-match: dedupe is an
      // optimization, so on any doubt we fall through to the pre-dedupe -N path
      // rather than fail the send or reuse a file we could not verify.
      const sameContentOnDisk = (existingPath: string, incoming: Buffer): boolean => {
        try {
          return readFileSync(existingPath).equals(incoming);
        } catch {
          return false;
        }
      };
      for (const att of textAttachments) {
        // The filename is client-supplied: basename + reserved-char strip so it
        // can never traverse out of uploads/. The control-character range in the
        // pattern is deliberate (that is the point of the strip), so the rule
        // guarding against ACCIDENTAL control chars is opted out of here.
        // eslint-disable-next-line no-control-regex
        const safeBase = path.basename(att.name).replace(/[\u0000-\u001f<>:"|?*\\/]/g, '_') || 'attachment.txt';
        // Dot-only names ('.' / '..') contain no reserved character and survive
        // basename intact, so they would land ON the uploads directory or its
        // parent. Rename them outright instead of relying on the collision loop
        // below to shove them aside as a side effect of a different concern.
        const finalBase = /^\.+$/.test(safeBase) ? 'attachment.txt' : safeBase;
        const ext = path.extname(finalBase);
        const stem = finalBase.slice(0, finalBase.length - ext.length) || 'attachment';
        const payload = Buffer.from(att.data, 'base64');
        let target = path.join(uploadsDir, finalBase);
        let reuseExisting = false;
        for (let n = 1; existsSync(target); n++) {
          // Same name AND same bytes → this file already is the attachment; stop
          // probing and point the engine at it. Different bytes → keep the -N
          // anti-clobber walk exactly as before dedupe existed.
          if (sameContentOnDisk(target, payload)) {
            reuseExisting = true;
            break;
          }
          target = path.join(uploadsDir, `${stem}-${n}${ext}`);
        }
        // "The write target stays inside uploads/" is the invariant this whole
        // block upholds — assert it instead of inferring it, so a future change
        // to the sanitizer fails loudly into the catch below rather than writing
        // somewhere it should not. A reused path is asserted too: it goes into
        // the engine note either way.
        if (!path.resolve(target).startsWith(uploadsRoot + path.sep)) {
          throw new Error(`Text attachment resolved outside the uploads directory: ${att.name}`);
        }
        if (!reuseExisting) writeFileSync(target, payload);
        savedPaths.push(target);
      }
      // Built from the shared definition so history replay can strip it back off
      // (BS-16 UX-001) — the SDK persists whatever prompt it receives.
      textAttachmentNote = buildTextAttachmentNote(savedPaths);
      textAttachmentRefs = textAttachments.map((att) => ({ url: '', mimeType: att.mimeType, name: att.name }));
      images = images?.filter((img) => !img.mimeType.startsWith('text/'));
      if (images && images.length === 0) images = undefined;
    } catch {
      // Loud failure — never silently drop the user's file content. No inline
      // defaultValue on purpose: the string lives in all six server locales, and
      // a missing translation must surface as a visible key rather than hide
      // behind English at the exact moment the user's file failed to land.
      return refuse({
        code: ERROR_CODES.CHAT_ERROR,
        message: t('ws.error.textAttachmentSaveFailed'),
      });
    }
  }

  // The last refusal is behind us: the snippet's remaining prompts join the queue now.
  if (snippetTail.length > 0 && stream.sessionId) {
    const items = chainState.get(stream.sessionId) || [];
    for (const tailPrompt of snippetTail) {
      items.push({
        id: generateChainItemId(),
        content: tailPrompt,
        status: 'pending',
        createdAt: Date.now(),
        workingDirectory,
        permissionMode,
        model,
        modelExplicit,
        ...(data.modelDefault ? { modelDefault: true } : {}),
        ...(data.effortDefault ? { effortDefault: true } : {}),
        effort,
        effortExplicit,
        ...(provider === 'codex' ? {
          codexSandboxPolicy: data.codexSandboxPolicy,
          codexApprovalPolicy: data.codexApprovalPolicy,
          codexEffort: data.codexEffort,
          codexServiceTier: data.codexServiceTier,
        } : {}),
        // ISSUE-161: a runner turn's tail is the runner's, not a person's.
        ...(stream.runnerTurn ? tailMachineFields(stream) : {}),
        // BS-46: the tail of a person's turn is still that person's message.
        ...(stream.personTurn === true ? { byPerson: true as const } : {}),
      });
    }
    chainState.set(stream.sessionId, items);
    broadcastChainUpdate(stream.sessionId);
  }

  // The completion notice quotes this turn's message (until a mid-turn message replaces it).
  stream.lastUserMessage = content;

  // Buffer the user's message so reconnecting clients can display it
  // (SDK may not have written the JSONL file yet at reconnect time).
  // Skip for fork sessions — the fork prompt is delivered via SessionBufferManager
  // (stream:history event) instead, avoiding duplicate user messages on the client.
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
    // BS-16 v2: text chips ride the same ImageRef channel (URL-less, name-only)
    if (textAttachmentRefs.length > 0) {
      imageRefs = [...(imageRefs ?? []), ...textAttachmentRefs];
    }
    // RU-01.2.1 v2 verify53 (#58): whether this Claude turn runs on a model picked for the
    // conversation — its own explicit pick, or (an axis it says nothing about, no model sent)
    // the recorded one, the same precedence resolveClaudeModelEffort applies below. A screen
    // set back to "Default" must not take such a turn's reported model as Default's name.
    const modelPicked = provider === 'claude'
      ? (turnClaudeSelection?.model === undefined && !model && isResuming && sessionId
        ? !!(await sessionService.getSessionIndexEntry(projectSlug, sessionId).catch(() => null))?.claudeModel
        : typeof turnClaudeSelection?.model === 'string')
      : undefined;
    emit('user:message', {
      content,
      sessionId: sessionId || '',
      timestamp: new Date().toISOString(),
      ...(imageRefs && imageRefs.length > 0 ? { images: imageRefs } : {}),
      // Whose turn this opens rides the turn-start event itself — the runner mark is set
      // when the stream is made, before this — so a screen never reads it from a summary
      // taken before the turn (RU-15.2 v2 verify24 신규-A).
      runnerTurn: stream.runnerTurn === true,
      ...(modelPicked !== undefined ? { modelPicked } : {}),
    });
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
        await judgeModelSwitch1M(transformed, projectSlug, sessionId);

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

  // Story 41.5: codex HEAD-fork history seed. The forked thread continues ALL
  // source turns (HEAD fork truncates nothing), so seed the buffer from the
  // provider-routed full history + the fork prompt — the same shape as the
  // Claude block above (which requires resumeSessionAt and so never covers
  // codex). Without this the forked codex session shows only the new turn
  // until a refresh (rollout restore).
  if (forkSession && sessionId && provider === 'codex') {
    try {
      const result = await sessionService.getSessionMessages(projectSlug, sessionId, {
        // Full-transcript read (mirrors sessionBufferManager.reloadFromJSONL's codex path)
        limit: 100000,
        offset: 0,
      });
      if (result) {
        const forkHistory = [...result.messages];
        forkHistory.push({
          id: `fork-user-${Date.now()}`,
          type: 'user',
          content,
          timestamp: new Date().toISOString(),
        });
        sessionBufferManager.setMessages(stream.sessionId, forkHistory);
        log.debug(`Codex fork history cached in buffer: ${forkHistory.length} messages from session ${sessionId}`);
      }
    } catch (err) {
      log.warn('Failed to cache codex fork history:', err);
    }
  }

  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  // CLI screen-stall watchdog — assigned once prefs/engineMode are known (below). Declared at the
  // function scope so the finally can dispose() it (a try-block `const` wouldn't be in scope there).
  let stallWatchdog: ScreenStallWatchdog | null = null;
  // Story 35.1: when true the inactivity timer is paused because we're awaiting
  // user input (permission approval / AskUserQuestion selection). resetTimeout()
  // short-circuits while this is set so no activity can re-arm the timer, and
  // canUseTool clears it + re-arms once the user responds — once the LAST open wait
  // settles: parallel tool calls park side by side (the SDK serves control requests
  // per request id), so answering one must not re-arm the timer over the others
  // (RU-01.2.1 v2 #6). `permissionWaits` counts the open waits; the flag mirrors it.
  let permissionWaiting = false;
  let permissionWaits = 0;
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
  // RU-01.1.1 v2 #12: the turn's MCP-call close, run by the finally however the turn
  // ends (a throw — engine death — reaches no result callback). Set once the
  // callbacks are built.
  let finishMcpTurn: (() => void) | undefined;

  // Codex account-level model rejection is the one turn failure the user can
  // fix themselves (pick a supported model) — append the localized how-to hint
  // wherever the error surfaces (the onError callback inside the try AND the
  // catch). Declared before the try so the catch scope sees it too.
  const withCodexModelHint = (sdkError: SDKError): string =>
    provider === 'codex' && isCodexModelRejection(sdkError)
      ? `${sdkError.message}\n\n${t('ws.error.codexModelRejectedHint')}`
      : sdkError.message;

  // The screen language this turn tells its engine (a snippet send, or a resend of one) —
  // set where the engine copy is assembled; a failed turn hands it on beside the person's
  // copy of the message (RU-10.2.2 v2 verify17 신규-A).
  let turnHumanLanguage: string | undefined;
  // The final result's steers the engine took and never answered (RU-01.1.1 v2 #16) —
  // set where the result settles, reported by the finally (reportDroppedSteers).
  let unansweredTakenSteers = 0;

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

    // BS-46: an unspecified Claude model / effort follows the session's explicit
    // pick, then the project override, then the global default (claudeTurnSettings).
    // Resolved BEFORE the engine is picked, because a reused resident engine takes
    // the model through setModel below (RU-01.2.1 v2 #5: it used to get the raw
    // payload model, so a model-less turn reset the live query to the SDK default
    // and the resolved default never reached it).
    const { model: claudeModel, effort: claudeEffort } =
      provider === 'claude'
        ? await resolveClaudeModelEffort({
          projectSlug, sessionId, workingDirectory, isResuming: !!isResuming, model, effort,
          // #58: an axis sent at "Default" follows the default chain, not the record it clears.
          atDefault: { model: turnClaudeSelection?.model === null, effort: turnClaudeSelection?.effort === null },
        })
        : { model: model || undefined, effort };
    // The Codex mirror (RU-08 v2 verify48 신규-A): an axis this turn says nothing about runs
    // on the conversation's recorded pick; one sent at "Default" stays empty — the engine
    // re-asserts the config default and the record write below clears the pick.
    const codexTurn = provider === 'codex'
      ? await resolveCodexModelEffort({
        projectSlug, sessionId, isResuming: !!isResuming, model, effort: typeof data.codexEffort === 'string' ? data.codexEffort : undefined,
        atDefault: { model: data.modelDefault === true, effort: data.effortDefault === true },
      })
      : {};

    // Story 38.7 — reuse a live resident engine (skip the ~3s re-spawn) or create a
    // fresh one and register it as resident. `registry.get` returns a live engine
    // (and touches its activity) or drops a crashed one and returns undefined
    // (crash-reconnect → the create branch resumes from JSONL). Fork / branch
    // (resumeSessionAt) / rewind are query() CREATION options, so they never reuse.
    const isBranchOrRewind = !!resumeSessionAt || !!rewindToMessageUuid;
    // Story 41.3: codex engines are per-turn processes (residency:false) — never
    // registered, never reused; the residency machinery is bypassed wholesale.
    const residentEngine = provider === 'claude' ? engineResidency.get(stream.sessionId) : undefined;

    // Effort clamp, thinking config and the preference-driven Claude options — the
    // same derivation the runner's resume leg uses (claudeTurnSettings).
    const claudeTurn = claudeTurnConfig(effectivePrefs, isBmadProject, claudeModel, claudeEffort);
    const effectiveEffort = claudeTurn.effort;
    const thinkingConfig = claudeTurn.thinking;
    // RU-14.3 v2 #10: an unattended query turn's engine has no shell tools. The tool set is
    // a creation option too, so it joins the reuse comparison below — a person's turn on the
    // query session afterwards gets an engine with them again.
    const turnDisallowedTools = provider === 'claude' && stream.unattended ? [...UNATTENDED_DISALLOWED_TOOLS] : undefined;

    // RU-02 v2 #3: effort and the thinking configuration reach a query only at its creation,
    // so a turn asking for other values than the resident engine was built with gets a fresh
    // engine (the create branch replaces the resident one). Not while that engine is still
    // producing a detached follow-up on its own — replacing it would kill the generation;
    // the change then applies to the first send that finds it settled.
    const bakedParams = residentEngine?.getQueryCreationParams?.();
    const creationParamsChanged = !!bakedParams
      && !sameQueryCreationParams(bakedParams, {
        effort: effectiveEffort,
        thinking: thinkingConfig,
        maxThinkingTokens: claudeTurn.options.maxThinkingTokens,
        disallowedTools: turnDisallowedTools,
      })
      && !(await engineResidency.isGenerating(stream.sessionId));
    if (creationParamsChanged) {
      log.info(`[RESIDENCY] effort/thinking changed for ${stream.sessionId} — replacing the resident engine`);
    }
    // SR-A v2 #4: an engine that outlived a credential change (left running because it was busy
    // then) still holds the previous account's token. Same rule as above — replaced unless it is
    // still producing a detached follow-up, in which case the first send that finds it settled
    // replaces it.
    const credentialChanged = !!residentEngine
      && engineResidency.isCredentialStale(stream.sessionId)
      && !(await engineResidency.isGenerating(stream.sessionId));
    if (credentialChanged) {
      log.info(`[RESIDENCY] credential changed since ${stream.sessionId}'s resident engine started — replacing it`);
    }
    // ISSUE-192: a restart asked for while the engine was busy (engineResidency.requestRestart) —
    // same rule as the credential change above.
    const restartRequested = !!residentEngine
      && engineResidency.isRestartRequested(stream.sessionId)
      && !(await engineResidency.isGenerating(stream.sessionId));
    if (restartRequested) {
      log.info(`[RESIDENCY] a restart of ${stream.sessionId}'s resident engine was asked for — replacing it`);
    }
    // RU-09.1.1 v2 #54: an engine keeps the transcript path of the folder it was created in. One
    // that outlived a move made outside Hammoc is bound to the old folder, and a turn on it from
    // the new place would land in the old project's records. Same rule as above while it still
    // generates; the lines it writes there are carried over when it closes (setCloseFollower).
    const residentDirectory = residentEngine?.getWorkingDirectory?.();
    const projectChanged = residentDirectory !== undefined
      && !samePath(residentDirectory, workingDirectory)
      && !(await engineResidency.isGenerating(stream.sessionId));
    if (projectChanged) {
      log.info(`[RESIDENCY] ${stream.sessionId}'s resident engine works in ${residentDirectory}, not ${workingDirectory} — replacing it`);
    }
    let reuseResident = provider === 'claude' && shouldReuseResidentEngine({
      hasLiveResident: !!residentEngine,
      engineMode,
      isFork: !!forkSession,
      isBranchOrRewind,
      creationParamsChanged,
      credentialChanged,
      projectChanged,
      restartRequested,
    });

    if (reuseResident) {
      // The reused live query keeps its CREATION-time parameters; apply this turn's
      // runtime-injectable params to it (Story 38.4 seam — first observable here).
      // model/permissionMode have live-query setters; a change of effort/thinking never
      // reaches here (creationParamsChanged above), while the prompt/tool config stays
      // fixed for the resident engine's lifetime.
      // The engine can REFUSE either switch — a model it will not switch to (`haiku[1m]`,
      // 1M turned off, an org restriction), a Bypass the query was not launched for. A
      // refused switch replaced the person's choice with the previous one without a word
      // (RU-01.2.1 v2 verify2 #32), so it takes the effort/credential rule above: a fresh
      // engine, created with this turn's values (resuming from the transcript). Not while
      // the engine still produces a detached follow-up — the turn then runs on the
      // previous settings, is told so, and the conversation's record is not given a model
      // it did not run on.
      const resident = residentEngine!;
      const refusals: string[] = [];
      let modelRefused = false;
      let modeRefused = false;
      try { await resident.setModel?.(claudeModel); } catch (err) {
        modelRefused = true;
        refusals.push(err instanceof Error ? err.message : String(err));
      }
      log.info(`[PERM-TRACE] send-reuse: session=${stream.sessionId}, payload=${permissionMode ?? 'omitted(sticky)'}, engineBefore=${resident.getPermissionMode()}`);
      if (permissionMode) {
        try { await resident.setPermissionMode(permissionMode); } catch (err) {
          modeRefused = true;
          refusals.push(err instanceof Error ? err.message : String(err));
        }
      }
      if (refusals.length > 0) {
        const reason = refusals.join(' / ');
        if (!(await engineResidency.isGenerating(stream.sessionId))) {
          log.info(`[RESIDENCY] the resident engine refused this turn's settings for ${stream.sessionId} (${reason}) — replacing it`);
          reuseResident = false;
        } else {
          log.warn(`[RESIDENCY] the resident engine refused this turn's settings for ${stream.sessionId} (${reason}) while still generating — this turn runs on the previous ones`);
          if (modelRefused && turnClaudeSelection?.model !== undefined) {
            turnClaudeSelection = turnClaudeSelection.effort !== undefined ? { effort: turnClaudeSelection.effort } : undefined;
            stream.claudeSelection = turnClaudeSelection;
          }
          // Name only what did not apply — a refused Bypass next to an accepted model is not
          // "the previous model" (RU-01.2.1 v2 verify3 #32).
          const notApplied = modelRefused && modeRefused ? 'turnSettingsNotApplied'
            : modelRefused ? 'turnModelNotApplied'
            : 'turnPermissionModeNotApplied';
          emit('error', { code: ERROR_CODES.CHAT_ERROR, message: t(`ws.error.${notApplied}`, { reason }), turnUnaffected: true });
        }
      }
    }

    let chatService: ChatEngine;
    if (reuseResident) {
      chatService = residentEngine!;
      log.info(`[RESIDENCY] reusing resident engine for session ${stream.sessionId} (no re-spawn)`);
    } else {
      // Single creation channel (Epic 41 Hard Constraint 4): provider routes FIRST;
      // the codex branch ignores engineMode + the Claude-specific config fields.
      //
      // When the caller omitted permissionMode, resolve it authoritatively from
      // project + global settings — the same override>global>default chain used for
      // engineMode/provider above. The overview/board "run" launchers create a
      // session via startSessionWithPrompt WITHOUT a chat input, so no mode rides the
      // payload; without this the engine constructor hard-defaults to 'default' (Ask),
      // silently ignoring a user whose global default is Bypass. An explicit client
      // value wins. Claude-only (codex ignores permissionMode) so codex sends skip the
      // extra settings read. The reuse branch above deliberately keeps the live
      // engine's current mode on omission (per-session stickiness).
      const resolvedPermissionMode = provider === 'claude'
        ? (permissionMode ?? await projectService.getEffectivePermissionMode(workingDirectory))
        : permissionMode;
      if (provider === 'claude') {
        log.info(`[PERM-TRACE] send-resolve: session=${stream.sessionId}, payload=${permissionMode ?? 'omitted'}, resolved=${resolvedPermissionMode}${permissionMode ? '' : ' (fell back to settings chain — see effective-mode trace)'}`);
      }
      chatService = createChatEngine(provider, engineMode, { workingDirectory, permissionMode: resolvedPermissionMode, cliBinaryPath: effectivePrefs.cliBinaryPath, cliShowThinkingSummaries: effectivePrefs.cliShowThinkingSummaries, cliResumeChoice: effectivePrefs.cliResumeChoice, autoCompactEnabled, planModeBypassBehavior: effectivePrefs.planModeBypassBehavior });
    }
    stream.chatService = chatService;
    stream.engineMode = engineMode;

    // Register a freshly-created SDK engine as resident NOW (before the send) so its
    // callback path skips the turn-end close() and the process survives into the next
    // turn. A fork's assigned id is unknown until re-key, so it is registered there
    // instead (see rekeyStream) — registering under the ORIGINAL key here would clobber
    // the original session's resident entry. A branch/rewind create REPLACES the prior
    // resident (register closes the old one). CLI engines are a feature-detect no-op.
    // Codex engines never register (residency:false — engineMode here is the Claude
    // transmission setting, so the gate alone would wrongly register a codex engine).
    if (provider === 'claude' && !reuseResident && shouldRegisterOnCreate({ engineMode, isFork: !!forkSession })) {
      await engineResidency.register(stream.sessionId, chatService, engineMode, stream.projectSlug ?? sessionProjectMap.get(stream.sessionId));
    }

    // Story 40.1 (Epic 40): issue (idempotent per session) the opaque token that binds this
    // session + project, and inject the loopback MCP endpoint so the engine exposes the
    // `hammoc` MCP server for this turn. Idempotent: a resident SDK engine keeps its turn-1
    // token across turns (the query bakes it once); the CLI re-passes the SAME token every
    // spawn. A missing projectSlug still binds the session (user + bundled snippet scope).
    // MCP injection is strictly ADDITIVE — any failure degrades to "no hammoc MCP server"
    // (graceful degradation, AC3) and must never break the chat send itself.
    // BS-38: engine-neutral. Claude carries it as SDK mcpServers / CLI --mcp-config; Codex
    // as the per-turn thread `config` (mcp_servers.hammoc). Token attribution is identical:
    // the Codex new-thread id and fork id arrive through the same onSessionInit → rekeyStream.
    let hammocMcp: { url: string; token: string } | undefined;
    try {
      // Story 40.5: a fork must NOT share the parent's token — `issueForSession` is
      // idempotent per sessionId and a fork send's stream key is a temp key (web
      // `pending-fork-*`, MCP spawn-fork `mcp-spawn-*`), so the idempotent path would bake the
      // PARENT's token into the fork engine and mis-attribute the fork's first-turn
      // session-scoped tool calls. Mint a DETACHED token instead (parent's reverse
      // pointer untouched); rekeyStream rebinds it to the SDK-assigned fork id at init.
      const mcpToken = forkSession
        ? mcpSessionRegistry.issueDetachedToken({
            sessionId: stream.sessionId,
            projectSlug,
            projectPath: workingDirectory,
          })
        : mcpSessionRegistry.issueForSession(stream.sessionId, {
            projectSlug,
            projectPath: workingDirectory,
          });
      if (forkSession) stream.hammocMcpToken = mcpToken;
      hammocMcp = { url: hammocMcpEndpointUrl(), token: mcpToken };
    } catch (err) {
      log.warn(`Hammoc MCP injection skipped for ${stream.sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Story 41.3: the codex branch assembles MINIMAL options — Claude SDK options
    // (thinking config, maxThinkingTokens, customSystemPrompt, effort mapping,
    // checkpointing) are omitted rather than silently ignored. Story 44.6 opens
    // the CONTEXT fields only (codexCustomInstructions + isBmadProject +
    // displayName → the engine's thread/start developerInstructions assembly).
    // The Claude branch below stays byte-identical to pre-41.3.
    // BS-16 v2: engine-bound prompt = user text + the saved-file path instruction
    // (empty when there is no text attachment). Every engine — SDK, CLI, codex —
    // consumes plain text, so one appended line covers all three; `content`
    // itself remains the display/bookkeeping copy.
    // An attachment-only send (RU-03.3 v2 #27) is the note alone — no blank lines ahead of it.
    // A snippet send also carries the person's screen language (RU-10.2.2 v2 verify16 #31),
    // engine-only on the same principle. It is resolved HERE, per send, not from the
    // connection's language: that one is fixed when the socket connects and goes stale
    // once the person changes the language in Settings.
    let languageNote = '';
    if (sentAsSnippet) {
      let saved: string | undefined;
      try {
        saved = (await preferencesService.readPreferences()).language;
      } catch {
        // No saved choice readable — fall back to the browser's language.
      }
      turnHumanLanguage = resolveHumanLanguage(
        saved,
        stream.senderSocket?.request?.headers?.['accept-language'],
      ) ?? undefined;
    } else if (data.humanLanguage) {
      // An engine-fallback resend of such a send (directly or through the queue): the
      // message arrives as the person's copy, the language beside it (RU-10.2.2 v2 verify17
      // 신규-A). Only a supported language is told.
      turnHumanLanguage = resolveHumanLanguage(data.humanLanguage, undefined) ?? undefined;
    }
    if (turnHumanLanguage) languageNote = buildHumanLanguageNote(turnHumanLanguage);
    const promptWithLanguage = `${content}${languageNote}`;
    const engineContent = textAttachmentNote
      ? (promptWithLanguage.trim() ? `${promptWithLanguage}${textAttachmentNote}` : textAttachmentNote.trimStart())
      : promptWithLanguage;

    // Codex counterpart of the permissionMode resolution above: the chat input
    // ALWAYS sends both policy axes (they have no "Codex config default" pick),
    // so an omitted axis means a launcher without a chat input (overview/board
    // "run" via startSessionWithPrompt). Resolve it from project + global
    // settings instead of letting the engine fall to its pinned floor, which
    // would raise approval prompts for a user whose default is `never`.
    // Model/effort are resolved below (resolveCodexModelEffort — an unsaid axis takes the
    // conversation's pick, one sent at Default stays empty); the service tier stays
    // explicit-only — its absence IS a user pick.
    let codexSandboxPolicy = data.codexSandboxPolicy;
    let codexApprovalPolicy = data.codexApprovalPolicy;
    if (provider === 'codex' && (!codexSandboxPolicy || !codexApprovalPolicy)) {
      const codexDefaults = await projectService.getEffectiveCodexDefaults(workingDirectory);
      codexSandboxPolicy ??= codexDefaults.sandboxPolicy;
      codexApprovalPolicy ??= codexDefaults.approvalPolicy;
    }
    if (provider === 'codex' && data.codexPolicyCap && codexSandboxPolicy && codexApprovalPolicy) {
      // A prompt a tool call chained or scheduled carries the permission of the
      // conversation that left it: never run it wider than that, whatever the
      // target session or the project defaults would allow.
      const capped = clampCodexPolicy(
        { approvalPolicy: codexApprovalPolicy, sandboxPolicy: codexSandboxPolicy },
        data.codexPolicyCap,
      );
      codexApprovalPolicy = capped.approvalPolicy;
      codexSandboxPolicy = capped.sandboxPolicy;
    }
    if (provider === 'codex') {
      // BS-38: the policies this turn actually runs under — the child-permission
      // cap source for this stream (getSessionPermissionMode).
      stream.codexApprovalPolicy = codexApprovalPolicy;
      stream.codexSandboxPolicy = codexSandboxPolicy;
    }
    // What the session init records and broadcasts as the conversation's policy when
    // this turn's is not the conversation's own — read now, before the turn runs.
    const conversationCodexPolicy = provider === 'codex' && !codexPolicyIsConversations(stream, data)
      ? await codexConversationPolicy(projectSlug, isResuming || data.forkSession ? sessionId : undefined, workingDirectory)
      : undefined;

    const chatOptions: ChatOptions & { attachedImagePaths?: string[] } = provider === 'codex' ? {
      ...(isResuming ? { resume: sessionId } : { sessionId }),
      abortController,
      model: codexTurn.model,
      // Story 44.6: Codex context injection — the engine assembles
      // buildCodexInstructions(isBmadProject, codexCustomInstructions) +
      // resolveTemplateVariables(…, displayName) and delivers it on NEW
      // threads only (creation-time immutable upstream).
      codexCustomInstructions: effectivePrefs.codexCustomInstructions,
      displayName: effectivePrefs.displayName,
      isBmadProject,
      // Story 41.4: Codex-native policy axes (validated above; omitted ones
      // resolved from settings just above). Claude branch below ignores both.
      codexSandboxPolicy,
      codexApprovalPolicy,
      // BS-13: reasoning-effort level — deliberately NO server-side enum: the
      // vocabulary is open and per-model (the UI offers catalog levels only),
      // and an invalid value fails the turn with an attributable upstream 400
      // riding the existing double-decoded error path ([observed] 2026-07-17).
      ...(codexTurn.effort ? { codexEffort: codexTurn.effort } : {}),
      // BS-31: service tier — same open-vocabulary posture (no server enum). An
      // unadvertised id is silently dropped upstream ([observed] 2026-10-03:
      // resolves to "unset", no warning, turn runs) — the catalog-gated UI is
      // the guard.
      ...(typeof data.codexServiceTier === 'string' && data.codexServiceTier ? { codexServiceTier: data.codexServiceTier } : {}),
      // BS-14: attachments by reference — the stored absolute paths become
      // `localImage` input items in the engine (the measured wire carrier);
      // inline base64 `images` stays a Claude-SDK vocabulary, never sent here.
      ...(attachedImagePaths.length > 0 ? { attachedImagePaths } : {}),
      // Story 41.5: HEAD fork rides the adapter's thread/fork flow (the guard
      // above already rejected resumeSessionAt/rewind combinations).
      ...(forkSession ? { forkSession: true } : {}),
      ...(hammocMcp ? { hammocMcp } : {}),
    } : {
      ...(isResuming ? { resume: sessionId } : { sessionId }),
      abortController,
      ...(hammocMcp ? { hammocMcp } : {}),
      // SDK mode embeds base64 image blocks directly; CLI mode can't (the PTY is
      // text-only), so it instead receives the on-disk paths resolved above and
      // references them via --add-dir + an explicit prompt instruction. Each engine
      // ignores the other's field, so we only send the one that applies.
      ...(engineMode === 'cli'
        ? (attachedImagePaths.length > 0 ? { attachedImagePaths } : {})
        : { images }),
      // Model, effort, thinking and the advanced settings from preferences —
      // including the ledger-hold watchdog bound, published on the stream just
      // below the literal (Story 47.3 AC3) so the post-turn poller, which runs in
      // the callers and outside this function, is bounded by the SAME number.
      ...claudeTurn.options,
      ...(turnDisallowedTools ? { disallowedTools: turnDisallowedTools } : {}),
      // Story 25.7: conversation branching via resumeSessionAt
      ...(resumeSessionAt ? { resumeSessionAt } : {}),
      // Story 25.11: fork session — create new session from branch point
      ...(forkSession ? { forkSession: true } : {}),
      ...(rewindToMessageUuid ? { rewindToMessageUuid } : {}),
    };

    // Story 47.3 (AC3): hand the poller the SAME bound the engine's ledger hold
    // got, by reading it back off the options rather than resolving it twice. The
    // wait happens in the callers (chat:send / chain drain / spawn), outside this
    // function, so the stream object is how the number reaches them. Read-back
    // rather than assignment-inside-the-literal keeps the derivation single AND
    // provider-scoped: the codex branch above deliberately omits the field (the
    // watchdog is SDK-only), so this stays undefined there and the poller falls
    // back to the shared default — which is the same constant either way.
    stream.backgroundWatchdogMs = chatOptions.backgroundWatchdogMs;

    // Create canUseTool callback for permission & AskUserQuestion handling
    // Promise stays pending if socket disconnected — SDK naturally waits
    const canUseTool: CanUseTool = async (toolName, input, options): Promise<PermissionResult> => {
      // Story 40.2: Hammoc MCP tool classification gate. A read tool (mcp__hammoc__*_list /
      // _read / _status) runs free — allowed here before any prompt logic, so it never surfaces
      // an approval UI in any mode. A side-effect tool returns null and falls through to the
      // EXISTING permission flow below (Ask prompts, Bypass auto-approves) — no new approval UI,
      // no privilege change vs built-in tools. Non-hammoc tools are untouched (regression 0).
      // Pure guard at the very top, before the bypass auto-approve branches; the spike (§22)
      // confirmed MCP calls route through this callback in Ask/Auto. See mcpToolPolicy.
      const mcpAllow = mcpReadFreeGate(toolName, input);
      if (mcpAllow) {
        log.debug(`[canUseTool] ${toolName} classified read (mcp__hammoc__) — allowing free`);
        return mcpAllow;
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

      // SR-A v2 #2: this turn is over (its stream completed) and its resident engine is
      // asking on its own — a detached follow-up. Parked here it could never be answered;
      // it goes to the conversation's live stream, or one opened for it.
      if (stream.status !== 'running') {
        return raiseOutOfTurnRequest(stream, chatService, projectSlug, toolName, input, options);
      }

      // Story 58.2: an unattended runner stream (hammoc_project_ask) has nobody
      // to answer — deny exactly where it would park, without interrupting the
      // turn, so the model carries on and answers without it.
      if (stream.unattended) {
        log.debug(`[canUseTool] ${toolName} on an unattended stream — auto-denied instead of parking`);
        return { behavior: 'deny', message: UNATTENDED_DENY_MESSAGE, interrupt: false };
      }

      const isAskUserQuestion = toolName === 'AskUserQuestion';

      // A script run with a run level never waits for an approval (questions still wait).
      if (stream.denyApprovals && !isAskUserQuestion) {
        log.debug(`[canUseTool] ${toolName} on a run-level runner turn — auto-denied instead of parking`);
        return { behavior: 'deny', message: RUN_LEVEL_DENY_MESSAGE, interrupt: false };
      }
      const runLevelChoice = needsRunLevelChoice(toolName, streamPermissionMode(stream));

      const requestId = options.toolUseID || `perm-${++permissionRequestCounter}`;

      log.debug(`canUseTool called: tool=${toolName}, toolUseID=${options.toolUseID}, requestId=${requestId}`);

      // Emit permission:request (buffered + forwarded to connected socket)
      const request = {
        id: requestId,
        sessionId: sessionIdRef.current || '',
        toolCall: { id: requestId, name: toolName, input },
        requiresApproval: true,
        // CLI engine emits no tool:call, so a normal-tool permission has no tool card to
        // attach to — tell the client to render it as an independent card. AskUserQuestion
        // already renders independently (client keys off the tool name), so exclude it.
        // Codex: the approval request PRECEDES the commandExecution item (its tool card
        // arrives only after accept), so it likewise has no card to attach to.
        // A run-level choice is always its own card — it offers the level, not a plain allow.
        standalone: ((engineMode === 'cli' || provider === 'codex') && !isAskUserQuestion) || runLevelChoice,
        ...(runLevelChoice ? { runLevelChoice: true } : {}),
      } as PermissionRequest;
      emit('permission:request', request);

      // Notify via Telegram if no screen is viewing the conversation (or alwaysNotify enabled).
      // Owed instead when someone is viewing — re-judged on every screen-report change (SR-A v2 #18).
      const notice = () => notificationService.notifyInputRequired(
        stream.sessionId,
        toolName,
        isAskUserQuestion ? formatAskQuestionPrompt(input as Record<string, unknown>) : `${toolName}`,
        conversationNoticeContext(stream, projectSlug),
      );
      const notifiedNow = notificationService.shouldNotify(viewerPresence.countViewing(stream.sessionId));
      if (notifiedNow) notice();

      // Story 35.1: pause the inactivity timer for the input-wait. Waiting on a human
      // (permission approval / AskUserQuestion selection) is by-design indefinite —
      // "respond when you can" — so the activity-based timeout must not fire here. Stop
      // it on the way in; the finally below resumes it on EVERY exit path. Generation-hang
      // detection is unaffected: the timer still governs all activity outside this wait.
      permissionWaits++;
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
            toolName,
            requestedAt: Date.now(),
            request,
            ...(notifiedNow ? {} : { owedNotice: notice }),
          });
          notifyDecisionsChanged();
          scriptRunnerHub.notifySessionChange(stream.sessionId);
          if (isAskUserQuestion) emitQuestionChange(sessionIdRef.current || '', true);
          // 2026-10: a runner-driven stream reports the park to the script
          // runner's host (ownership registration + turn-clock stop).
          stream.onPermissionPark?.(requestId);
        });

        if (isAskUserQuestion) return askUserQuestionResult(input, userResponse);

        if (runLevelChoice) {
          return settleRunLevelChoice(sessionIdRef.current || stream.sessionId, toolName, input, userResponse);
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
        // disabled for the rest of the turn. Another wait still open keeps the pause.
        permissionWaits = Math.max(0, permissionWaits - 1);
        permissionWaiting = permissionWaits > 0;
        resetTimeout('permission-resolved');
        // 2026-10: mirror of onPermissionPark — every exit path settles the
        // runner host's wait state (approve, deny, abort-settlement alike).
        stream.onPermissionSettle?.(requestId);
        scriptRunnerHub.notifySessionChange(stream.sessionId);
      }
    };

    // ISSUE-145: parked human-input wait probe for the engine's bounded
    // background holds (tracker grace / ledger inactivity). Story 35.1 already
    // makes this wait indefinite for the inactivity timer (permissionWaiting)
    // and the residency sweep (pendingPermissions) — this hands the SAME rule
    // to the third layer, whose 2h expiry otherwise ends the turn and settles
    // the parked question as an auto-deny the user never made. Both signals
    // are checked: permissionWaiting is set a beat before the promise parks.
    const humanWaitSource = () => permissionWaiting || stream.pendingPermissions.size > 0;

    // Activity-based timeout: resets on every SDK callback event
    // Prevents cancellation while SDK is actively working (e.g., large Write input streaming)
    // Timeout value from preferences (with env var override): inside the shared 5s–30min range
    // as it is, else the default — the same resolver the settings screen shows.
    const timeoutMs = resolveChatTimeoutMs(effectivePrefs.chatTimeoutMs ?? config.chat.timeoutMs);
    // CLI mode has NO inactivity timeout. The activity-based timeout is an SDK-mode safeguard
    // against a silently-stalled query; in CLI mode it does more harm than good — a turn can be
    // legitimately quiet (deep thinking, a long tool run) yet the spinner stops repainting, so the
    // timer would abort healthy work. The genuine stuck case it used to (slowly, confusingly) catch
    // is now handled directly: the usage-limit notice is detected on the PTY and fails the turn
    // immediately (cliChatEngine.detectUsageLimit), and a crashed REPL surfaces via pty.onExit.
    // Anything else ends via end_turn or the user's Stop button. So CLI never arms the timer.
    // Codex turns are exempt too (this REVERSES the earlier "Codex streams
    // notification activity like SDK mode, so the timer applies" stance).
    // Production 2026-09-07: all three timer firings that month were Codex
    // turns whose app-server process was ALREADY dead at the stop decision
    // ([STOP] liveness=absent) — the timer was the only thing noticing, five
    // minutes late, surfaced to the user as "the turn suddenly died". Both
    // halves of the CLI rationale now hold for Codex: the genuine stuck case
    // is caught at the source (codexChatEngine fails the turn the moment the
    // app-server exits mid-turn — the waitForExit gate), and a long quiet
    // stretch is legitimate work (a command running with no output emits NO
    // notification at all, unlike the SDK engine's stream). A live-but-wedged
    // app-server is the user's Stop button, exactly as in CLI mode.
    const noInactivityTimer = (provider === 'claude' && engineMode === 'cli') || provider === 'codex';
    let lastResetSource = 'initial';
    const resetTimeout = (source?: string) => {
      if (noInactivityTimer) return; // CLI mode / Codex: no inactivity timeout (see above)
      if (timerDisposed) return; // turn already ended — never re-arm
      // Story 35.1: while awaiting user input (permission / AskUserQuestion) the timer
      // is paused — ignore every activity-driven reset (onActivity, raw PTY frames,
      // compact/retry) so the wait stays indefinite. canUseTool clears the pause and
      // calls this once to re-arm when the user responds.
      // Same for pending background tasks: the engine's silence is by-design there.
      // humanWaitSource also sees a card parked on this stream from outside its own callback —
      // an ended turn's follow-up request raised here (SR-A v2 #2): that wait is a person's too.
      if (humanWaitSource() || backgroundTasksPending) return;
      if (source) lastResetSource = source;
      if (timeoutId) clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        // Such a card does not clear the armed timer the way this turn's own park does.
        if (humanWaitSource()) return;
        log.warn(`TIMEOUT FIRED after ${timeoutMs}ms inactivity (last reset by: ${lastResetSource})`);
        // Story 38.7: on a resident SDK engine the per-turn abortController does not
        // reach the reused live query and processStream never polls it, so a hard abort
        // cannot stop a stuck turn-2+ generation — route the timeout through interrupt()
        // (the same primitive as Stop). Mark `timedOut` so the interrupt error result is
        // suppressed, a timeout error is surfaced, and the engine is evicted (fresh
        // resume next send). The CLI / not-yet-created path still hard-aborts (where the
        // abort IS wired and the catch below emits the timeout error).
        // Story 47.2 (AC1, design decision 10): `engineAlive: true` is deliberate, NOT an
        // oversight. This call does not choose the stop primitive — requestTurnStop below
        // does that, with the real liveness value. What it decides is the turn's LABEL,
        // and `timedOut` is the only input that makes classifyTurnOutcome record a
        // timeout: a hard-abort reason of 'timeout' is not user-intent vocabulary either,
        // so a turn that lost the label is filed as success/error instead
        // (sessionTurnLedger.ts). Letting liveness reach this question would therefore
        // mislabel every dead-engine timeout. The label keeps exactly today's condition —
        // "is this an interrupt-routable engine?" — so the delta here is zero.
        if (resolveStopStrategy({ engineMode, canInterrupt: !!stream.chatService?.interrupt, engineAlive: true }) === 'interrupt') {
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
    // A second engine turn inside this send — the auto-compact recovery's retry of the
    // original message, after the /compact turn's own result disposed the timer above —
    // is a turn of its own and gets hang detection back (RU-01.2.1 v2 #17). Its result
    // disposes the timer again.
    const rearmTimerForNextEngineTurn = (source: string) => {
      timerDisposed = false;
      resetTimeout(source);
    };
    // Arm at turn start. (Per-turn arm across a resident process is Story 38.5; today
    // the engine is one turn per instance, so turn start == handleChatSend start.)
    resetTimeout('initial');
    // A card raised on this turn from outside canUseTool re-arms through this (SR-A v2 verify5 신규-A).
    stream.resumeInactivityTimer = resetTimeout;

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
    const { callbacks, sessionIdRef, finishTurn } = buildStreamCallbacks(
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
        // RU-01.1.1 v2 #12: a tool result after a stop is the engine's filler — the
        // call is recorded as unanswered, not as failed. Story 38.3 / 38.7: the
        // stopped turn's `error_during_execution` result (a Stop's interrupt, or an
        // inactivity timeout's — surfaced as a proper timeout error below) is the
        // intended stop, so the builder swallows it — no spurious error card.
        turnStopped: () => !!stream.userInterrupted || !!stream.timedOut,
        backgroundTracker,
        engineMode,
        // Story 41.4: ride the birth/resume events so live viewers learn the
        // session's engine identity without a list fetch.
        provider,
        // The main-response end is marked by this function's callers, and only
        // after a successful send (see the chat:send finally).
        callerMarksMainEnded: true,
        // The turn-end notice: judged by viewer presence; a Stop is not a natural
        // finish (Story 38.3); an error RESULT — the Claude SDK ends a usage-limit,
        // overload or billing death as a result, not a throw — is reported as an
        // error like the thrown failures of the other engines (RU-01.2.1 v2 #22,
        // notification matrix N-07), never as "response complete". A runner's step
        // sends neither (RU-13.3 v2 #23 — N-13: the run reports once, as a run); both
        // link the conversation (#22) and name a schedule firing (#24).
        completeNotice: (response) => {
          if (stream.runnerTurn || stream.userInterrupted) return;
          if (response.isError) {
            noticeTurnError(stream, response.lastMessage || response.content || t('ws.error.engineTerminated'), projectSlug);
          } else if (shouldNotifyComplete(false, notificationService.shouldNotify(viewerPresence.countViewing(stream.sessionId)))) {
            notificationService.notifyComplete(stream.sessionId, response.lastMessage, stream.lastUserMessage, conversationNoticeContext(stream, projectSlug));
          }
        },
      },
      {
        onCallbackActivity: (source) => resetTimeout(source),
      },
    );
    // Same object survives the wrapper reassignments below — the post-turn
    // background wait re-broadcasts follow-up records through it.
    stream.streamCallbacks = callbacks;
    finishMcpTurn = finishTurn;

    // Track whether SDK has started producing user-visible output.
    // Used to guard resume-retry: if output was already emitted, retrying
    // would cause duplicate content / tool side-effects.
    let hasEmittedOutput = false;
    const origOnSessionInit = callbacks.onSessionInit;
    callbacks.onSessionInit = (sid, turnMetadata) => {
      hasEmittedOutput = true;
      // The record and the broadcast (the screen's controls) both take the
      // conversation's policy, not a foreign/runner turn's (codexPolicyIsConversations).
      const metadata = withConversationCodexPolicy(turnMetadata, conversationCodexPolicy);
      // Story 41.3 (Task 7.5): upsert the codex session record the moment the
      // threadId is known so the record exists even if the turn crashes
      // mid-flight. Single-writer invariant: through SessionService only.
      // `model` here is the turn's explicit selection — the payload's, or the
      // conversation's pick for a turn that said nothing (resolveCodexModelEffort);
      // empty for an axis sent at Default — recorded for selector re-seed on re-entry.
      // `codexEffort` (BS-13) rides the same explicit-only rule;
      // `codexServiceTier` (BS-31) is last-turn (absent ⇒ record cleared).
      if (provider === 'codex') {
        sessionService.upsertCodexSessionEntry(projectSlug, sid, listedPromptOf(content, rawImages), chatOptions.model, chatOptions.codexEffort, chatOptions.codexServiceTier, metadata?.codexSettings).catch((err) => {
          log.warn(`Failed to upsert codex session entry: ${sid}`, err);
        });
      } else if (turnClaudeSelection) {
        // Claude mirror of the codex record: the turn's EXPLICIT pick is parked here
        // at the resolved sid and folded into sessions-index by the turn-end
        // updateSessionIndex (no dedicated index write — sessionSelectionLedger
        // documents why).
        noteSessionSelection(projectSlug, sid, turnClaudeSelection);
      }
      origOnSessionInit?.(sid, metadata);
    };

    // Defer completion until JSONL is flushed — keeps client in streaming state.
    // Usage data is stored and included in stream:complete-messages. The base
    // callback still runs (RU-01.2.1 v2 #7): it is the one producer of
    // `message:complete` — the turn boundary the direct-command rescue (BS-19)
    // reads from the buffer — and it closes the turn's MCP call observations; the
    // client does not end streaming on it (stream:complete-messages does).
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
      if (response.usage) stream.deferredUsage = response.usage;
      // message:complete, context:usage, the turn-end notice (completeNotice above)
      // and the MCP turn end.
      _baseOnComplete?.(response);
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
        // RU-03.1 v2 #32: the wait's own elapsed time, so the card's clock does not
        // restart when a follow-up lowers and raises it while the same work runs.
        ...(state.waitingElapsedMs !== undefined ? { waitingElapsedMs: state.waitingElapsedMs } : {}),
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
        message: withCodexModelHint(sdkError),
      });

      // Notify via Telegram if no screen is viewing the conversation (or alwaysNotify enabled)
      noticeTurnError(stream, sdkError.message, projectSlug);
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
      // RU-02 v2 verify11 신규-A: the server's shutdown closed the engine — an intended teardown.
      if (!abortController.signal.aborted && !stream.userInterrupted && !stream.serverClosing) {
        log.error(`SDK stream ended without a result message: sessionId=${stream.sessionId}`);
        const msg = t('ws.error.engineTerminated');
        emit('error', { code: ERROR_CODES.CHAT_ERROR, message: msg });
        noticeTurnError(stream, msg, projectSlug);
        // BS-46: an engine that died without answering — the other engine may.
        if (!stream.runnerTurn) {
          routeFailedTurn(stream, { projectSlug, workingDirectory, provider, content, images: rawImages, humanLanguage: turnHumanLanguage, failure: { kind: 'engine-terminated' }, lang });
        }
      }
      return true;
    };

    // Story 50.3 fix: whether the turn's FINAL result was an error. The SDK
    // path ends a limit/transient death as an error RESULT (no throw), which
    // used to fall through to the success line below and reset the transient
    // retry streak — making the consecutive-retry cap unreachable.
    let resultWasError = false;
    /**
     * The final result of the send — whichever attempt produced it (the first send,
     * the auto-compact retry, the resume-less retry) — settles here: whether the turn
     * ended in an error result (the success record below reads it), and the error
     * result's engine fallback / limit auto-resume (RU-01.2.1 v2 #8 — the retries used
     * to skip both and count an error result as a success).
     */
    const settleFinalResult = (r: { isError?: boolean; apiErrorCode?: string; content?: string; startupFailure?: { reason: string; message: string } }): void => {
      resultWasError = !!r.isError;
      // SR-B v2 verify 신규-1: a person's stop (Stop, a queue-panel remove / clear) reaches
      // an SDK turn as an interrupt, which ends it in an error result too. That turn did
      // not fail — the drain must not file its item as a failure (the fallback and the
      // auto-resume below exclude the same stop). A timeout stop is a failure and stays one.
      stream.endedInErrorResult = resultWasError && !stream.userInterrupted;
      stream.startupFailure = stream.endedInErrorResult ? r.startupFailure : undefined;
      // RU-01.1.1 v2 #16: the engine took an interjection the turn then ended without
      // answering (a hold's bound expired on the earlier reply) — the turn end's card
      // (reportDroppedSteers); the turn's outcome stays the reply it ended with.
      unansweredTakenSteers = !r.isError && !abortController.signal.aborted && !stream.userInterrupted
        ? chatService.lastTurnUnansweredSteers ?? 0
        : 0;
      // Story 50.3: SDK-path limit death. The synthetic rate_limit assistant frame
      // ends the turn as an error RESULT (not a throw), and by this point the turn's
      // end-state is final. Fire-and-forget: the trigger must not change this
      // path's timing or events. 'rate_limit' books at the limit's reset (AC1);
      // 'overloaded' (529 family) has no knowable heal instant so it books the
      // trigger's flat 5-minute retry instead. Other codes (billing_error, …)
      // don't heal with time at all and stay excluded.
      // ISSUE-161: never for a runner turn — the runner books its own resume
      // (runnerLimitResumeObserver); a session "continue" would be a second,
      // machine-fired turn on the runner's session.
      // BS-46: the engine fallback sees the failure first — the auto-resume is booked
      // only when the message did not go to the other engine.
      if (!stream.runnerTurn && r.isError && !abortController.signal.aborted && !stream.userInterrupted) {
        const limitish = r.apiErrorCode === 'rate_limit' || r.apiErrorCode === 'overloaded';
        const apiErrorCode = r.apiErrorCode;
        const noticeText = r.content || '';
        const failedSessionId = stream.sessionId;
        routeFailedTurn(
          stream,
          {
            projectSlug, workingDirectory, provider, content, images: rawImages, humanLanguage: turnHumanLanguage, lang,
            // RU-01.2.1 v2 #45: a refused start is its own kind — the same on a new and a resumed conversation.
            failure: r.startupFailure ? { kind: 'startup-refused' } : { kind: 'api-error', code: apiErrorCode },
          },
          limitish
            ? () => limitAutoResumeService.maybeScheduleAutoResume({
              kind: 'session',
              provider,
              projectSlug,
              workingDirectory,
              sessionId: failedSessionId,
              noticeText,
              errorKind: apiErrorCode === 'rate_limit' ? 'usage-limit' : 'transient',
            })
            : undefined,
        );
      }
    };
    try {
      // SR-A v2 #1: a stop that arrived during this turn's setup (the awaits between the
      // stream going 'running' and this line) found no engine to interrupt, or an idle
      // reused one whose interrupt reaches nothing — it only raised the outcome flag / the
      // abort signal. A freshly created engine honors that signal at query creation, but a
      // reused resident engine's live query was never wired to this turn's controller and
      // would run the whole turn. Honored here, synchronously before the send, for both.
      if (stream.userInterrupted || stream.timedOut) {
        if (!abortController.signal.aborted) abortController.abort(stream.timedOut ? 'timeout' : 'user-abort');
      }
      if (abortController.signal.aborted) throw new AbortedError();
      const sendResult = await chatService.sendMessageWithCallbacks(engineContent, callbacks, chatOptions, canUseTool, (messageType: string) => {
        resetTimeout(`raw:${messageType}`);
      }, generationProgressCb, cliPhaseCb, screenFrameCb, mirrorThrottleMs, backgroundTracker, (mode) => {
        emit('permission:mode-change', { mode, sessionId: sessionIdRef.current || undefined });
      }, undefined, humanWaitSource);
      resultWasError = !!sendResult.isError;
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
      // RU-01.2.1 v2 #45: nor is an engine that refused to start (a broken config file,
      // a refused org config) — no session callback comes, so it looked like a failed
      // resume and the engine's explanation was swapped for a placeholder. Retrying meets
      // the same refusal; its held result card (the engine's words) is the turn's card.
      if (shouldRetryResumeAfterError({ isError: !!sendResult.isError, isResumeAttempt, aborted: abortController.signal.aborted, userInterrupted: !!stream.userInterrupted, hasEmittedOutput, startupRefused: !!sendResult.startupFailure })) {
        log.info(`[RESUME-RETRY] SDK returned error result while resuming, converting to thrown error for retry. result="${(sendResult.content || '').slice(0, 200)}"`);
        throw new Error(sendResult.content || 'Resume returned error result');
      }
      // Story 25.7: warn client if file rewind failed (non-fatal)
      if (chatService.rewindWarning) {
        emit('error', { turnUnaffected: true, code: 'REWIND_WARNING', message: chatService.rewindWarning });
      }
      // Resume succeeded or non-resume — flush any gated events
      ungateCallbacks();
      if (gatedResultError) origOnResultError?.(gatedResultError as never);
      if (gatedComplete) origOnComplete?.(gatedComplete as never);

      // The resume-retry above either threw (never reaches here) or declined — the
      // turn's end-state is final.
      settleFinalResult(sendResult);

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
          emit('permission:mode-change', { mode, sessionId: sessionIdRef.current || undefined });
        }, undefined, humanWaitSource);
        if (failIfEndedWithoutResult(compactResult)) {
          return false;
        }
        // Retry the original message after compaction
        log.info(`[AUTO-COMPACT] compaction done, retrying original message: sessionId=${sessionId}`);
        rearmTimerForNextEngineTurn('auto-compact-retry');
        const compactRetryResult = await chatService.sendMessageWithCallbacks(engineContent, callbacks, chatOptions, canUseTool, (messageType: string) => {
          resetTimeout(`retry:${messageType}`);
        }, generationProgressCb, cliPhaseCb, screenFrameCb, mirrorThrottleMs, backgroundTracker, (mode) => {
          emit('permission:mode-change', { mode, sessionId: sessionIdRef.current || undefined });
        }, undefined, humanWaitSource);
        if (failIfEndedWithoutResult(compactRetryResult)) {
          return false;
        }
        settleFinalResult(compactRetryResult);
      // Recover a conversation-less Claude stub by retrying without resume.
      // Guards:
      //  1. Only when resuming (not a fresh session send)
      //  2. Skip if intentionally aborted (user-abort / another-client / timeout)
      //  3. Skip if SDK already emitted output (onSessionInit fired) — retrying would duplicate side-effects
      //  4. Skip for non-session errors (rate-limit / auth / network / service-unavailable)
      } else if (
        provider === 'claude'
        && isResumeAttempt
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
        const retryResult = await chatService.sendMessageWithCallbacks(engineContent, callbacks, retryOptions, canUseTool, (messageType: string) => {
          resetTimeout(`raw:${messageType}`);
        }, generationProgressCb, cliPhaseCb, screenFrameCb, mirrorThrottleMs, backgroundTracker, (mode) => {
          emit('permission:mode-change', { mode, sessionId: sessionIdRef.current || undefined });
        }, undefined, humanWaitSource);
        if (failIfEndedWithoutResult(retryResult)) {
          return false;
        }
        settleFinalResult(retryResult);
      } else {
        // Not retrying — flush gated error events before re-throwing
        ungateCallbacks();
        if (gatedResultError) origOnResultError?.(gatedResultError as never);
        if (gatedComplete) origOnComplete?.(gatedComplete as never);
        throw sendError;
      }
    }
    turnSucceeded = true; // Story 38.7: clean end → keep the engine resident (see finally)
    // A completed turn breaks the transient-retry streak (the retry cap's only
    // reset) — but ONLY a genuinely clean one. A turn whose result was an
    // error (rate_limit/overloaded/billing) reaches this line too on the SDK
    // path, and resetting the streak here let an overnight 529 outage retry
    // forever past the user's cap.
    if (!resultWasError) {
      limitAutoResumeService.noteTurnSuccess('session', stream.sessionId);
    }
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

    const writerLockThread = provider === 'codex' && sdkError.code === SDKErrorCode.CODEX_WRITER_LOCKED
      ? codexWriterLockThreadId(sdkError.message)
      : null;
    if (writerLockThread) {
      // RU-08 v2 #19: another program holds the conversation — name it and offer
      // to end it, instead of the generic card with the upstream text.
      const card = await codexWriterLockCard(stream, writerLockThread, sdkError.message, t);
      // The lock refused the engine's opening of the conversation (thread/resume), so
      // the message never reached the Codex record — the turn-end reload takes its
      // bubble away. It is a send that reached nothing, after its bubble was shown:
      // the sending tab gets its text back like any refusal before the turn (RU-01.2.1
      // v2 verify38 #52), with or without the card's resend — the kept copy lives in
      // memory for 30 minutes only. A resent send refused again comes back to the tab
      // that resent it; the input box takes back what the card resends, so the text
      // never sits there twice. Not `refusedBeforeTurn`: a person's send is no drain item.
      emitUnsent({ code: ERROR_CODES.CHAT_ERROR, message: card.message, codexWriterLock: card.info });
    } else {
      emit('error', {
        code: ERROR_CODES.CHAT_ERROR,
        message: withCodexModelHint(sdkError),
      });
    }
    // Story 50.3: CLI-path limit death — the engine ends a limit turn by THROW
    // (screen scrape → SDKError), and rate-limit is on the resume-retry skip list,
    // so reaching this catch means the turn ended as an error for good. Chain-drain
    // and spawn turns funnel through this same function, so these two anchors cover
    // the whole bare-session family. Corroboration gated upstream in cliChatEngine
    // (a refuted scrape never kills the turn — AC5 by inheritance).
    // BS-46: the engine fallback sees the failure first (auto-resume only when it stays).
    if (!stream.runnerTurn) {
      const failedSessionId = stream.sessionId;
      routeFailedTurn(
        stream,
        {
          projectSlug, workingDirectory, provider, content, images: rawImages, humanLanguage: turnHumanLanguage, lang,
          failure: {
            kind: 'thrown',
            code: sdkError.code,
            ...(sdkError.code === SDKErrorCode.RATE_LIMIT_EXCEEDED && classifyLimitNotice(sdkError.message) === 'transient' ? { transient: true } : {}),
          },
        },
        sdkError.code === SDKErrorCode.RATE_LIMIT_EXCEEDED
          // classifyLimitNotice: the CLI scrape codes both the usage cap and the
          // transient "API Error: …" family (529 Overloaded etc.) as RATE_LIMIT_EXCEEDED;
          // the notice's framing tells them apart (transient → flat 5-min retry).
          ? () => limitAutoResumeService.maybeScheduleAutoResume({
            kind: 'session',
            provider,
            projectSlug,
            workingDirectory,
            sessionId: failedSessionId,
            noticeText: sdkError.message,
            errorKind: classifyLimitNotice(sdkError.message),
          })
          : undefined,
      );
    }
    return false;
  } finally {
    // An error notice held for an engine fallback decision that never came (the turn
    // ended on a path that routes nothing — an abort, a timeout): sent as it is.
    flushPendingErrorNotice(stream);
    // RU-01.1.1 v2 #12: calls still open when the turn ends — on a throw, an abort or
    // a stop — are recorded as unanswered; the result callbacks already flushed theirs.
    finishMcpTurn?.();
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

    // Story BS-32 / RU-01.1.1 v2 #16: the turn's dropped steers, then its unanswered-steer
    // card — before the turn-end messages (a runner spawn leg's SpawnedTurn settles only
    // after this finally).
    reportDroppedSteers(stream, unansweredTakenSteers, lang);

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
          // Another conversation's live transcript is never a phantom, whatever it
          // holds so far (a turn started in this project while this one ran).
          if (activeStreams.has(file.slice(0, -'.jsonl'.length))) continue;
          try {
            const raw = readFileSync(filePath, 'utf8');
            // A phantom is identified by what it IS — nothing but file-history-snapshot
            // records — not by what it lacks: a conversation another tab, a spawn or a
            // schedule began meanwhile starts with records of other kinds (queue-operation,
            // ai-title …) before its first user record, and "no user / assistant record"
            // deleted it (RU-01.2.1 v2 #1). An unparsable line keeps the file.
            const records = raw.split('\n').filter((line) => line.trim() !== '');
            const onlyCheckpoints = records.length > 0 && records.every((line) => {
              try { return (JSON.parse(line) as { type?: unknown }).type === 'file-history-snapshot'; } catch { return false; }
            });
            if (onlyCheckpoints) {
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
    // RU-01.1.1 v2 #13: a stop ends a hold at once and leaves the same parked read,
    // so the flag above also means "a stop ended the hold" — both lines it drives
    // below name that cause then, not an expiry.
    const holdStopped = stream.userInterrupted || stream.timedOut;

    // Story 47.3 (AC2), amended 2026-09-16: the SAME expiry that evicts also
    // CONDEMNS this turn's background-task LEDGER — the ledger, no longer the
    // tasks. chatService.close() now hands the engine's surviving process tree to
    // the post-turn background view (ISSUE-134) instead of reaping it: the work
    // lives on, visible and stoppable per task. What has NOT changed is that no
    // completion notice can reach THIS turn — the engine that would inject it is
    // gone — so waiting out a second full-watchdog window bought nothing, and the
    // notices a later boot injects come with a synthetic result riding 21-28ms
    // behind each (Story 47.1 §29(d)). Dropping the ledger here still cuts that
    // stale-result loop at its source (47.1's `discardIfBeforeAnchor` in
    // streamHandler defends the same input downstream; neither half closes the
    // epic's cycle alone).
    //
    // The predicate is the expiry flag ALONE — deliberately not the eviction
    // branch's extra conditions below (`engineMode === 'sdk'`, the residency
    // identity peek). The hand-off is armed by exactly one `if`
    // (chatService.close), and any condition added here that it does not share
    // would resurrect "handed it over, still waiting for it" inside the
    // difference.
    //
    // Placed in handleChatSend's `finally`, this single site covers all three
    // browser wait entries — chain drain, MCP spawn turn and chat:send — because
    // every one of them awaits this function before its own markMainEnded()/wait
    // gate. The queue runner does not pass through here and carries its own copy.
    if (holdExpired) {
      const dropped = stream.backgroundTracker?.abandonPending() ?? [];
      if (dropped.length > 0) {
        log.warn(
          `[BG-WAIT ${stream.sessionId.slice(0, 8)}] ${holdStopped ? 'a stop that ended the background hold' : 'tracker-hold expiry'} condemned this turn's background tasks — dropping the ledger instead of waiting for notices that cannot come: [${dropped.join(', ')}]`,
        );
      }
    }

    if ((!turnSucceeded || holdExpired) && stream.chatService && stream.engineMode === 'sdk') {
      if (engineResidency.peek(stream.sessionId) === stream.chatService) {
        if (holdExpired && turnSucceeded) {
          log.info(`[RESIDENCY] evicting after ${holdStopped ? 'a stop ended a background hold' : 'tracker-hold grace expiry'}: sessionId=${stream.sessionId} (parked read on the shared iterator must not survive into the next turn)`);
        }
        void engineResidency.remove(stream.sessionId);
      }
    }
  }
}
