import type { CanUseTool, McpServerConfig, RewindFilesResult } from '@anthropic-ai/claude-agent-sdk';
import type { StreamCallbacks, ChatOptions, ChatResponse, PermissionMode, EngineCapabilities, SessionMcpReloadResponse } from '@hammoc/shared';
import type { BackgroundTaskTracker } from '../utils/backgroundTaskTracker.js';
import type { StopGuardEvaluator } from '../handlers/hookBridge.js';

/**
 * The turn parameters a persistent query takes only at CREATION — no live-query setter
 * reaches them (runtimeParamStrategy), so a resident engine runs every turn on the values
 * its first turn brought (RU-02 v2 #3). The tool set is one of them:
 * `disallowedTools` is the caller's own list (the engine's always-removed scheduler tools
 * aside) — absent when the caller removed none (RU-14.3 v2 #10).
 */
export type QueryCreationParams = Pick<ChatOptions, 'effort' | 'thinking' | 'maxThinkingTokens' | 'disallowedTools'>;

/**
 * ChatEngine — the SDK-independent seam for the conversation streaming engine (Epic 32),
 * elevated to the provider-agnostic domain interface in Epic 41 (Story 41.2).
 *
 * Both conversation call sites (the browser WebSocket handler and the queue runner)
 * talk to a conversation engine through *this* surface only. Implementations today:
 * the Claude Agent SDK engine (`ChatService`) and the Claude Code CLI (PTY + session
 * JSONL) engine (`CliChatEngine`) — both selected via the single factory
 * `createChatEngine` (provider-aware since 41.2). The Codex adapter (Story 41.3)
 * plugs in as a third implementation behind the SAME surface.
 *
 * ── Domain classification (Story 41.2, Task 2.1) ────────────────────────────
 * Every member falls into one of two buckets:
 *
 * DOMAIN-UNIVERSAL (every provider must express these — the interface's core):
 * - Turn lifecycle .......... `sendMessageWithCallbacks(...) → ChatResponse`
 * - Streaming chunks ........ the `StreamCallbacks` parameter
 * - Tool approval ........... the `canUseTool` parameter (request/response channel
 *                             riding ALONGSIDE the stream, not a stream event)
 * - Session resume .......... `ChatOptions.resume`
 * - Domain errors ........... `StreamCallbacks.onError` (+ `parseSDKError` shaping)
 * - Background liveness ..... the `backgroundTracker` parameter (an engine WITHOUT
 *                             background tasks simply never holds the turn open)
 * - Capability declaration .. `capabilities` (what THIS engine supports)
 *
 * PROVIDER-DIVERGENT (Claude-transmission-specific; a future adapter fills these
 * differently or omits them — feature-detected, never assumed):
 * - CLI-only presentation callbacks: `onGenerationProgress` / `onPhase` /
 *   `onScreenFrame` / `screenFrameThrottleMs` / `onPermissionModeSync`
 *   (PTY screen-scrape affordances; meaningless off the CLI path)
 * - Claude permission-mode axis: `setPermissionMode` / `getPermissionMode`
 *   (Codex has sandbox-policy + approval-policy axes INSTEAD — how Codex
 *   expresses its input controls is the 41.3 adapter's call; do not genericize)
 * - Optional lifecycle members: `interrupt?` / `close?` / `setModel?` /
 *   `setResident?` / `isLive?` / `lastTurnTrackerHoldExpired?` (persistent-stream
 *   affordances; the CLI engine already omits them — the existing `?.`
 *   feature-detect pattern IS the divergence mechanism)
 *
 * ── Scope boundary (Story 41.2, Task 2.3) ───────────────────────────────────
 * 41.2 keeps this interface's runtime shape byte-compatible: no signature
 * rewrite of `sendMessageWithCallbacks`, no extraction of the permission-mode
 * members. The deliverables here are the classification above, the
 * `capabilities` slot, and the provider-aware factory. Restructuring guided by
 * this framing belongs to the Codex adapter step (Story 41.3).
 *
 * A hard *abort* (kill the whole turn/process) flows through
 * `ChatOptions.abortController` (an engine-independent signal) — the CLI engine wires
 * it to a PTY Ctrl+C. Story 38.3 adds an OPTIONAL, engine-specific `interrupt()`
 * (stop only the current turn's generation, keep the persistent session alive) and
 * `close()` (explicit session teardown). These are OPTIONAL: only the SDK engine — whose
 * persistent stream (Epic 38) keeps a control channel open across the result — exposes
 * them; the CLI engine cancels via the abortController signal instead, so it does not
 * implement them and callers must feature-detect (`engine.interrupt?.()`).
 *
 * It lives server-side (not in `@hammoc/shared`) because `canUseTool` is typed with
 * the SDK's `CanUseTool`; shared must stay SDK-independent. The server already
 * depends on the SDK, so the interface belongs here. Only the SDK-independent
 * `EngineProvider` / `EngineCapabilities` types live in shared (Story 41.2, Task 2.4).
 *
 * Extensibility: do not seal this. Follow-up stories extend it (e.g. rewind file
 * operations) and attach further implementations (Codex adapter, Story 41.3).
 */
