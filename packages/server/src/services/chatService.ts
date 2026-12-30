import { query, type Query, type Options, type SDKMessage, type SDKUserMessage, type CanUseTool, type RewindFilesResult, type SlashCommand as EngineSlashCommand, type McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type {
  ChatServiceConfig,
  ChatOptions,
  ChatResponse,
  PermissionMode,
  StreamCallbacks,
  ImageAttachment,
  EngineCapabilities,
  SessionMcpReloadResponse,
} from '@hammoc/shared';
import { correctContextWindow, resolveEffectiveModel, effectiveModelIs1M, hasNative1MSuffix, stripNative1MSuffix } from '@hammoc/shared';
import {
  engine1MOptions,
  isEngine1MOffRefusal,
  isUnavailableForAccountRefusal,
  learnEngine1MDisabled,
  learnModel1MUnavailable,
} from '../utils/engine1MContext.js';
import path from 'path';
import fs from 'fs/promises';
import { randomUUID } from 'node:crypto';
import { InvalidPathError, parseSDKError } from '../utils/errors.js';
import { encodeClaudeProjectSlug } from '../utils/claudeProjectSlug.js';
import { resolveBundledBinaryPath } from '../utils/bundledBinaryModelSupport.js';
import { StreamHandler, type StopSnapshotSource, type SteerSource } from './streamHandler.js';
import { backgroundTaskService } from './backgroundTaskService.js';
import type { ProcIdentity } from '../utils/engineProcessReaper.js';
import { noteEngineLaunched } from './orphanEngineCleanup.js';
import { SessionService } from './sessionService.js';
import { rewindSessionFiles } from './fileRewind.js';
import { buildSystemPrompt, resolveTemplateVariables } from './workspaceContext.js';
import type { ChatEngine, QueryCreationParams } from './chatEngine.js';
import { PromptQueue } from './promptQueue.js';
import { HookEventBridge, type StopGuardEvaluator } from '../handlers/hookBridge.js';
import { HAMMOC_MCP_SERVER_NAME } from './hammocMcpService.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('chatService');

/** A steer id the client may supply (Story BS-32) — it becomes the engine's message id. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * RU-01.2.1 v2 verify18 #43: how long a stop waits on the engine to answer for a queued
 * steer it is asked to withdraw. An engine parked on an approval answers at once (5 ms,
 * probe-bs26 d5); the bound only keeps a stop from waiting on one that never answers —
 * running out of it leaves the steer withdrawn (verify19 #43 신규-T).
 */
export const STEER_WITHDRAW_TIMEOUT_MS = 2_000;

/**
 * The engine's own scheduler — never handed to a Hammoc session (sdk-upstream-issues §36).
 *
 * A wakeup or cron job fires the moment the engine goes idle, which is right after
 * the turn Hammoc was streaming ends, and starts a turn by itself. The resident
 * engine is alive for it but nothing consumes the stream: the turn runs unseen, its
 * AskUserQuestion lands on the finished turn's canUseTool (unanswerable), and a
 * runner that already moved on gets its next iteration's work done twice
 * (production 2026-10-09). The jobs also live only in the engine process, so an
 * idle/LRU eviction drops them without a trace. Measured over 2026-09-13..10-09:
 * all 14 wakeups that fired ran outside any Hammoc turn, and none was a user's
 * `/loop` — the model set them as fallbacks for background notices Hammoc already
 * delivers. Deferred work goes through Hammoc's prompt schedule / script runner;
 * `/loop` (which drives these tools) is hidden from the palette in commandService.
 */
const ENGINE_SCHEDULER_TOOLS = ['ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList'];

/** How often {@link ChatService.isLive} re-verifies the engine's identity (pid reuse) in the background. */
const ENGINE_IDENTITY_RECHECK_MS = 10_000;

/** ISSUE-192: how long an MCP reload waits for one server's reconnect before reporting it as it stands. */
const MCP_RECONNECT_TIMEOUT_MS = 20_000;

/**
 * How long an engine's `status: compacting` declaration keeps counting as life
 * (RU-01.1.1 v2 #11). Compaction is one summarization request the engine streams
 * internally without surfacing anything, so its silence is legitimate — but a
 * frozen compaction must still reach the inactivity timeout. 10 minutes is the
 * engine's own default ceiling for one API request (API_TIMEOUT_MS).
 */
export const COMPACTION_LIVENESS_CEILING_MS = 600_000;

/**
 * How long one declared hook (`hook_started` until its `hook_response`) keeps
 * counting as life (RU-01.1.1 v2 verify5 신규-D). A configured command hook runs
 * with the engine silent, so the declaration stands in for the engine's own
 * signal — up to the engine's default timeout for one command hook (10 minutes),
 * after which a stuck engine must still reach the inactivity timeout.
 */
export const HOOK_LIVENESS_CEILING_MS = 600_000;

// Intentionally duplicated in streamHandler.ts for file independence
function extractContextWindow(modelUsage?: { [model: string]: { contextWindow: number } }): number {
  if (!modelUsage) return 0;
  const windows = Object.values(modelUsage).map(m => m.contextWindow);
  return windows.length > 0 ? Math.max(...windows) : 0;
}

/**
 * ChatService - Wrapper for Claude Agent SDK
 * Handles communication with Claude Code through the official SDK
 */
export class ChatService implements ChatEngine {
  private workingDirectory: string | undefined;
  private permissionMode: PermissionMode;
  private allowedTools: string[];
  private disallowedTools: string[];
  /** Auto-compaction master switch (both engines). Mirrors the autoCompactEnabled preference; default true. */
  private autoCompactEnabled: boolean;
  /**
   * The persistent SDK query. Epic 38: created ONCE (lazily on the first send)
   * and kept alive for the session — NOT recreated per turn — so the control
   * channel stays open for post-result hooks. `null` before the first send and
   * after `close()`; `interrupt()`/`setPermissionMode()` reach it between turns.
   */
  private currentQuery: Query | null = null;
  /**
   * ISSUE-192: the MCP servers Hammoc gave the live query at its creation (its own server). A
   * `setMcpServers` payload replaces the host's whole dynamic set — one that omits a server removes
   * it (measured) — so every reload re-sends these.
   */
  private hostMcpServers: Record<string, McpServerConfig> = {};
  /** ISSUE-192: the servers the last reload attached — the host's, re-sent or dropped by the next one. */
  private reloadAttachedMcp = new Set<string>();
  /** ISSUE-192: reloads of one engine run one after another (each reads what the previous attached). */
  private mcpReloadChain: Promise<unknown> = Promise.resolve();
  /** Single iterator over the persistent query — each turn consumes one slice of it. */
  private sessionIterator: AsyncIterator<SDKMessage> | null = null;
  /**
   * The read on {@link sessionIterator} in flight, kept on the ENGINE rather than
   * the turn (RU-01.1.1 v2 #13-②). A stop that ends a background hold leaves one
   * pending; reads on one iterator are answered in order, so a second read
   * started beside it would let it take the next turn's first message. The next
   * turn continues this read instead (see readEngine).
   */
  private engineRead: Promise<IteratorResult<SDKMessage>> | null = null;
  /**
   * What a turn that let go of its read was about to receive: an item already on
   * its way to that turn's consumer, or null (the read stayed in
   * {@link engineRead}). The next turn takes it before anything else.
   */
  private handedOverItem: Promise<SDKMessage | null> | null = null;
  /** Ends the running sendMessage loop without its read (see handOverTurnRead). */
  private releaseTurnRead: (() => void) | null = null;
  /** Manually-driven prompt input; each turn pushes its user message here. */
  private promptQueue: PromptQueue | null = null;
  /**
   * Steer-acceptance window: opened by a turn's prompt push, sealed by the
   * turn's streamHandler in the SAME synchronous step that decides the turn
   * ends (Story BS-26 AC8). `steer()` is gated on it: a push onto the prompt
   * queue once no turn owns the stream starts a brand-new turn with no
   * consumer/callbacks attached — the engine runs it unseen (ISSUE-146).
   * This replaced a flag lowered in sendMessage's `finally`, which never ran on
   * a resident engine (the callback wrapper drives the generator with next()
   * only), so from turn 2 on the window was effectively always open.
   */
  private steerSealed = true;
  /**
   * Story BS-26 — steers accepted but not yet consumed by the engine, keyed by
   * the uuid planted on each. Engine-scoped (the queued message lives in THIS
   * engine's input queue); the turn's streamHandler resolves entries from the
   * engine's consumption signals and holds the turn while any remain.
   * Story BS-32: each entry keeps its text and whether the engine has TAKEN it
   * off its queue (`command_lifecycle:started`) — a steer never taken is what a
   * stop can still keep from running, and what is reported back as dropped.
   */
  private pendingSteers = new Map<string, { content: string; started: boolean }>();
  /**
   * Story BS-32 — steers that left the ledger without the engine ever taking
   * them (the turn's seal, or close() emptying the ledger), keyed by id so the
   * two capture points can never report one steer twice. The caller reads and
   * empties it at turn end (`takeDroppedSteers`); reset at every turn start.
   */
  private droppedSteers = new Map<string, string>();
  /**
   * RU-01.1.1 v2 #22 — the turn seal's withdrawal of still-queued steers, awaited
   * before the turn returns so its dropped box (and its taken-but-unanswered count)
   * is final when the caller reports it. null when the seal had nothing to ask.
   */
  private sealWithdrawal: Promise<void> | null = null;
  /** RU-01.1.1 v2 #22 — steers the seal's withdrawal found already taken (refused). */
  private sealRefusedSteers = 0;
  /**
   * The latest turn's streamHandler — the owner of that turn's carrier arming
   * (Story 47.1), which BS-32's queued-steer count and close-time capture are
   * gated on: without the carrier, `started` cannot be matched to an id, so a
   * steer already absorbed would look "never taken".
   */
  private steerTurn: StreamHandler | null = null;
  /** SDK hook → internal-event bridge (observe-only in 38.1; 38.2 consumes the ledger). */
  private hookBridge: HookEventBridge | null = null;
  /**
   * Session tokens present in the spawned engine's argv (`--resume <id>` /
   * `--session-id <id>`), captured at query creation. The teardown hand-off uses
   * them to locate the engine process and either adopt its surviving background
   * children into the post-turn task view or kill them, per the user's
   * process-survival setting (see backgroundTaskService.releaseEngineTree).
   */
  private engineSearchTokens: string[] = [];
  /**
   * The session this engine runs as — its creation id (a fork's new id, else the resumed or
   * planted one), then whatever session the engine reports. Keys the session's learned 1M
   * answer (RU-01.1.2 v2 verify12 신규-A, see engine1MContext).
   */
  private engineSessionId: string | undefined;
  /**
   * The engine process, looked up once at the engine's first message (it exists by
   * then) — so close() can stop the engine without first spending a process-table
   * lookup on finding it. Reset with each persistent query.
   */
  private engineRootLookup: Promise<ProcIdentity | null> | null = null;
  /**
   * RU-01.1.1 v2 #20: what {@link isLive} checks beyond the query object — the located
   * engine process once its lookup resolved, whether it was found gone, and when its
   * identity was last re-verified. Reset with each persistent query.
   */
  private engineRoot: ProcIdentity | null = null;
  private engineRootGone = false;
  private engineIdentityCheckedAt = 0;
  /**
   * When the persistent query (and so its engine process) was created. Both engine
   * lookups ask for the engine started then, not the session's newest: a closing
   * engine and its successor can run the same session at once (see findEngineRoot).
   */
  private engineSpawnedAt: number | undefined;
  /** Whether the persistent query's engine was reported to the engine census
   * (orphanEngineCleanup) — once per query, at its first message. */
  private engineLaunchNoted = false;
  /**
   * Story 38.5 (Task 2) — process-residency flag. When `true`, the callback path
   * does NOT close the persistent stream at turn end: the engine is retained across
   * turns and its lifecycle (idle timeout / LRU eviction / crash cleanup) is owned
   * by the higher-level residency registry, not by the turn. Default `false` keeps
   * the Story 38.1 behavior (one turn per instance, close at turn end) for any
   * caller that has not opted into residency. SDK-engine-only concept.
   */
  private resident = false;
  /** What the live query was created with (see getQueryCreationParams). */
  private queryCreationParams: QueryCreationParams | null = null;
  /**
   * The CURRENT turn's permission callback. The SDK's `canUseTool` is a query-
   * CREATION option (fixed for the persistent query's lifetime), but each turn's
   * handler is bound to that turn's live stream (its event buffer, pending-
   * permission map, sockets). A resident engine is reused across turns, so the
   * query registers a stable delegator that reads this field — refreshed on every
   * send — instead of capturing the first turn's handler. Without this, an
   * AskUserQuestion/permission prompt on a reuse turn lands on the dead
   * creation-turn stream: invisible after refresh and unanswerable.
   */
  private activeCanUseTool: CanUseTool | undefined;
  /**
   * Story 46.3 — this turn's Stop guard, same per-turn delegation discipline as
   * `activeCanUseTool` above: the persistent query bakes a stable delegator that
   * reads THIS field, and `sendMessageWithCallbacks` re-assigns it every turn
   * (absent ⇒ cleared to null, so a guard never goes stale across turns — a
   * queue-runner send that passes no guard runs guard-off on a resident engine).
   */
  private activeStopGuard: StopGuardEvaluator | null = null;
  /**
   * Per-turn PreCompact notifier slot (same lifecycle as activeStopGuard): the
   * bridge's stable delegator reads it at hook-fire time, so the "compaction
   * started" signal reaches the callbacks of the turn that is actually running.
   */
  private activeCompactNotify: ((trigger: 'manual' | 'auto') => void) | null = null;
  /** Warning message from rewindFiles failure (non-fatal, streaming continues) */
  rewindWarning: string | null = null;
  /** Last turn ended via tracker-hold grace expiry → residency must evict (see ChatEngine docs). */
  lastTurnTrackerHoldExpired = false;
  /** Last turn's stream ended WITHOUT a turn-ending result (hold expiry or
   * engine death mid-hold) — its response is an intermediate one (RU-14). */
  lastTurnUnfinished = false;
  /** RU-01.1.1 v2 #16: steers the engine took that the last turn never answered (see ChatEngine docs). */
  lastTurnUnansweredSteers = 0;
  /**
   * Story 47.1 — whether THIS engine has been observed handing back a prompt id
   * we planted (`command_lifecycle.command_uuid`). Engine-scoped on purpose: a
   * resident engine's stale backlog arrives ahead of the new turn's own carrier,
   * so turn 2+ must be able to gate from the first stream item, which is only
   * safe once turn 1 proved the engine speaks this protocol. Never proven ⇒ the
   * gate stays off and the engine behaves exactly as it did before this story.
   */
  private promptCarrierProven = false;
  /**
   * Whether THIS engine has been seen to stream `system/session_state_changed`
   * (sdk-upstream-issues §35 — opted in by the query env below). Engine-scoped
   * like {@link promptCarrierProven}: a turn that sees no state event of its own
   * still knows the engine will report `idle`.
   */
  private sessionStateProven = false;
  /**
   * Story 41.2 (Epic 41 AC2) — the SDK engine's truthful capability vector.
   * The persistent stream (Epic 38) keeps a live control channel open, so every
   * optional lifecycle affordance is supported: turn interrupt (38.3), runtime
   * model switch (38.4), cross-turn residency (38.5). Background tasks drive the
   * dual-gate turn boundary; fork/rewind ride the session-JSONL canonical store.
   */
  readonly capabilities: EngineCapabilities = {
    backgroundTasks: true,
    forkFidelity: 'full',
    rewindTail: true,
    interactiveApproval: true,
    turnInterrupt: true,
    runtimeModelSwitch: true,
    residency: true,
  };

  constructor(config: ChatServiceConfig = {}) {
    this.workingDirectory = config.workingDirectory;
    if (!config.permissionMode) {
      log.info(`[PERM-TRACE] engine-ctor(sdk) HARD-DEFAULT 'default' (no permissionMode in config): cwd=${config.workingDirectory ?? 'unset'}`);
    }
    this.permissionMode = config.permissionMode ?? 'default';
    this.allowedTools = [];
    this.disallowedTools = [];
    this.autoCompactEnabled = config.autoCompactEnabled ?? true;
  }

  /**
   * Initialize a new session with a project directory
   */
  async initSession(projectPath: string): Promise<void> {
    const resolvedPath = path.resolve(projectPath);
    const isValid = await this.validateProjectPath(resolvedPath);

    if (!isValid) {
      throw new InvalidPathError(projectPath);
    }

    this.workingDirectory = resolvedPath;
  }

  /**
   * Validate that a project path exists and is a directory
   */
  private async validateProjectPath(projectPath: string): Promise<boolean> {
    try {
      const stat = await fs.stat(projectPath);
      return stat.isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Set the list of allowed tools
   */
  setAllowedTools(tools: string[]): void {
    this.allowedTools = [...tools];
  }

  /**
   * Set the list of disallowed tools
   */
  setDisallowedTools(tools: string[]): void {
    this.disallowedTools = [...tools];
  }

  /**
   * Get the current working directory
   */
  getWorkingDirectory(): string | undefined {
    return this.workingDirectory;
  }

  /**
   * Send a message and receive responses through an async generator.
   *
   * Epic 38 (Story 38.1): the underlying `query()` is a PERSISTENT stream —
   * created lazily on the first send and reused for every subsequent turn (no
   * per-turn process re-spawn, control channel stays open for post-result hooks).
   * Each call pushes its user message onto the shared prompt queue and consumes
   * the stream up to THIS turn's `result`, WITHOUT draining the generator: the
   * stream never ends on its own (the prompt queue keeps it open), so the turn
   * boundary is the `result` message and the consumer (processStream) decides
   * when to stop. Teardown is `close()`, not turn end.
   *
   * In production the callback path (`sendMessageWithCallbacks`) still closes the
   * stream at turn end (one turn per engine instance today — websocket recreates
   * the engine per send), so behavior is unchanged. The multi-turn capability is
   * exercised by calling this generator repeatedly on one instance; cross-turn
   * process residency wiring is Story 38.5.
   */
  async *sendMessage(
    content: string,
    options: ChatOptions = {},
    canUseTool?: CanUseTool,
    /**
     * Story 47.1: this turn's prompt id, planted on the pushed user message so
     * the stream consumer can tell this turn's items from a previous turn's
     * leftovers. Omitted (the sync/test callers) ⇒ nothing is planted and the
     * turn behaves exactly as it did before this story.
     */
    turnPromptUuid?: string
  ): AsyncGenerator<SDKMessage, ChatResponse, void> {
    // Re-point the persistent query's permission delegator at THIS turn's handler
    // (see activeCanUseTool — a resident engine reuses one query across turns).
    this.activeCanUseTool = canUseTool;

    // Whether this request runs at 1M — drives the contextWindow meter correction
    // at the result. (Query options are fixed at stream creation; per-turn model
    // changes are Story 38.5.)
    const is1M = effectiveModelIs1M(options.model, this.oneMOptions(options));

    // Lazily create the persistent query on the first send of the session.
    if (!this.currentQuery) {
      await this.createPersistentQuery(options, canUseTool);

      // Story 25.7: rewind files to the checkpoint before streaming. Only
      // meaningful at stream creation (it configures the resumed session).
      this.rewindWarning = null;
      if (options.rewindToMessageUuid) {
        await this.applyInlineRewind(options.rewindToMessageUuid);
      }
    }

    // Align the Stop-hook completion cursor before this turn generates anything:
    // an unconsumed main Stop left by a previous turn's ERROR result (which ends
    // its turn without consuming) must not be readable as THIS turn's snapshot.
    this.hookBridge?.discardStaleMainStops();

    // Push this turn's user message onto the persistent input queue — plain text,
    // or text + inline base64 image blocks (Story 5.5), same SDKUserMessage shape.
    // Story 47.1: the planted id rides along here — the result-side counterpart
    // of the Stop-cursor alignment two lines above. Both say the same thing: what
    // the previous turn left behind is not this turn's.
    this.steerSealed = false;
    this.promptQueue!.push(buildUserMessage(content, options.images, turnPromptUuid));

    let finalResponse: ChatResponse = {
      id: '',
      sessionId: '',
      content: '',
      done: false,
      isError: false,
    };

    // RU-01.1.1 v2 #13-②: the turn's consumer can let go of the read in flight
    // (a stop ending a background hold) — the loop then ends without it.
    let releaseThisTurn!: () => void;
    const released = new Promise<'released'>((resolve) => {
      releaseThisTurn = () => resolve('released');
    });
    this.releaseTurnRead = releaseThisTurn;
    try {
      // Consume the shared session iterator. It does NOT end at a `result` (the
      // prompt queue holds the stream open), so we must not drain it — the
      // consumer stops pumping at the turn-ending result. A `done` step only
      // happens when close() ends the session.
      for (;;) {
        let step: IteratorResult<SDKMessage>;
        const handed = this.handedOverItem;
        if (handed) {
          this.handedOverItem = null;
          const item = await handed;
          if (!item) continue;
          step = { done: false, value: item };
        } else {
          const raced = await Promise.race([this.readEngine(), released]);
          if (raced === 'released') break;
          this.engineRead = null;
          step = raced;
        }
        if (step.done) break;
        const message = step.value;
        // The engine has spoken, so its process exists: look it up now, beside the
        // turn, so the teardown never has to (see close()).
        if (!this.engineRootLookup && this.engineSearchTokens.length > 0) {
          const lookup = backgroundTaskService.locateEngine(this.engineSearchTokens, this.engineSpawnedAt);
          this.engineRootLookup = lookup;
          // Kept for isLive(): only while it is still this query's lookup.
          void lookup.then((root) => {
            if (this.engineRootLookup === lookup) this.engineRoot = root;
          }, () => undefined);
        }
        // ...and is recorded as this server's engine (orphan cleanup's identity).
        if (!this.engineLaunchNoted) {
          this.engineLaunchNoted = true;
          noteEngineLaunched();
        }
        const reportedSessionId = (message as { session_id?: unknown }).session_id;
        if (typeof reportedSessionId === 'string' && reportedSessionId) this.engineSessionId = reportedSessionId;
        yield message;

        // Process result message
        if (message.type === 'result') {
          finalResponse = buildFinalResponse(message, is1M);
        }
      }
    } catch (error) {
      throw parseSDKError(error);
    } finally {
      // The session stream ended or failed — nothing can own a steer past this.
      // NOT the turn-boundary seal: a result does not end this generator, so
      // on the callback path the streamHandler seals (see steerSealed).
      this.steerSealed = true;
      if (this.releaseTurnRead === releaseThisTurn) this.releaseTurnRead = null;
    }
    // NOTE: no `finally { this.currentQuery = null }` here — the query is
    // persistent (Epic 38). It is torn down in close(); the callback path closes
    // it at turn end, and Story 38.5 owns cross-turn residency.

    return finalResponse;
  }

  /** The engine's next message: the read already in flight, else a new one (see engineRead). */
  private readEngine(): Promise<IteratorResult<SDKMessage>> {
    if (!this.engineRead) {
      const read = this.sessionIterator!.next();
      // A read handed over between turns can fail with no turn awaiting it yet; the
      // turn that takes it still receives the rejection.
      read.catch(() => {});
      this.engineRead = read;
    }
    return this.engineRead;
  }

  /**
   * RU-01.1.1 v2 #13-② — the running turn lets go of its engine read (a stop
   * ended its background hold, and the engine answers that stop with nothing).
   * `consumerRead` is the consumer's own read on this turn's generator: if an
   * item was already on its way to it, the next turn receives that item first;
   * otherwise the engine read itself stays in flight for the next turn. Either
   * way nothing is lost and no second read races the first, so the engine can
   * stay resident instead of being evicted. False when no turn is reading.
   */
  private handOverTurnRead(consumerRead: Promise<IteratorResult<SDKMessage, unknown>>): boolean {
    const release = this.releaseTurnRead;
    if (!release) return false;
    this.releaseTurnRead = null;
    this.handedOverItem = consumerRead.then(
      (step) => (step.done ? null : (step.value as SDKMessage)),
      () => null,
    );
    release();
    return true;
  }

  /**
   * Build the queryOptions and create the persistent `query()` with the manually
   * driven prompt queue + SDK hooks. Called once per session (first send).
   */
  private async createPersistentQuery(options: ChatOptions, canUseTool?: CanUseTool): Promise<void> {
    // Story 62.2: the project's SessionStart entry must run the shared context-builder runner
    // (accepted manifest only) — rewrite a pre-62.2 entry before the engine loads it.
    if (this.workingDirectory) {
      await (await import('./contextBuilderService.js')).contextBuilderService.prepareProject(this.workingDirectory);
    }
    const resolvedAllowed = options.allowedTools ?? this.allowedTools;
    const resolvedDisallowed = [
      ...new Set([...(options.disallowedTools ?? this.disallowedTools), ...ENGINE_SCHEDULER_TOOLS]),
    ];

    const systemPrompt = await (async () => {
      const assembled = buildSystemPrompt('sdk', options.isBmadProject ?? false, options.customSystemPrompt);
      const append = this.workingDirectory
        ? await resolveTemplateVariables(assembled, this.workingDirectory, options.displayName)
        : assembled;
      return {
        type: 'preset' as const,
        preset: 'claude_code' as const,
        append,
      };
    })();

    this.promptQueue = new PromptQueue();
    // Story 46.3: the bridge gets a STABLE guard delegator (query-creation option,
    // lives as long as the persistent query) that reads the per-turn slot — the
    // same delegation shape as delegatingCanUseTool below. No guard this turn ⇒
    // undefined ⇒ the bridge's decide stage passes (observe-only unchanged).
    this.hookBridge = new HookEventBridge(
      undefined,
      (input) => this.activeStopGuard?.(input),
      // PreCompact begin signal → the CURRENT turn's callbacks (same per-turn-slot
      // delegation as the stop guard; refreshed every send).
      (trigger) => this.activeCompactNotify?.(trigger),
    );

    // Permission prompts must reach the CURRENT turn's handler, not the one
    // captured at query creation: a resident engine reuses this query across
    // turns while each turn's handler is bound to its own live stream.
    // sendMessage refreshes activeCanUseTool every turn; this stable delegator
    // routes through it. Registered only when the creation turn provided a
    // handler (no handler → key removed below → SDK default behavior, unchanged).
    const delegatingCanUseTool: CanUseTool | undefined = canUseTool
      ? (toolName, input, opts) => (this.activeCanUseTool ?? canUseTool)(toolName, input, opts)
      : undefined;

    const queryOptions: Options = {
      cwd: this.workingDirectory,
      // The bundled engine, named up front: without it the SDK looks the binary up on every
      // query() and on Linux builds a network-resolving diagnostic report (RU-02 v2 #7).
      pathToClaudeCodeExecutable: resolveBundledBinaryPath() ?? undefined,
      permissionMode: this.permissionMode,
      allowDangerouslySkipPermissions: this.permissionMode === 'bypassPermissions',
      allowedTools: resolvedAllowed.length > 0 ? resolvedAllowed : undefined,
      disallowedTools: resolvedDisallowed,
      maxTurns: options.maxTurns,
      abortController: options.abortController,
      // Resolve the `[1m]` suffix that opts into the native 1M window. Centralized
      // in resolveEffectiveModel: Opus auto-upgrades (free on Max), Sonnet stays
      // bare unless the user explicitly opted in (Sonnet 1M bills to usage credits).
      model: resolveEffectiveModel(options.model, this.oneMOptions(options)) || undefined,
      resume: options.resume,
      // A fork gets its new session id HERE rather than letting the engine mint
      // one: the engine's argv then names the session it runs as
      // (`--session-id=<new>` beside `--fork-session`), which is the only handle
      // the teardown hand-off and the background-task view have on the process.
      // Without it the argv named only the SOURCE session — shared with the
      // engine still running that session.
      // RU-01.1.1 v2 #23: a new conversation sent without an id (the `chat:send`
      // contract allows it) gets one here too — otherwise the argv names no session
      // at all, the engine is never located, and isLive() / the teardown capture fall
      // back to the query object. The engine runs as the id it is given and reports
      // it in its first message, so the caller's pending key is replaced as before.
      // Not beside `resume` (the `--session-id`+`--resume` footgun).
      sessionId: options.forkSession || !options.resume ? (options.sessionId ?? randomUUID()) : options.sessionId,
      // (These two also feed engineSearchTokens below — the spawned engine's
      // argv carries them, which is how the expiry hand-off finds the process.)
      includePartialMessages: true, // Enable real-time streaming
      settingSources: ['user', 'project', 'local'], // Load settings & .claude/commands/ for skill discovery
      // The settings above may configure command hooks, and the engine says nothing
      // while one runs (measured, sdk-upstream-issues §38: a 75s hook = a 75s gap).
      // hook_started / hook_response are what lets the activity wrapper count a
      // running hook as life (RU-01.1.1 v2 verify5 신규-D). No other consumer
      // reads them — streamHandler passes unknown system subtypes through.
      includeHookEvents: true,
      // Auto-compaction master switch — inline flag-settings layer (highest priority among
      // user-controlled settings, equivalent to the CLI's --settings). The bundled engine honors
      // `autoCompactEnabled` (default true); false stops the SDK auto-compacting as context fills.
      // Mirrors the user preference; sits on top of settingSources without replacing them.
      // `idleCompaction: false`: since the 0.3.310 engine (CLI 2.1.310, default on) a session may
      // compact while idle — on a resident engine that is outside any turn, so its PreCompact /
      // compact_boundary would reach the previous turn's callbacks and the next turn's buffer.
      // Compaction stays a turn's own event, as Hammoc's stream model assumes.
      settings: { autoCompactEnabled: this.autoCompactEnabled, idleCompaction: false },
      // Story 40.1 (Epic 40): inject the Hammoc MCP server for THIS session. HTTP transport +
      // opaque session token in the Authorization header; the loopback endpoint reverses the
      // token to this session/project so a tool call binds correctly. This is a query-CREATION
      // option, so on a resident engine it persists for the engine's lifetime — no re-inject on
      // turn 2+ (the CLI engine, which re-spawns each turn, re-passes it every spawn instead).
      // MCP startup is non-blocking by default (tools deferred behind tool search), so a
      // down/misconfigured endpoint degrades gracefully: the session runs, the tool is absent.
      ...(options.hammocMcp
        ? {
            mcpServers: {
              [HAMMOC_MCP_SERVER_NAME]: {
                type: 'http' as const,
                url: options.hammocMcp.url,
                headers: { Authorization: `Bearer ${options.hammocMcp.token}` },
              },
            },
          }
        : {}),
      systemPrompt,
      maxThinkingTokens: options.maxThinkingTokens,
      maxBudgetUsd: options.maxBudgetUsd,
      effort: options.effort,
      // Explicit thinking config for adaptive-thinking models. On Opus 4.7+ this
      // opts back in to `display: 'summarized'` so ThinkingBlock UI stays visible
      // (the API flipped the default to 'omitted' starting 2026-04-16).
      ...(options.thinking ? { thinking: options.thinking as unknown as Options['thinking'] } : {}),
      resumeSessionAt: options.resumeSessionAt,
      forkSession: options.forkSession,
      enableFileCheckpointing: options.enableFileCheckpointing,
      // Epic 38: register first-class SDK hooks over the persistent control
      // channel. Observe-only in 38.1 — the bridge records to an in-memory ledger
      // + logs; the completion verdict (Stop background_tasks[]) is Story 38.2.
      hooks: this.hookBridge.buildHooks(),
      // §35 (sdk-upstream-issues): stream the engine's own turn-over signal.
      // The SDK always asks the engine for it, but as host-only frames it
      // consumes itself; this flag makes the engine emit the public form,
      // which streamHandler uses to tell when the queued background
      // notifications are done (`idle`). Spread over process.env because a
      // set `env` replaces the default inheritance.
      env: { ...process.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
      canUseTool: delegatingCanUseTool,
      // Capture CLI stderr for debugging process exit errors
      stderr: (data: string) => {
        log.error(`CLI stderr: ${data.trimEnd()}`);
      },
    };

    // Remove undefined values
    Object.keys(queryOptions).forEach((key) => {
      if (queryOptions[key as keyof Options] === undefined) {
        delete queryOptions[key as keyof Options];
      }
    });

    // The session this engine RUNS AS: a fork's `resume` is its source, not its
    // identity (see engineSessionIdOf in engineProcessReaper).
    this.engineSearchTokens = (queryOptions.forkSession ? [queryOptions.sessionId] : [queryOptions.resume, queryOptions.sessionId])
      .filter((t): t is string => typeof t === 'string' && t.length > 0);
    this.engineSessionId = this.engineSearchTokens[0];
    this.engineRootLookup = null;
    this.forgetEngineRoot();

    log.debug(`SDK query cwd="${queryOptions.cwd}"${queryOptions.resume ? `, resume="${queryOptions.resume}"` : ''}${queryOptions.model ? `, model="${queryOptions.model}"` : ''}${queryOptions.sessionId ? `, sessionId="${queryOptions.sessionId}"` : ''}${queryOptions.resumeSessionAt ? `, resumeSessionAt="${queryOptions.resumeSessionAt}"` : ''}${queryOptions.forkSession ? `, forkSession=true` : ''}${options.enableFileCheckpointing ? `, checkpointing=true` : ''}`);

    // Story 25.7: explicit log for resumeSessionAt branching
    if (queryOptions.resumeSessionAt) {
      log.info(`resumeSessionAt branch: assistantUuid="${queryOptions.resumeSessionAt}", resume="${queryOptions.resume}"`);
    }

    // Upgrade cleanup before the SDK reads the JSONL: a pre-2.0 standalone rewind
    // (throwaway query({ prompt: '' })) left an empty user record + the model turn
    // it ran, flagged by a rewind-dirty marker. cleanRewindDirty drops that turn and
    // keeps the parent chain intact. Today's rewind writes neither.
    // Then re-attach any record whose parent is missing from the file (a 1.9.x rewind
    // cleanup that left no marker, a torn write), so the engine's walk back from the
    // leaf reaches the whole conversation (RU-01.1.2 v2 verify22 곁가지 ⓑ).
    const resumeSessionId = queryOptions.resume;
    if (resumeSessionId && this.workingDirectory) {
      const sessionService = new SessionService();
      try {
        const cleaned = sessionService.cleanRewindDirty(this.workingDirectory, resumeSessionId);
        if (cleaned) {
          log.info(`Cleaned rewind-dirty JSONL for session ${resumeSessionId}`);
        }
      } catch (err) {
        log.warn(`cleanRewindDirty failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        await sessionService.relinkOrphanedRecords(this.workingDirectory, resumeSessionId);
      } catch (err) {
        log.warn(`relinkOrphanedRecords failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    this.engineSpawnedAt = Date.now();
    this.engineLaunchNoted = false;
    const requestedDisallowed = options.disallowedTools ?? this.disallowedTools;
    this.queryCreationParams = {
      effort: options.effort,
      thinking: options.thinking,
      maxThinkingTokens: options.maxThinkingTokens,
      ...(requestedDisallowed.length > 0 ? { disallowedTools: [...requestedDisallowed] } : {}),
    };
    this.hostMcpServers = { ...(queryOptions.mcpServers ?? {}) };
    this.reloadAttachedMcp = new Set();
    this.currentQuery = query({
      prompt: this.promptQueue,
      options: queryOptions,
    });
    this.sessionIterator = this.currentQuery[Symbol.asyncIterator]();
  }

  /** Inline rewind-before-send (Story 25.7): rewind project files to `messageUuid`. */
  private async applyInlineRewind(messageUuid: string): Promise<void> {
    if (!this.currentQuery) {
      log.error('rewindFiles requested but currentQuery is null');
      this.rewindWarning = 'File rewind failed: query not initialized';
      return;
    }
    try {
      const rewindResult = await this.currentQuery.rewindFiles(messageUuid);
      log.info(`rewindFiles result: canRewind=${rewindResult.canRewind}, filesChanged=${rewindResult.filesChanged?.length ?? 0}, insertions=${rewindResult.insertions ?? 0}, deletions=${rewindResult.deletions ?? 0}`);
      if (!rewindResult.canRewind) {
        const reason = rewindResult.error ?? 'unknown reason';
        log.warn(`rewindFiles failed: ${reason}`);
        this.rewindWarning = `File rewind failed: ${reason}`;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`rewindFiles threw: ${msg}`);
      this.rewindWarning = `File rewind error: ${msg}`;
    }
  }

  /**
   * Tear down the persistent stream (session end / abort). Ends the prompt queue
   * so a parked `next()` unblocks, closes the query, and clears references.
   * Idempotent. Story 38.3/38.5 own the higher-level abort/lifecycle wiring.
   */
  async close(): Promise<void> {
    const q = this.currentQuery;
    // Engine teardown — idle retirement, LRU eviction, watchdog expiry, explicit
    // close, shutdown. query.close() only closes the engine's input; on Windows the
    // SDK then hard-kills the engine and its background children live on (probe
    // 2026-07-15), while on POSIX its closing SIGTERM lets the engine stop them —
    // releaseEngineTree ends the engine first there (RU-01.1.1 v2 #14). So what
    // happens to them is a POLICY decision (`backgroundProcessSurvival`, applied in
    // releaseEngineTree below):
    //   · survive (default): the work outlives the engine (a silent multi-hour task
    //     is the normal case, not a zombie verdict) and the ISSUE-134 background-task
    //     bar owns it from here — visibility, output tail, per-task stop;
    //   · kill: the whole tree goes with the engine, the Claude Desktop shape.
    // Either way the tree is read from the engine's own process links and acted on
    // AFTER the query is closed, so the engine's own shutdown runs first and the
    // kill only takes true survivors. Every close captures, not just the expiry
    // path (which was the rule until 2026-09-20): an idle retirement leaves orphans
    // exactly as an expiry does.
    //
    // Only the part of the capture that needs the engine alive runs before the
    // engine is stopped (beginEngineTreeCapture): the engine was located at its
    // first message, and on Windows the descendant walk — one WMIC call per
    // process, seconds in all — follows the close. Capturing first used to hold
    // every close, the hard stop included, behind that walk while the engine kept
    // running and could take the very queued steer the stop was dropping.
    const finishCapture = q && this.engineSearchTokens.length > 0
      ? await backgroundTaskService.beginEngineTreeCapture(this.engineSearchTokens, this.engineRootLookup, this.engineSpawnedAt)
      : null;
    // Story BS-32: what the engine never took off its queue dies unexecuted with
    // it — record those for the caller's notice BEFORE the queue closes (a hard
    // stop on a resident engine ends its turn through this close, so the turn's
    // own seal would find the ledger already empty). Fail-open: an unarmed turn
    // cannot tell taken from untaken, so it reports nothing.
    if (this.steerTurn?.steerSignalsArmed) this.dropUntakenSteers();
    this.promptQueue?.close();
    // The queued steers die with this engine's input queue (BS-26).
    this.pendingSteers.clear();
    this.steerSealed = true;
    this.currentQuery = null;
    this.sessionIterator = null;
    // A read handed over by a stopped turn settles as the query closes.
    this.engineRead = null;
    this.handedOverItem = null;
    this.promptQueue = null;
    this.hookBridge = null;
    this.engineRootLookup = null;
    this.forgetEngineRoot();
    if (q && typeof q.close === 'function') {
      try {
        q.close();
      } catch (err) {
        log.warn(`query close failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // query.close() only ends the engine's input; the CLI then drains it and writes its
    // conversation record as it exits. The query's return() resolves once the SDK's own
    // (bounded) wait for that exit is over, so a caller that removes the record folder after
    // close() — a project delete — is not followed by a write that recreates it (RU-09.1.1
    // v2 #30). Waited alongside the tree walk, never ahead of the stop.
    const exited = q && typeof q.return === 'function'
      ? q.return(undefined).then(() => undefined, () => undefined)
      : null;
    const tree = finishCapture ? await finishCapture() : null;
    // The transcript the engine wrote its launches to tells its background tasks
    // apart from the rest of its tree (RU-01.1.1 v2 verify12 new-A).
    const transcript = this.workingDirectory && this.engineSessionId
      ? { projectSlug: encodeClaudeProjectSlug(this.workingDirectory), sessionId: this.engineSessionId }
      : null;
    if (tree) await backgroundTaskService.releaseEngineTree(this.engineSearchTokens, tree, transcript);
    await exited;
  }

  /** The hook→event bridge for the active persistent query (Story 38.2 consumes its ledger). */
  getHookBridge(): HookEventBridge | null {
    return this.hookBridge;
  }

  /**
   * Story 38.5 (Task 2) — opt this engine into cross-turn residency. Set by the
   * residency registry when it takes ownership of the engine's lifecycle: while
   * resident, the callback path skips the turn-end `close()` so the persistent
   * query survives into the next turn (no ~3s re-spawn — probe-confirmed). The
   * registry then closes it on idle timeout / LRU eviction / crash. Idempotent.
   */
  setResident(resident: boolean): void {
    this.resident = resident;
  }

  /**
   * Whether a persistent query is currently live — its engine process included (used by
   * the registry to detect a torn-down engine, by the MCP call ceiling and by the stop
   * decision).
   *
   * The query object alone cannot tell: it is cleared only by an explicit close(), and an
   * engine killed or crashed between turns is noticed by nothing — the query is read only
   * inside a turn (RU-01.1.1 v2 #20: a killed idle engine kept answering "live", so its MCP
   * token kept its Bypass ceiling and the registry kept handing it out). So once the engine
   * process has been located (at its first message) its pid is probed on every call, and
   * its identity re-verified in the background at most every
   * {@link ENGINE_IDENTITY_RECHECK_MS} (a dead engine's pid can be reused by another
   * process). An engine not located yet, or a check that cannot read the table, answers
   * from the query object as before — no evidence is not death.
   */
  isLive(): boolean {
    if (this.currentQuery === null) return false;
    if (this.engineRootGone) return false;
    const root = this.engineRoot;
    if (!root) return true;
    if (!backgroundTaskService.engineProcessExists(root)) {
      this.noteEngineGone(root, 'its process has exited');
      return false;
    }
    const now = Date.now();
    if (now - this.engineIdentityCheckedAt >= ENGINE_IDENTITY_RECHECK_MS) {
      this.engineIdentityCheckedAt = now;
      void backgroundTaskService.engineStillRunning(root).then((running) => {
        if (running === false && this.engineRoot === root) this.noteEngineGone(root, 'its pid now belongs to another process');
      }, () => undefined);
    }
    return true;
  }

  /** RU-02 v2 verify9 #10 (ChatEngine.exitProbe): the located engine process, probed by pid. */
  async exitProbe(): Promise<(() => boolean) | null> {
    const lookup = this.engineRootLookup;
    const root = lookup ? await lookup.catch(() => null) : null;
    return root ? () => backgroundTaskService.engineProcessExists(root) : null;
  }

  private noteEngineGone(root: ProcIdentity, why: string): void {
    if (this.engineRootGone) return;
    this.engineRootGone = true;
    log.warn(`engine process ${root.pid} for ${this.engineSessionId ?? 'a new session'} is gone (${why}) — the query no longer counts as live`);
  }

  private forgetEngineRoot(): void {
    this.engineRoot = null;
    this.engineRootGone = false;
    this.engineIdentityCheckedAt = 0;
  }

  /** RU-02 v2 #3: the creation-only turn parameters of the live query (ChatEngine.getQueryCreationParams). */
  getQueryCreationParams(): QueryCreationParams | null {
    return this.currentQuery ? this.queryCreationParams : null;
  }

  /**
   * Send a message and collect the final response (non-streaming).
   *
   * Story 38.5 (Task 6d) — latent-hang guard. The persistent `sendMessage`
   * generator does NOT return after a turn's `result`: it loops back to a parked
   * `sessionIterator.next()` awaiting the NEXT prompt (or `close()`), so a naive
   * "pull until done" would block forever the moment the first result is yielded —
   * a latent infinite wait that only the streaming/callback path (which stops
   * pulling at the result) avoided. This helper therefore STOPS consuming at this
   * turn's result and builds the response from it. It handles one turn (the first
   * result); background-task follow-ups are the streaming path's concern, not this
   * sync helper's. Not on the production path — kept for tests/manual verification.
   */
  async sendMessageSync(
    content: string,
    options: ChatOptions = {}
  ): Promise<ChatResponse> {
    const is1M = effectiveModelIs1M(options.model, this.oneMOptions(options));
    const generator = this.sendMessage(content, options);

    for (;;) {
      const step = await generator.next();
      // A `done` step means the generator was drained (e.g. close() ended the
      // session) — its return value is the authoritative final response.
      if (step.done) return step.value;
      const message = step.value;
      if (message.type === 'result') {
        // Turn boundary: build from this result and stop pulling so the parked
        // iterator can't block us (the generator won't return on its own).
        return buildFinalResponse(message, is1M);
      }
    }
  }

  /**
   * Interrupt the current query
   */
  async interrupt(): Promise<void> {
    // RU-01.1.1 v2 #13: the turn's own background hold must hear the stop too —
    // an engine that already produced its result answers the interrupt with
    // nothing, and the hold would otherwise wait for a message that never comes.
    this.steerTurn?.requestStop();
    if (this.currentQuery) {
      await this.currentQuery.interrupt();
    }
  }

  /**
   * Mid-turn steering (ChatEngine.steer): push an extra user message onto the
   * live turn's prompt queue. The engine either absorbs it into the running
   * turn (between tool calls) or, when there is no tool boundary to ride (text
   * generation, /compact, right before the result), runs it as its own turn
   * right after (probe §34) — the running turn holds for that until the engine
   * reports the steer consumed (Story BS-26). Rejects once the turn's
   * acceptance window is sealed (see steerSealed) so the caller can fall back
   * to a next-turn path instead of starting an ownerless turn.
   */
  async steer(content: string, steerId?: string): Promise<string> {
    if (this.steerSealed || !this.promptQueue || this.promptQueue.isClosed) {
      throw new Error('steer: no turn in flight (acceptance window sealed)');
    }
    // Planted id: the engine hands it back as command_lifecycle.command_uuid —
    // the consumption signal the turn boundary waits on. Story BS-32: the
    // client's own id is planted when it is a well-formed uuid not already in
    // the ledger (it becomes the engine's message id, so a collision must not
    // pass); otherwise — an older client included — a fresh one is minted.
    const steerUuid = steerId && UUID_PATTERN.test(steerId) && !this.pendingSteers.has(steerId)
      ? steerId
      : randomUUID();
    this.pendingSteers.set(steerUuid, { content, started: false });
    this.promptQueue.push(buildUserMessage(content, undefined, steerUuid));
    return steerUuid;
  }

  /**
   * Story BS-32 — accepted steers the engine has not taken off its queue yet,
   * as far as the running turn can tell (0 on an unarmed turn — fail-open, the
   * stop then stays an interrupt exactly as before).
   */
  queuedSteerCount(): number {
    return this.steerTurn?.queuedSteerCount() ?? 0;
  }

  /**
   * RU-01.2.1 v2 verify18 #43 — withdraw every accepted steer the engine has not taken
   * off its queue, through the engine's own queue cancel (`cancel_async_message`). The
   * caller is about to end the turn with an answer to a parked card (a refused approval,
   * a Stop): the engine takes that turn-ending answer as an interrupt and runs what is
   * still queued as its next turn (BS-32 d1), and closing its input instead lets it give
   * the card up itself and absorb the steer (probe-bs26 d4, 2026-11-06). An engine parked
   * on a card cannot take a steer, so withdrawing before the answer leaves it nothing to
   * run, and the engine stays resident (d5).
   *
   * A withdrawn steer is moved to the dropped box BEFORE the engine answers: the engine's
   * `cancelled` lifecycle for it arrives first and would otherwise read as a consumed
   * steer (streamHandler.consumeSteerSignal), losing its text. Only one the engine refuses
   * (already taken) goes back to the ledger — unless the engine closed meanwhile, whose
   * close drops what it never took anyway. No answer within the bound is not a refusal
   * (verify19 #43 신규-T): the cancel is already on the engine's input ahead of the answer
   * the caller sends next, so a live engine withdraws the steer first; the stop just stops
   * waiting, and a refusal that comes later still restores the steer while it is unreported.
   */
  async withdrawQueuedSteers(opts?: { refusalMeansTaken?: boolean }): Promise<void> {
    if (!this.canWithdrawSteers()) return;
    const q = this.currentQuery as Query & { cancelAsyncMessage: (uuid: string) => Promise<boolean> };
    const untaken = [...this.pendingSteers].filter(([, entry]) => !entry.started);
    await Promise.all(untaken.map(async ([id, entry]) => {
      this.pendingSteers.delete(id);
      this.droppedSteers.set(id, entry.content);
      const answered = q.cancelAsyncMessage(id).then((cancelled) => cancelled === true, (err) => {
        log.warn(`steer withdraw failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }).then((withdrawn) => {
        if (withdrawn || this.currentQuery !== q) return;
        if (!this.droppedSteers.delete(id)) {
          log.warn(`engine refused to withdraw steer ${id} after it was already reported dropped`);
          return;
        }
        if (opts?.refusalMeansTaken) {
          // At a turn's seal the engine refuses only a steer it already took off its
          // queue: it runs — it must not be handed back as "not executed" (#22).
          this.pendingSteers.set(id, { ...entry, started: true });
          this.sealRefusedSteers += 1;
          return;
        }
        this.pendingSteers.set(id, entry);
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([answered, new Promise<void>((resolve) => { timer = setTimeout(resolve, STEER_WITHDRAW_TIMEOUT_MS); })]);
      clearTimeout(timer);
    }));
    log.info(`withdrew ${untaken.filter(([id]) => this.droppedSteers.has(id)).length}/${untaken.length} queued steer(s) from the engine`);
  }

  /** Story BS-32 — the steers dropped unexecuted by the last turn; empties the box. */
  takeDroppedSteers(): Array<{ id: string; content: string }> {
    const out = [...this.droppedSteers].map(([id, content]) => ({ id, content }));
    this.droppedSteers.clear();
    return out;
  }

  /** The ids `takeDroppedSteers` would return, leaving the box as it is. */
  droppedSteerIds(): string[] {
    return [...this.droppedSteers.keys()];
  }

  /** Whether this engine can be asked to withdraw a queued steer (`cancel_async_message`). */
  private canWithdrawSteers(): boolean {
    // The method is on the SDK's Query object but not yet on its declared interface.
    const q = this.currentQuery as (Query & { cancelAsyncMessage?: unknown }) | null;
    return !!q && typeof q.cancelAsyncMessage === 'function' && !!this.steerTurn?.steerSignalsArmed;
  }

  /**
   * RU-01.1.1 v2 #22 — the turn's seal with steers the engine has not been seen taking.
   * Not seeing `started` does not mean the engine will not run one: it is already on the
   * engine's input, and neither the seal nor the eviction that follows takes it back
   * (closing the input lets the engine absorb what is queued — probe-bs26 d4). So, as the
   * stop path does (verify18 #43), the engine is asked to withdraw them: what it
   * withdraws is reported dropped, what it refuses (already taken) runs and is counted
   * as taken-but-unanswered instead of being handed back to the input box. An engine
   * that cannot be asked keeps the plain "untaken = dropped" capture.
   */
  private dropQueuedAtSeal(): void {
    if (!this.canWithdrawSteers() || this.queuedSteerCount() === 0) {
      this.dropUntakenSteers();
      return;
    }
    this.sealWithdrawal = this.withdrawQueuedSteers({ refusalMeansTaken: true }).catch((err) => {
      log.warn(`steer withdraw at turn seal failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /** Wait for the seal's withdrawal (if any) so the dropped box is final. */
  private async settleSealWithdrawal(): Promise<void> {
    const pending = this.sealWithdrawal;
    if (!pending) return;
    await pending;
    if (this.sealWithdrawal === pending) this.sealWithdrawal = null;
  }

  /** Move every ledger entry the engine never took into the dropped box. */
  private dropUntakenSteers(): void {
    for (const [id, entry] of this.pendingSteers) {
      if (entry.started) continue;
      this.droppedSteers.set(id, entry.content);
      this.pendingSteers.delete(id);
    }
  }

  /**
   * Get the current permission mode
   */
  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  /**
   * Set the permission mode for the current session.
   * On a live query the mode is taken only once the engine accepts it: the engine can
   * refuse (a Bypass the query was not launched for), and Hammoc's tool approval and
   * tool ceiling read `getPermissionMode()` — set first, a refused mode kept judging the
   * turn while the engine ran on the previous one (RU-01.2.1 v2 verify3 #32). With no
   * query yet it is simply remembered for the next query's creation.
   */
  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (this.currentQuery) {
      await this.currentQuery.setPermissionMode(mode);
    }
    this.permissionMode = mode;
  }

  /**
   * Story 38.4 — runtime model switch. Change the model used for subsequent
   * responses on the LIVE persistent query, without recreating it (no ~3s
   * restart). `resolveEffectiveModel` resolves the `[1m]` suffix identically to
   * the creation path (`createPersistentQuery` model option), so a runtime
   * switch and a fresh-query model land on the exact same effective id. No-op
   * when no query exists yet — the next `createPersistentQuery` reads the model
   * from the send options instead. Probe-confirmed GO (setModel reflects on the
   * next turn's response model meta); SDK-mode only (CLI omits this, callers
   * feature-detect).
   */
  async setModel(model: string | undefined): Promise<void> {
    if (!this.currentQuery) return;
    const sent = resolveEffectiveModel(model, this.oneMOptions(undefined, model)) || undefined;
    try {
      await this.currentQuery.setModel(sent);
    } catch (err) {
      // The engine answered that 1M context is off for it (a source Hammoc does not read —
      // its policy tier, say): the session learns it, and the switch is made with the name the
      // engine takes, on this same engine (RU-01.1.2 v2 verify12 신규-A).
      if (isEngine1MOffRefusal(err) && this.engineSessionId) {
        learnEngine1MDisabled(this.engineSessionId);
        await this.currentQuery.setModel(resolveEffectiveModel(model, this.oneMOptions(undefined, model)) || undefined);
        return;
      }
      // A full id's `[1m]` form refused as not available for the account: 1M may be all that is
      // missing. Only the engine taking the bare id on this same engine says so — then that model
      // is learned as having no 1M form; refused bare too, the original refusal stands
      // (RU-01.1.2 v2 verify16 신규-A ②).
      if (!sent || !hasNative1MSuffix(sent) || !isUnavailableForAccountRefusal(err)) throw err;
      try {
        await this.currentQuery.setModel(stripNative1MSuffix(sent));
      } catch {
        throw err;
      }
      learnModel1MUnavailable(this.engineSessionId, model);
    }
  }

  /**
   * ISSUE-192 — attach the MCP servers configured since this engine started, and reconnect the
   * ones that failed or needed a login, on the LIVE query (no restart; measured: a server attached
   * mid-turn is visible to the model's next call in that same turn, and an HTTP server's OAuth
   * login stored by the engine is reused).
   *
   * Ownership: a server the engine loaded by itself at its start (settings files, plugins, claude.ai
   * connectors) is left out of the payload — naming it would hand it to the host, and a later
   * payload omitting it would then remove it. Hammoc's own server and the ones an earlier reload
   * attached are always re-sent, because an omitted host server is removed.
   */
  async reloadMcpServers(configured: Record<string, McpServerConfig>): Promise<Extract<SessionMcpReloadResponse, { outcome: 'reloaded' }> | null> {
    const run = this.mcpReloadChain.then(() => this.reloadMcpServersNow(configured));
    this.mcpReloadChain = run.catch(() => undefined);
    return run;
  }

  private async reloadMcpServersNow(configured: Record<string, McpServerConfig>): Promise<Extract<SessionMcpReloadResponse, { outcome: 'reloaded' }> | null> {
    const q = this.currentQuery;
    if (!q) return null;
    const host = this.hostMcpServers;
    const before = await q.mcpServerStatus();
    const engineOwn = new Set(before.map((s) => s.name).filter((name) => !(name in host) && !this.reloadAttachedMcp.has(name)));
    const attach: Record<string, McpServerConfig> = {};
    for (const [name, config] of Object.entries(configured)) {
      if (name in host || engineOwn.has(name)) continue;
      attach[name] = config;
    }
    const result = await q.setMcpServers({ ...attach, ...host });
    this.reloadAttachedMcp = new Set(Object.keys(attach));
    const retry = before.filter((s) => engineOwn.has(s.name) && (s.status === 'failed' || s.status === 'needs-auth'));
    await Promise.all(retry.map(async (s) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          q.reconnectMcpServer(s.name),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), MCP_RECONNECT_TIMEOUT_MS); }),
        ]);
      } catch (err) {
        log.info(`MCP reconnect of "${s.name}" did not connect: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }));
    const after = await q.mcpServerStatus();
    const statusOf = (name: string) => after.find((s) => s.name === name)?.status;
    log.info(`MCP reload for ${this.engineSessionId ?? '(unborn)'}: added=[${result.added.join(', ')}] removed=[${result.removed.join(', ')}] errors=${Object.keys(result.errors).length} retried=${retry.length}`);
    // Hammoc's own servers are re-sent on every reload. The engine counts them as added the first
    // time (it loaded them from the start options, not from an earlier setMcpServers), though
    // nothing changed for them — the person asked what THIS reload attached, so they are left out.
    const notHost = (name: string) => !(name in host);
    return {
      outcome: 'reloaded',
      added: result.added.filter(notHost),
      removed: result.removed.filter(notHost),
      errors: result.errors,
      reconnected: retry.filter((s) => statusOf(s.name) === 'connected').map((s) => s.name),
      servers: after
        .filter((s) => !(s.name in host))
        .map((s) => ({
          name: s.name,
          status: s.status,
          ...(s.tools ? { tools: s.tools.length } : {}),
          ...(s.error ? { error: s.error } : {}),
        })),
    };
  }

  /**
   * The 1M judgment for this engine's session (`options`: the send creating it, before it has one)
   * and the model it sends (`model`, else the send's).
   */
  private oneMOptions(options?: ChatOptions, model = options?.model) {
    const sessionId = this.engineSessionId
      ?? (options?.forkSession ? options.sessionId : (options?.resume ?? options?.sessionId));
    return engine1MOptions(this.workingDirectory, sessionId, model);
  }

  /**
   * Send a message with callback-based event handling
   * Uses StreamHandler internally to process the async generator
   */
  async sendMessageWithCallbacks(
    content: string,
    callbacks: StreamCallbacks,
    options: ChatOptions = {},
    canUseTool?: CanUseTool,
    /** Called for every raw SDK message yielded — use for timeout reset */
    onRawMessage?: (messageType: string) => void,
    /**
     * Story 32.7: CLI-engine generation-progress callback. Accepted to satisfy the
     * `ChatEngine` interface but intentionally UNUSED here — SDK mode streams real
     * tokens, so a derived "↓ N tokens" counter adds nothing (regression-0). `_`-prefixed
     * so eslint no-unused-vars stays clean.
     */
    _onGenerationProgress?: (progress: { tokens: number; elapsedSeconds: number; thinking?: boolean }) => void,
    /** Story 36.2: CLI phase callback — accepted for the ChatEngine interface, UNUSED in SDK mode. */
    _onPhase?: (phase: 'launching' | 'submitting' | 'waiting' | null) => void,
    _onScreenFrame?: (frame: string) => void,
    _screenFrameThrottleMs?: number,
    /**
     * Turn-boundary gate 2 (2026-07-12 fix). Story 38.2 made the engine's Stop
     * hook (via {@link StopSnapshotSource} below) the boundary source and retired
     * this tracker from the judgment — but the Stop ledger has a deterministic
     * blind spot: a task that COMPLETES while a generation is still running has
     * already left `background_tasks[]` at that generation's Stop, while its
     * queued `<task-notification>` guarantees an auto-resume follow-up. The
     * tracker (task_started/acks minus notifications) still holds such a task,
     * so streamHandler now gates the turn on BOTH sources. Also remains the
     * crash-safety-net poller's pending set (websocket owns `stream.backgroundTracker`).
     */
    backgroundTracker?: import('../utils/backgroundTaskTracker.js').BackgroundTaskTracker,
    _onPermissionModeSync?: (mode: import('@hammoc/shared').PermissionMode) => void,
    /**
     * Story 46.3: this turn's Stop guard (see ChatEngine docs). Assigned every
     * turn — absent clears the slot so a resident engine never evaluates a
     * previous turn's guard (stale-guard 0; the queue path passes none).
     */
    stopGuard?: StopGuardEvaluator,
    /**
     * ISSUE-145: parked human-input wait probe (see ChatEngine docs) — consulted
     * by the bounded background holds at expiry so a parked question defers the
     * window instead of being settled as an auto-deny.
     */
    humanWaitSource?: () => boolean
  ): Promise<ChatResponse> {
    this.activeStopGuard = stopGuard ?? null;
    // PreCompact → phase 'start' system:compact for THIS turn (preTokens unknown at
    // begin time; the boundary that follows carries them).
    this.activeCompactNotify = (trigger) => {
      callbacks.onCompact?.({ trigger, preTokens: 0, phase: 'start' });
    };
    const streamHandler = new StreamHandler(effectiveModelIs1M(options.model, this.oneMOptions(options)));
    // Story 47.1: one fresh id per turn. It is what makes the anchor immune to a
    // user re-sending the identical wording — the text repeats, the id never does.
    // RU-14 #5: a caller that judges recovery by this id (the script runner)
    // supplies its own; everyone else keeps the per-turn mint.
    const turnPromptUuid = options.promptUuid ?? randomUUID();
    const generator = this.sendMessage(content, options, canUseTool, turnPromptUuid);

    // Turn-completion source (Story 38.2): resolve the active persistent query's
    // hook bridge lazily at each result. The bridge is created when the stream
    // first starts (createPersistentQuery), so it is present by the time
    // processStream consumes a result and asks for this turn's Stop snapshot.
    const stopSource: StopSnapshotSource = {
      consumeMainStopSnapshot: () => this.getHookBridge()?.consumeMainStopSnapshot(),
    };
    // Story BS-26: the engine-scoped steer ledger, seen through this turn's
    // boundary judgment (third hold reason + the acceptance seal).
    const pendingSteers = this.pendingSteers;
    const steerSource: SteerSource = {
      get pending() { return pendingSteers.size; },
      get queued() {
        let n = 0;
        for (const entry of pendingSteers.values()) if (!entry.started) n++;
        return n;
      },
      resolve: (steerUuid) => { pendingSteers.delete(steerUuid); },
      markStarted: (steerUuid) => {
        const entry = pendingSteers.get(steerUuid);
        if (entry) entry.started = true;
      },
      dropQueued: () => { this.dropQueuedAtSeal(); },
      seal: () => { this.steerSealed = true; },
    };
    this.steerTurn = streamHandler;
    this.droppedSteers.clear();

    // Wrapper generator: calls onRawMessage for every SDK message — the activity
    // signal behind the browser path's inactivity timeout. Only what the engine
    // actually sends counts (RU-01.1.1 v2 #11): a pending generator.next() is not
    // evidence of life — a frozen API stream leaves it pending forever. The engine
    // covers its own legitimate quiet stretches (measured, sdk-upstream-issues §38):
    // streamed deltas / thinking_tokens while generating, a tool_progress heartbeat
    // every 30s while any foreground tool runs (Bash, MCP, Agent), an api_retry
    // notice before each backoff. The stretches it leaves silent are declared
    // ones — compaction (`status: compacting`, then nothing until done) and a
    // configured hook (`hook_started`, then nothing until its `hook_response`) —
    // so only while such a declaration stands is a 30s keepalive reported, each
    // up to its own ceiling.
    async function* wrapGenerator(): AsyncGenerator<SDKMessage, void, unknown> {
      let compactingSince: number | null = null;
      const openHooks = new Map<string, number>(); // hook_id → declared at
      let result = await generator.next();
      while (!result.done) {
        const msg = result.value as { type?: string; subtype?: string; status?: unknown; hook_id?: unknown };
        onRawMessage?.(msg.type ?? 'unknown');
        if (msg.type === 'system' && msg.subtype === 'status') {
          compactingSince = msg.status === 'compacting' ? (compactingSince ?? Date.now()) : null;
        } else if ((msg.type === 'system' && msg.subtype === 'compact_boundary') || msg.type === 'result') {
          compactingSince = null;
        }
        if (msg.type === 'system' && msg.subtype === 'hook_started' && typeof msg.hook_id === 'string') {
          openHooks.set(msg.hook_id, Date.now());
        } else if (msg.type === 'system' && msg.subtype === 'hook_response' && typeof msg.hook_id === 'string') {
          openHooks.delete(msg.hook_id);
        } else if (msg.type === 'result') {
          openHooks.clear();
        }
        yield result.value;

        const nextPromise = generator.next();
        if (compactingSince === null && openHooks.size === 0) {
          result = await nextPromise;
          continue;
        }
        const since = compactingSince;
        // The clear must run even when next() REJECTS (hard abort, SDK crash,
        // resume failure) — an active interval is a GC root, so skipping it
        // leaked one permanent 30s timer + this turn's closure graph per error.
        const keepaliveId = setInterval(() => {
          const now = Date.now();
          if (since !== null && now - since <= COMPACTION_LIVENESS_CEILING_MS) {
            onRawMessage?.('compacting-keepalive');
          } else if ([...openHooks.values()].some((at) => now - at <= HOOK_LIVENESS_CEILING_MS)) {
            onRawMessage?.('hook-keepalive');
          }
        }, 30000);
        try {
          result = await nextPromise;
        } finally {
          clearInterval(keepaliveId);
        }
      }
    }

    this.lastTurnTrackerHoldExpired = false;
    this.lastTurnUnfinished = false;
    this.lastTurnUnansweredSteers = 0;
    this.sealWithdrawal = null;
    this.sealRefusedSteers = 0;
    try {
      const response = await streamHandler.processStream(wrapGenerator(), callbacks, {
        stopSource,
        // Gate 2: tracked background tasks not yet resolved by a notification —
        // covers the queued-notification window the Stop ledger cannot see.
        pendingSource: backgroundTracker,
        // ISSUE-145: hold expiry defers while a human-input wait is parked.
        humanWaitSource,
        steerSource,
        // User-tunable ledger-hold watchdog (backgroundWatchdogMinutes preference,
        // already clamped+resolved to ms by the caller). Unset ⇒ 30-min default.
        ledgerHoldInactivityMs: options.backgroundWatchdogMs,
        // Story 47.1 turn attribution: this turn's planted id, plus whether THIS
        // engine has already been observed round-tripping one. The second flag is
        // what keeps the gate fail-open — an engine that never emits the carrier
        // is never gated, so it cannot be left waiting for an anchor that will
        // never come.
        turnPromptUuid,
        promptCarrierProven: this.promptCarrierProven,
        sessionStateProven: this.sessionStateProven,
        // RU-01.1.1 v2 #13-②: a stop ending a hold hands its read to the next turn.
        handOverRead: (read) => this.handOverTurnRead(read),
      });
      // Grace-expiry turns abandon a parked read on the shared session iterator —
      // surface it so the residency reconciliation evicts this engine (see
      // ChatEngine.lastTurnTrackerHoldExpired). Error/throw paths stay false:
      // they already evict via the !turnSucceeded branch.
      // A fatal API-error turn (synthetic rate_limit/billing assistant — the
      // engine may already be exiting and is useless until the limit resets)
      // rides the same eviction signal: the turn RETURNS normally (isError
      // response, no throw), so without this the errored engine would stay
      // resident and the next send would hit its dead/poisoned stream.
      // Story BS-26 (AC7): so does a turn that ended with a steer still queued
      // in the engine (an error / interrupt result ends the turn regardless) —
      // kept alive, the engine would run that steer as an ownerless turn.
      // RU-01.1.1 v2 #13: so does a stop that ended a hold with a read in flight
      // (the same abandoned read an expiry leaves) — unless that read went to the
      // next turn (#13-②, handOverTurnRead), which keeps the engine.
      // RU-01.2.1 v2 #45: so does a turn the engine refused to start — it wrote its
      // startup-failure result and exited, yet `isLive()` (a query object exists)
      // still reads true.
      this.lastTurnTrackerHoldExpired = streamHandler.trackerHoldExpired || streamHandler.fatalApiError
        || streamHandler.abandonedSteers || streamHandler.holdStopped || streamHandler.startupRefused;
      // RU-01.1.1 v2 #22: the seal's withdrawal settles the dropped box first; a steer
      // the engine refused to withdraw was taken and this turn never answers it.
      await this.settleSealWithdrawal();
      this.lastTurnUnansweredSteers = streamHandler.unansweredTakenSteers + this.sealRefusedSteers;
      // Story 47.1: promote this turn's observation to engine scope. Once an
      // engine has proven it round-trips the planted id, later turns can gate
      // from their first stream item — which is what a resident engine's leftover
      // backlog needs, since that backlog arrives BEFORE the turn's own carrier.
      this.promptCarrierProven ||= streamHandler.promptCarrierSeen;
      this.sessionStateProven ||= streamHandler.sessionStateSeen;
      return response;
    } finally {
      // A throw sealed too — its withdrawal must land before a non-resident close
      // below captures what is left in the ledger (#22).
      await this.settleSealWithdrawal();
      // On a throw too: an engine that died mid-turn is exactly the turn this
      // flag must report (see StreamHandler.endedWithoutResult).
      this.lastTurnUnfinished = streamHandler.endedWithoutResult;
      // Epic 38: the persistent stream stays open past the result. In the
      // non-resident (Story 38.1) mode the callback path closes it at turn end to
      // avoid leaking an idle engine process (one turn per instance — websocket
      // recreated the engine per send). Story 38.5 (Task 2): when this engine is
      // resident, the turn-end close is SKIPPED — the residency registry owns the
      // engine's lifecycle (idle timeout / LRU eviction / crash cleanup) so the
      // query survives into the next turn without a ~3s re-spawn.
      if (!this.resident) {
        await this.close();
      }
    }
  }

  /**
   * Standalone file rewind (no message send) — backs the `session:rewind-files`
   * handler. Delegates to the shared billing-neutral `rewindSessionFiles` helper
   * (Story 32.5) so the SDK and CLI engines share ONE rewind mechanism and one
   * `--session-id`+`--resume` footgun guard (no comment drift between engines).
   *
   * This is the *separate* operation from the inline rewind-before-send path
   * (`sendMessage`'s `options.rewindToMessageUuid`, whose outcome surfaces via
   * `rewindWarning`) — do not conflate the two.
   */
  async rewindFiles(params: { sessionId: string; messageUuid: string; dryRun?: boolean }): Promise<RewindFilesResult> {
    // Story 38.7: when this engine is RESIDENT with a live persistent query for the
    // session, rewind INLINE on that query (`currentQuery.rewindFiles`) — the same
    // control-channel operation the inline rewind-before-send uses. This avoids
    // spinning up a SECOND live `query({ resume })` (a second engine
    // process) on the same session's JSONL. A non-resident / fresh engine (currentQuery ===
    // null — e.g. the standalone handler's throwaway) falls through to the shared
    // standalone path, which resumes a throwaway query whose input sends no message
    // (no model turn, nothing appended to the JSONL). If the inline call throws, fall
    // back too (never worse than the standalone behavior).
    if (this.currentQuery) {
      try {
        return await this.currentQuery.rewindFiles(params.messageUuid, { dryRun: !!params.dryRun });
      } catch (err) {
        log.warn(`inline rewindFiles failed, falling back to standalone: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return rewindSessionFiles(params, this.workingDirectory);
  }
}

/**
 * Map an SDK `result` message to the engine-facing {@link ChatResponse}. Shared by
 * the streaming (`sendMessage`) and non-streaming (`sendMessageSync`) paths so both
 * derive an identical response from the same result (Story 38.5 Task 6d — the sync
 * path breaks at the result to avoid the parked-iterator hang, so it needs this too).
 */
function buildFinalResponse(message: SDKMessage, is1M: boolean): ChatResponse {
  const msg = message as unknown as {
    type: 'result';
    subtype: string;
    result: string;
    session_id: string;
    uuid: string;
    is_error: boolean;
    usage: {
      input_tokens: number;
      output_tokens: number;
      cache_read_input_tokens: number;
      cache_creation_input_tokens: number;
    };
    total_cost_usd: number;
    modelUsage?: {
      [modelName: string]: {
        contextWindow: number;
      };
    };
  };
  return {
    id: msg.uuid,
    sessionId: msg.session_id,
    content: msg.subtype === 'success' ? msg.result : '',
    done: true,
    isError: msg.is_error,
    usage: {
      inputTokens: msg.usage.input_tokens,
      outputTokens: msg.usage.output_tokens,
      cacheReadInputTokens: msg.usage.cache_read_input_tokens ?? 0,
      cacheCreationInputTokens: msg.usage.cache_creation_input_tokens ?? 0,
      totalCostUSD: msg.total_cost_usd,
      contextWindow: correctContextWindow(extractContextWindow(msg.modelUsage), is1M),
    },
  };
}

/**
 * Build one SDKUserMessage for the persistent prompt queue (Epic 38). Plain text,
 * or text + inline base64 image/document blocks when attachments are present
 * (Story 5.5, PDF documents: Story BS-11 — `images` param name kept for Stage 1
 * compatibility; PDFs ride the same array distinguished by mimeType).
 * A send with attachments and no text (RU-03.3 v2 #27) carries the attachment
 * blocks alone — the API refuses an empty text block.
 */
function buildUserMessage(text: string, images?: ImageAttachment[], uuid?: string): SDKUserMessage {
  const content = images && images.length > 0
    ? [
        ...(text.trim() ? [{ type: 'text' as const, text }] : []),
        ...images.map((img) =>
          img.mimeType === 'application/pdf'
            ? {
                type: 'document' as const,
                source: {
                  type: 'base64' as const,
                  media_type: 'application/pdf' as const,
                  data: img.data,
                },
                // Original filename lets Claude tell multiple documents apart
                title: img.name,
              }
            : img.mimeType.startsWith('text/')
            ? {
                type: 'document' as const,
                source: {
                  type: 'text' as const,
                  // ALWAYS text/plain — any other media_type on a text source makes
                  // the API silently DROP the document (BS-16 probe Leg B, 2026-07-27)
                  media_type: 'text/plain' as const,
                  data: Buffer.from(img.data, 'base64').toString('utf-8'),
                },
                title: img.name,
              }
            : {
                type: 'image' as const,
                source: {
                  type: 'base64' as const,
                  media_type: img.mimeType,
                  data: img.data,
                },
              }
        ),
      ]
    : text;
  return {
    type: 'user' as const,
    session_id: '',
    // Story 47.1: our own id for THIS turn's prompt. `uuid` is a caller-writable
    // optional field on SDKUserMessage, and the engine round-trips the value we
    // put here — on the main stream as `command_lifecycle.command_uuid` and again
    // on the result as `user_message_uuid` (probe §29(a); omit it and both come
    // back empty, so neither is engine-generated). That round trip is what lets a
    // reused turn tell its own stream items from the previous turn's leftovers.
    ...(uuid ? { uuid } : {}),
    message: {
      role: 'user' as const,
      content,
    },
    parent_tool_use_id: null,
  } as SDKUserMessage;
}

// ---------------------------------------------------------------------------
// Story BS-19 — engine command roster lookup (slash palette)
//
// The palette used to be built from DISK alone, so the ~50 commands that live
// inside the engine binary (/security-review, /simplify, /code-review, …) could
// never appear. This asks the engine directly, via a THROWAWAY query that never
// yields a prompt: the control request costs 0 model tokens and the engine is
// aborted the moment the answer arrives (~2.0-2.5s cold, measured 2026-08-11).
//
// The options here are deliberately NOT the conversation options assembled above:
// hooks / MCP injection / system prompt / model would make every palette refresh
// spawn an MCP server and would invalidate the cost measurement. Only the SETTING
// SOURCES have to match the conversation path — that is what makes the user's
// skills, plugins and project commands show up in the roster (and what carries the
// `skillOverrides` off-switch, so a disabled skill is absent from the roster even
// though its file is still on disk).
//
// Known, accepted side effect: settings-file SessionStart / SessionEnd hooks DO
// fire for this lookup (they live in the settings files, and reading those files is
// the one option we cannot drop). The TTL cache below is what bounds how often.
// ---------------------------------------------------------------------------

/** Upper bound on one roster lookup. Doubles as the worst-case perceived delay of
 * the palette's cold first response, so it is deliberately tight rather than
 * generous — a lookup that misses the bound degrades to the disk scan, which is
 * exactly today's palette. */
const COMMAND_LOOKUP_TIMEOUT_MS = 6_000;
/** How long a successful roster is reused. The roster only moves on install /
 * enable-disable — and only while the caller's `inputs` stay the same (SR-C v2
 * #11); the disk scan (which the user edits live) is NOT cached. */
const COMMAND_LOOKUP_TTL_MS = 60_000;

interface CommandLookupEntry {
  /** The lookup itself — cached WHILE IN FLIGHT so overlapping callers share one
   * engine start. Palette refreshes fire per keystroke while typing a slash, so
   * the overlap window is the normal path, not an edge case. */
  promise: Promise<EngineSlashCommand[] | null>;
  /** null ⇒ still in flight. Set on success; a failed lookup is evicted instead. */
  settledAt: number | null;
  /** What the roster was built from, as the caller described it (see {@link lookupEngineCommands}). */
  inputs: string;
}

const commandLookupCache = new Map<string, CommandLookupEntry>();

/** Drop cached rosters (tests; also lets a caller force a refetch). */
export function clearEngineCommandCache(): void {
  commandLookupCache.clear();
}

/**
 * Ask the engine which slash commands it can actually run in `cwd`.
 *
 * Returns `null` — never throws — when the engine cannot answer: unauthenticated,
 * start-up failure, timeout, no Claude engine at all, AND "succeeded but returned
 * an empty roster". That last case is folded into failure on purpose: the roster
 * decides what the palette contains, so accepting an empty success would empty the
 * palette without ever opening the disk fallback.
 *
 * `inputs` describes what the roster is built from (the commands and skills on disk,
 * the settings that switch skills and plugins on and off): a cached roster built from
 * other inputs is not reused, so a command created or a skill turned off shows on the
 * next palette open instead of up to a TTL later (SR-C v2 #11).
 */
export async function lookupEngineCommands(cwd: string, inputs = ''): Promise<EngineSlashCommand[] | null> {
  const cached = commandLookupCache.get(cwd);
  if (cached && cached.inputs === inputs
    && (cached.settledAt === null || Date.now() - cached.settledAt < COMMAND_LOOKUP_TTL_MS)) {
    return cached.promise;
  }

  const entry: CommandLookupEntry = { promise: runEngineCommandLookup(cwd), settledAt: null, inputs };
  commandLookupCache.set(cwd, entry);
  void entry.promise.then((result) => {
    // Only touch the slot if it is still ours (a clear() may have intervened).
    if (commandLookupCache.get(cwd) !== entry) return;
    if (result === null) commandLookupCache.delete(cwd);
    else entry.settledAt = Date.now();
  });
  return entry.promise;
}

async function runEngineCommandLookup(cwd: string): Promise<EngineSlashCommand[] | null> {
  const abortController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Story 62.2: this bootstrap runs the project's SessionStart hooks too — same preparation
    // as a conversation (the context-builder entry on the shared runner).
    await (await import('./contextBuilderService.js')).contextBuilderService.prepareProject(cwd);
    const q = query({
      // A prompt stream that never yields: the session opens, answers control
      // requests, and is aborted — no model turn, no session JSONL written.
      // The missing `yield` is the whole point, hence the disable.
      // eslint-disable-next-line require-yield
      prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
        await new Promise<void>(() => {});
      })(),
      options: {
        cwd,
        abortController,
        pathToClaudeCodeExecutable: resolveBundledBinaryPath() ?? undefined,
        permissionMode: 'plan',
        settingSources: ['user', 'project', 'local'],
        stderr: () => {},
      },
    });

    // Pump the message stream in the background — the SDK's internal loop only
    // advances while someone is iterating. Aborting rejects it; that is expected.
    void (async () => {
      try {
        for await (const _ of q) { /* discard */ }
      } catch { /* abort or engine death — the race below is the real signal */ }
    })();

    const asked = q.supportedCommands();
    // If the timeout wins, this settles after we have moved on — keep the rejection
    // handled so it does not surface as an unhandled promise rejection.
    asked.catch(() => {});

    const commands = await Promise.race([
      asked,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('supportedCommands timeout')), COMMAND_LOOKUP_TIMEOUT_MS);
      }),
    ]);

    if (!Array.isArray(commands) || commands.length === 0) {
      log.warn(`engine command lookup returned an empty roster for cwd="${cwd}" — treating as failure`);
      return null;
    }
    return commands;
  } catch (err) {
    log.warn(`engine command lookup failed for cwd="${cwd}": ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    abortController.abort();
  }
}
