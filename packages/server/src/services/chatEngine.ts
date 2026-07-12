import type { CanUseTool, RewindFilesResult } from '@anthropic-ai/claude-agent-sdk';
import type { StreamCallbacks, ChatOptions, ChatResponse, PermissionMode } from '@hammoc/shared';
import type { BackgroundTaskTracker } from '../utils/backgroundTaskTracker.js';

/**
 * ChatEngine — the SDK-independent seam for the conversation streaming engine (Epic 32).
 *
 * Both conversation call sites (the browser WebSocket handler and the queue runner)
 * talk to a conversation engine through *this* surface only. Today the sole
 * implementation is the Claude Agent SDK engine (`ChatService`); a follow-up story
 * adds a Claude Code CLI (PTY + session JSONL) engine as a second implementation,
 * selected via `createChatEngine(mode, config)`.
 *
 * This interface intentionally contains only the members the two call sites actually
 * invoke on the engine instance (verified by grep, see Story 32.2 "외부 표면
 * enumeration"). A hard *abort* (kill the whole turn/process) flows through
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
 * depends on the SDK, so the interface belongs here.
 *
 * Extensibility: do not seal this. Follow-up stories extend it (e.g. rewind file
 * operations) and attach the CLI engine as a second implementation.
 */
export interface ChatEngine {
  /** Warning message from a non-fatal rewind failure; read by the caller after a send. */
  rewindWarning: string | null;

  /**
   * Whether the LAST turn ended via tracker-hold grace EXPIRY (SDK engine's
   * dual-gate turn boundary, 2026-07-12). The expiry path abandons a parked read
   * on the engine's shared session iterator — a resident engine kept alive past
   * that would deliver the NEXT turn's first message to the dead read (message
   * theft) and could run a late follow-up invisibly. The residency
   * reconciliation reads this after a send and evicts the engine when set.
   * Optional: the CLI engine never sets it (no shared-iterator turns).
   */
  lastTurnTrackerHoldExpired?: boolean;

  /**
   * Send a message and stream events back through the provided callbacks.
   * Cancellation is delivered via `options.abortController`.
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
    onPermissionModeSync?: (mode: PermissionMode) => void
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
   * Standalone file rewind (no message send): rewind project files to the
   * checkpoint at `messageUuid` for `sessionId`. `dryRun` previews without writing.
   * Used by the `session:rewind-files` handler. This is the *separate* operation
   * from the inline rewind-before-send (`ChatOptions.rewindToMessageUuid`, whose
   * outcome surfaces via `rewindWarning`) — do not conflate the two.
   */
  rewindFiles(params: { sessionId: string; messageUuid: string; dryRun?: boolean }): Promise<RewindFilesResult>;
}