export interface ChatEngine {
  /**
   * Per-engine capability declaration (Epic 41 AC2). Each implementation
   * declares truthfully which provider-divergent domain concepts it supports;
   * upstream gates on THIS instead of assuming Claude-SDK behavior.
   *
   * 41.2 boundary: additive only — nothing reads this yet (consumers arrive in
   * 41.3 availability / 41.4 UI / 41.5 fork gating). The optional-member
   * feature-detection (`engine.interrupt?.()`) remains the runtime mechanism;
   * this descriptor complements it, does not replace it.
   */
  readonly capabilities: EngineCapabilities;

  /** Warning message from a non-fatal rewind failure; read by the caller after a send. */
  rewindWarning: string | null;

  /**
   * Whether the LAST turn ended via tracker-hold grace EXPIRY (SDK engine's
   * dual-gate turn boundary, 2026-07-12). The expiry path abandons a parked read
   * on the engine's shared session iterator — a resident engine kept alive past
   * that would deliver the NEXT turn's first message to the dead read (message
   * theft) and could run a late follow-up invisibly. The residency
   * reconciliation reads this after a send and evicts the engine when set.
   * Also set when the turn ended with a steer still queued in the engine
   * (Story BS-26) — kept alive, the engine would run it as an ownerless turn.
   * Optional: the CLI engine never sets it (no shared-iterator turns).
   */
  lastTurnTrackerHoldExpired?: boolean;
  /** Last turn's stream ended WITHOUT a turn-ending result (RU-14 10th pass
   * — its final reply is an intermediate one). Claude-only, like the hold
   * flag above. */
  lastTurnUnfinished?: boolean;
  /** RU-01.1.1 v2 #16: steers the engine took (they are in the record) that the
   * last turn never answered — a hold's bound expired with the earlier reply.
   * The turn is not failed; the caller shows a turn error card. Claude-only. */
  lastTurnUnansweredSteers?: number;

  /**
   * Send a message and stream events back through the provided callbacks.
   * Cancellation is delivered via `options.abortController`.
   *
   * How Codex fills the universal core (Story 41.2 Task 2.2 — design notes from
   * the 41.1 measured contract, tests/integration/codex-upstream-contract.md;
   * documentation only, implemented by the 41.3 adapter):
   * - Turn lifecycle: explicit `turn.completed` event + process exit 0 — an
   *   unambiguous boundary (no Claude-style result-vs-pending-background gap).
   * - Streaming: app-server `item/agentMessage/delta` notifications map onto
   *   `StreamCallbacks` chunk delivery (consume the v2 typed channel, NOT the
   *   legacy `codex/event/*` mirror of the dual event channel).
   * - Approval: app-server `ServerRequest requestApproval` (server→client
   *   request/response) maps directly onto the `canUseTool` channel — the
   *   two-channel shape (stream callbacks + separate approval channel) already
   *   fits Codex structurally.
   * - Resume: `~/.codex/sessions` rollout JSONL + `thread/resume` maps onto
   *   `ChatOptions.resume`.
   * - Errors: Codex error envelopes are DOUBLE-ENCODED — the `message` field is
   *   itself a JSON string wrapping the HTTP body; the 41.3 error parser must
   *   parse twice before shaping the domain error for `onError`.
   * - Background liveness: ABSENT in Codex — the adapter never holds a turn
   *   open via `backgroundTracker` (`capabilities.backgroundTasks = false`).
   *
   * `onGenerationProgress` (Story 32.7) is the CLI engine's transient generation
   * heartbeat — the spinner's "↓ N tokens · Ns" counter, emitted on value change.
   * It is server-side and `@hammoc/shared`-independent (mirrors `onRawMessage`'s
   * placement). Only the CLI engine calls it; the SDK engine ignores it (real token
   * streaming makes a progress counter unnecessary — regression-0).
   */
  sendMessageWithCallbacks(
    content: string,
    callbacks: StreamCallbacks,
    options?: ChatOptions,
    canUseTool?: CanUseTool,
    onRawMessage?: (messageType: string) => void,
    onGenerationProgress?: (progress: { tokens: number; elapsedSeconds: number; thinking?: boolean }) => void,
    /**
     * Story 36.2: CLI pre-generation phase (launching → submitting → waiting → null).
     * Server-side, `@hammoc/shared`-independent (mirrors onGenerationProgress). CLI-only;
     * the SDK engine ignores it (token streaming has no boot/inject gap).
     */
    onPhase?: (phase: 'launching' | 'submitting' | 'waiting' | null) => void,
    /**
     * Story 37.8: CLI full-screen mirror frame. The server-side headless emulator's CURRENT
     * screen, serialized WITH ANSI/color, paced to ~100ms. Server-side, `@hammoc/shared`-
     * independent (mirrors onPhase). CLI-only; the SDK engine ignores it (no PTY). The CLI
     * engine calls it only when provided — upstream gates it on the `cliPtyMirror` preference
     * (default ON, opt-out).
     */
    onScreenFrame?: (frame: string) => void,
    /** Story 37.8: CLI mirror refresh interval (ms) for the trailing throttle. CLI-only; default 200. */
    screenFrameThrottleMs?: number,
    /** Background task tracker — keeps the turn alive while background tasks are pending. */
    backgroundTracker?: BackgroundTaskTracker,
    /** Notification when CLI engine syncs permission mode (EnterPlanMode in sync mode). */
    onPermissionModeSync?: (mode: PermissionMode) => void,
    /**
     * Story 46.3: per-turn Stop guard — consulted by the SDK engine's hook bridge
     * when a main-thread Stop tries to end the turn; a block return rides the
     * SDK's `{ decision: 'block', reason }` contract (runtime honoring
     * probe-verified — tests/integration/sdk-upstream-issues.md §24) so the turn
     * resumes with the reason injected. Server-local type (SDK-hook-coupled, same
     * placement rule as `canUseTool` above — shared stays SDK-independent).
     * SDK engine only: the CLI/Codex engines accept-and-ignore it (no SDK hook
     * channel), so a CLI-engine parent session is NOT covered by the guard —
     * the 46.2 watches/notes themselves stay engine-agnostic.
     */
    stopGuard?: StopGuardEvaluator,
    /**
     * ISSUE-145: live probe for a PARKED human-input wait (permission approval /
     * plan approval / AskUserQuestion — a canUseTool promise the caller is
     * holding open). The SDK engine's bounded background holds (tracker grace /
     * ledger inactivity) consult it at expiry: waiting on a human is by-design
     * indefinite (Story 35.1), so an expiry that lands while a wait is parked
     * re-arms the window instead of ending the turn — which would settle the
     * parked question as an auto-deny the user never made. SDK engine only;
     * the CLI/Codex engines accept-and-ignore it (no bounded background holds).
     */
    humanWaitSource?: () => boolean
  ): Promise<ChatResponse>;

  /**
   * Story 38.3 — turn-only interrupt: stop the CURRENT turn's generation but keep
   * the persistent session/generator alive (a subsequent send resumes on the same
   * stream). SDK engine only; the CLI engine omits this and cancels via the
   * abortController signal, so callers MUST feature-detect (`engine.interrupt?.()`).
   * The interrupted turn ends with an error result rather than a thrown abort.
   */
  interrupt?(): Promise<void>;

  /**
   * Mid-turn steering: inject an additional user message into the CURRENTLY
   * RUNNING turn (the engine folds it in at its next generation boundary)
   * instead of waiting for the turn to end. OPTIONAL, same feature-detect
   * pattern as `interrupt?()`:
   *  - SDK engine — pushes onto the persistent prompt queue; the underlying
   *    stream-json input channel delivers it when the in-flight tool calls
   *    finish (the CLI "queue while Claude works" contract).
   *  - Codex engine — `turn/steer` RPC against the live turn.
   *  - CLI engine — omits it (a PTY has no side channel for a second prompt).
   * MUST reject when no turn is in flight — the caller falls back to a
   * next-turn path (chain) so the message is never silently dropped, and a
   * successful resolve is the caller's cue to broadcast the message as part
   * of the running turn.
   *
   * Story BS-32: `steerId` is the client-minted id. The SDK engine plants it on
   * the message when it is a well-formed uuid not already pending (else it
   * mints one) and resolves with the id it planted; Codex ignores it and
   * resolves with nothing — the caller then echoes the client's id as-is.
   */
  steer?(content: string, steerId?: string): Promise<string | void>;

  /**
   * Story BS-32 — accepted steers the engine has not taken off its queue yet
   * (SDK engine only; 0 when the running turn cannot tell). A stop with any
   * routes to a hard stop, so the engine closes before it can run them.
   */
  queuedSteerCount?(): number;

  /**
   * RU-01.2.1 v2 verify18 #43 — take the steers the engine still holds queued back
   * off its queue before the caller ends the turn with an answer to a parked card;
   * a withdrawn steer is reported back as dropped (SDK engine only). Resolves once
   * the engine has answered for each, or the wait for it has run out.
   */
  withdrawQueuedSteers?(): Promise<void>;

  /**
   * Story BS-32 — the steers the last turn dropped unexecuted (never taken by
   * the engine before the turn sealed or the engine closed); reading empties
   * the list. Read by the caller at turn end, like `lastTurnTrackerHoldExpired`.
   */
  takeDroppedSteers?(): Array<{ id: string; content: string }>;

  /**
   * The ids of those steers, without emptying the list — the engine fallback of a turn that
   * failed reads them before the turn end hands them back (RU-01.2.1 v2 verify45 신규-A).
   */
  droppedSteerIds?(): string[];

  /**
   * Story 38.3 — explicit session teardown (the "abort" verb): end the prompt queue
   * and close the persistent query. SDK engine only; idempotent. The CLI engine omits
   * this (its teardown runs off the abortController signal). Higher-level session
   * lifecycle (idle residency, resume/fork) is Story 38.5.
   */
  close?(): Promise<void>;

  /** Update the permission mode mid-conversation (propagates to the live query). */
  setPermissionMode(mode: PermissionMode): Promise<void>;

  /**
   * Story 38.4 — runtime model switch: change the model used for subsequent
   * responses on the LIVE persistent query, without recreating it (no ~3s
   * process restart). OPTIONAL, same pattern as `interrupt?()`/`close?()`: only
   * the SDK engine — whose persistent stream keeps the control channel open —
   * implements it (probe-confirmed GO: the next turn answers with the new
   * model). The CLI engine omits it (model changes ride the next spawn payload),
   * so callers MUST feature-detect (`engine.setModel?.()`). No-op before the
   * first send (the model is then picked up from the creation options instead).
   */
  setModel?(model: string | undefined): Promise<void>;

  /** Read the current permission mode (used by permission-gating call-site logic). */
  getPermissionMode(): PermissionMode;

  /**
   * Story 38.5 (Task 2) — opt this engine into cross-turn process residency. When
   * set, the engine does NOT tear its persistent stream down at turn end; the
   * residency registry owns its lifecycle (idle timeout / LRU eviction / crash
   * cleanup). OPTIONAL, SDK-engine-only (same feature-detect pattern as
   * `interrupt?()`/`close?()`/`setModel?()`); the CLI engine omits it.
   */
  setResident?(resident: boolean): void;

  /**
   * Story 38.5 (Task 2) — whether a persistent query is currently live. The
   * residency registry reads this to detect an engine that was torn down out of
   * band (crash / external close) so it can evict the dead entry and let the next
   * send resume from JSONL. OPTIONAL, SDK-engine-only.
   */
  isLive?(): boolean;

  /**
   * RU-02 v2 verify9 #10 — a probe of the engine process the live query runs, for a caller
   * that closes the engine and needs to know when that process has actually exited (it
   * writes its last lines as it goes, possibly after close() returns). Ask BEFORE close():
   * close forgets the process. Null when no process was located. OPTIONAL, SDK-engine-only.
   */
  exitProbe?(): Promise<(() => boolean) | null>;

  /**
   * RU-02 v2 #3 — the creation-only turn parameters the live persistent query was built
   * with, or null when no query is live. The reuse decision compares them with what the
   * next turn asks for (residencyActivation.sameQueryCreationParams). OPTIONAL,
   * SDK-engine-only.
   */
  getQueryCreationParams?(): QueryCreationParams | null;

  /**
   * RU-09.1.1 v2 #54 — the folder the engine was created to work in. Its transcript path is
   * fixed from it, so the reuse decision gives a turn for another folder a fresh engine.
   * OPTIONAL.
   */
  getWorkingDirectory?(): string | undefined;

  /**
   * ISSUE-192 — bring the LIVE engine's MCP servers in line with the settings without restarting
   * it: attach the `configured` servers it did not load at its start, and reconnect the ones that
   * had failed or needed a login. Resolves null when no query is live. OPTIONAL, SDK-engine-only:
   * an engine that starts afresh every turn reads the settings on its own.
   */
  reloadMcpServers?(configured: Record<string, McpServerConfig>): Promise<Extract<SessionMcpReloadResponse, { outcome: 'reloaded' }> | null>;

  /**
   * Standalone file rewind (no message send): rewind project files to the
   * checkpoint at `messageUuid` for `sessionId`. `dryRun` previews without writing.
   * Used by the `session:rewind-files` handler. This is the *separate* operation
   * from the inline rewind-before-send (`ChatOptions.rewindToMessageUuid`, whose
   * outcome surfaces via `rewindWarning`) — do not conflate the two.
   */
  rewindFiles(params: { sessionId: string; messageUuid: string; dryRun?: boolean }): Promise<RewindFilesResult>;
}
